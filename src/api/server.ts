import type { FailureGroup } from '../lib/failures'
import type { ReportMessage, ReportStats } from '../lib/report'
import type { MaintenanceWindow } from '../lib/windows'
import type { ResolvedStep, RunbookInput } from '../lib/runbook'
import type { KnownErrorId } from '../lib/known-errors'
import type { FalcoPriority } from '../lib/integrity'
import type { Fix, KernelUse } from '../lib/kernel'
import type { UbuntuStatus } from '../lib/ubuntu'
import { streamEvents } from './sse'
import { SaltError, type Grains, type Lowstate, type SaltEvent, type Session, type Transport } from './types'

/** Talks to the Salt Shaker server (server/), which holds users and proxies salt-api. */

export interface ServerInfo {
  mode: 'server'
  setupRequired: boolean
  sso: { name: string; providerId: string; rolesFromIdp: boolean } | null
  passwordLogin: 'all' | 'admins'
  /** risky: operators' commands that change minions need an admin's approval (APPROVAL_REQUIRED) */
  approval?: 'off' | 'risky'
}

export type Role = 'admin' | 'operator' | 'viewer' | 'none'
export const ROLES: Role[] = ['admin', 'operator', 'viewer', 'none']

export interface Me {
  user: { id: string; name: string; username: string; role: Role }
  perms: unknown[]
  scope?: UserScope | null
  /** the master's address for minions (SALT_MASTER, else salt-api's host) */
  saltMaster?: string | null
  expiresAt: string | null
  /** how this account signs in: whether a second step is on, and whether it has a password at all (SSO accounts don't) */
  signIn?: { twoFactor: boolean; password: boolean }
}

/** The minions a user may run things on; none means the whole fleet. */
export interface UserScope {
  target: string
  targetType: string
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  let res: Response
  try {
    res = await fetch(path, {
      credentials: 'same-origin',
      ...init,
      headers: { Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
    })
  } catch {
    throw new SaltError('Cannot reach the Salt Shaker server')
  }
  const text = await res.text()
  const body = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  if (!res.ok) {
    const msg = (body.error as string) ?? (body.message as string) ?? `Request failed (${res.status})`
    throw new SaltError(msg, res.status)
  }
  return body as T
}

const post = <T>(path: string, body: unknown) => request<T>(path, { method: 'POST', body: JSON.stringify(body) })

/** null when there is no server (the UI is served statically and talks to salt-api directly). */
export async function detectServer(): Promise<ServerInfo | null> {
  try {
    const res = await fetch('/api/config', { headers: { Accept: 'application/json' } })
    if (!res.ok || !res.headers.get('content-type')?.includes('application/json')) return null
    const body = (await res.json()) as Partial<ServerInfo>
    return body.mode === 'server' ? (body as ServerInfo) : null
  } catch {
    return null
  }
}

/** Starts the OIDC redirect; the server sends the browser back here with a session cookie. */
export async function startSso(providerId: string) {
  // Better Auth serves generic OIDC providers through its standard social sign-in endpoint
  const res = await post<{ url?: string }>('/api/auth/sign-in/social', { provider: providerId, callbackURL: '/', errorCallbackURL: '/?sso_error=1' })
  if (!res.url) throw new SaltError('The identity provider did not return a sign-in URL')
  window.location.assign(res.url)
}

/** Better Auth's generic "no session" error, which our session hook triggers for users without access. */
export const isNoAccessError = (e: unknown) => e instanceof SaltError && /session/i.test(e.message)

export const setupAdmin = (username: string, password: string, name?: string) => post<{ ok: true }>('/api/setup', { username, password, name })

export async function currentUser(): Promise<Me | null> {
  try {
    return await request<Me>('/api/me')
  } catch (e) {
    if (e instanceof SaltError && e.status === 401) return null
    throw e
  }
}

export function sessionFromMe(me: Me): Session {
  return {
    token: '', // the session lives in an httpOnly cookie
    expire: me.expiresAt ? Date.parse(me.expiresAt) / 1000 : Date.now() / 1000 + 3600,
    user: me.user.username || me.user.name,
    eauth: me.user.role,
    perms: me.perms,
    scope: me.scope ?? null,
    saltMaster: me.saltMaster ?? null,
  }
}

/** One minion as the server keeps it: see GET /api/minions. */
export interface MinionState {
  grains: Grains | null
  up: boolean | null
  compliance: MinionCompliance | null
  updates: MinionUpdates | null
}

export interface FleetState {
  minions: Record<string, MinionState>
  /** when the server last asked the master who answers */
  statusAt: string | null
}

// a page asks for grains, who's up, compliance and updates at once: they share one request
const FLEET_SHARE_MS = 2000
let fleetAsked: { at: number; fresh: boolean; state: Promise<FleetState> } | null = null

/** The fleet as the server recorded it; `fresh` has it ask the master first (a Refresh button). */
export function fleetState(fresh = false): Promise<FleetState> {
  const age = fleetAsked ? Date.now() - fleetAsked.at : Infinity
  // one click on Refresh reloads several things: they share one fresh answer too
  if (fleetAsked && (fresh ? fleetAsked.fresh && age < 500 : age < FLEET_SHARE_MS)) return fleetAsked.state
  const state = fresh ? post<FleetState>('/api/minions/refresh', {}) : request<FleetState>('/api/minions')
  const asked = { at: Date.now(), fresh, state }
  fleetAsked = asked
  state.catch(() => {
    if (fleetAsked === asked) fleetAsked = null
  })
  return state
}

const pick = <K extends 'compliance' | 'updates'>(state: FleetState, key: K) =>
  Object.fromEntries(Object.entries(state.minions).flatMap(([id, m]) => (m[key] ? [[id, m[key]]] : []))) as Record<string, NonNullable<MinionState[K]>>

/** Thrown by sign-in when the account asks for a second step; the login page then asks for the code. */
export class TwoFactorRequired extends SaltError {
  constructor() {
    super('Enter the code from your authenticator app')
  }
}

export class ServerTransport implements Transport {
  async login(username: string, password: string): Promise<Session> {
    const res = await post<{ twoFactorRedirect?: boolean }>('/api/auth/sign-in/username', { username, password })
    // the password was right, but there is no session until the second step is done
    if (res.twoFactorRedirect) throw new TwoFactorRequired()
    const me = await currentUser()
    if (!me) throw new SaltError('Signed in, but the session was not accepted')
    return sessionFromMe(me)
  }

  async logout() {
    await post('/api/auth/sign-out', {}).catch(() => undefined)
  }

  async call(low: Lowstate): Promise<unknown> {
    const res = await post<{ return: unknown }>('/api/salt', low)
    return res.return
  }

  async fleet(fresh: boolean) {
    const { minions } = await fleetState(fresh)
    return Object.fromEntries(Object.entries(minions).flatMap(([id, m]) => (m.grains ? [[id, m.grains]] : []))) as Record<string, Grains>
  }

  async status(fresh: boolean) {
    const { minions, statusAt } = await fleetState(fresh)
    // a minion nobody has checked yet (its key was just accepted) is in neither list
    const ids = (up: boolean) => Object.keys(minions).filter((id) => minions[id].up === up).sort()
    return { up: ids(true), down: ids(false), checkedAt: statusAt }
  }

  events(_token: string, onEvent: (e: SaltEvent) => void, onStatus: (connected: boolean) => void) {
    return streamEvents('/api/salt/events', { credentials: 'same-origin' }, onEvent, onStatus)
  }
}

// ---- admin ----

export interface UserRow {
  id: string
  name: string
  email: string
  username?: string | null
  role?: string | null
  banned?: boolean | null
  createdAt: string
  lastSignInAt?: string | null
}

export const users = {
  list: () => request<{ users: UserRow[]; total: number }>('/api/auth/admin/list-users?limit=500&sortBy=createdAt&sortDirection=asc'),
  setRole: (userId: string, role: Role) => post('/api/auth/admin/set-role', { userId, role }),
  setPassword: (userId: string, newPassword: string) => post('/api/auth/admin/set-user-password', { userId, newPassword }),
  ban: (userId: string) => post('/api/auth/admin/ban-user', { userId }),
  unban: (userId: string) => post('/api/auth/admin/unban-user', { userId }),
  remove: (userId: string) => post('/api/auth/admin/remove-user', { userId }),
}

/** An invitation that hasn't been accepted yet; its link is only known when it's made or renewed. */
export interface Invite {
  id: number
  username: string
  name: string | null
  role: Role
  scopeTarget: string | null
  scopeTargetType: string | null
  createdBy: string | null
  createdAt: string
  expiresAt: string
  expired: boolean
}

export const invites = {
  list: () => request<{ invites: Invite[] }>('/api/invites'),
  create: (i: { username: string; name: string; role: Role; days: number; scope: UserScope | null }) => post<Invite & { token: string }>('/api/invites', i),
  /** a new link, valid for `days` again; the old one stops working */
  renew: (id: number, days: number) => post<Invite & { token: string }>(`/api/invites/${id}/renew`, { days }),
  revoke: (id: number) => request<{ ok: true }>(`/api/invites/${id}`, { method: 'DELETE' }),
}

export const inviteLink = (token: string) => `${window.location.origin}/invite/${token}`

/** What an invitation link is for, and accepting it: both work without being signed in. */
export const invitation = {
  get: (token: string) => request<{ username: string; name: string | null; role: Role; expiresAt: string }>(`/api/invite/${encodeURIComponent(token)}`),
  accept: (token: string, password: string, name: string) => post<{ ok: true; username: string }>(`/api/invite/${encodeURIComponent(token)}`, { password, name }),
}

/** The second step of a password sign-in; either one ends with a session cookie. */
export const secondStep = {
  totp: (code: string, trustDevice: boolean) => post('/api/auth/two-factor/verify-totp', { code, trustDevice }),
  backupCode: (code: string, trustDevice: boolean) => post('/api/auth/two-factor/verify-backup-code', { code, trustDevice }),
}

/** Your own two-step verification: an authenticator app (TOTP) with one-time backup codes. */
export const twoFactor = {
  /** starts the setup: nothing is asked at sign-in until `confirm` got a right code */
  enable: (password: string) => post<{ totpURI: string; backupCodes: string[] }>('/api/auth/two-factor/enable', { password }),
  confirm: (code: string) => post('/api/auth/two-factor/verify-totp', { code }),
  disable: (password: string) => post('/api/auth/two-factor/disable', { password }),
  newBackupCodes: (password: string) => post<{ backupCodes: string[] }>('/api/auth/two-factor/generate-backup-codes', { password }),
}

export interface Passkey {
  id: string
  name: string | null
  deviceType: string
  backedUp: boolean
  createdAt: string | null
}

const webauthn = () => import('@simplewebauthn/browser')
/** the browser's own "cancelled" and "not allowed" errors, said plainly */
const passkeyError = (e: unknown) => {
  if (e instanceof SaltError) return e
  const name = (e as { name?: string } | null)?.name
  if (name === 'NotAllowedError' || name === 'AbortError') return new SaltError('The passkey prompt was cancelled or timed out')
  if (name === 'InvalidStateError') return new SaltError('This passkey is already registered for your account')
  return new SaltError(e instanceof Error ? e.message : 'The passkey could not be used')
}

export const passkeys = {
  supported: () => typeof window !== 'undefined' && typeof window.PublicKeyCredential === 'function',
  list: () => request<Passkey[]>('/api/auth/passkey/list-user-passkeys'),
  /** asks the browser to make a passkey for this account and registers it */
  add: async (name: string) => {
    try {
      const { startRegistration } = await webauthn()
      const optionsJSON = await request<Parameters<typeof startRegistration>[0]['optionsJSON']>(`/api/auth/passkey/generate-register-options?name=${encodeURIComponent(name)}`)
      const response = await startRegistration({ optionsJSON })
      return await post<Passkey>('/api/auth/passkey/verify-registration', { response, name })
    } catch (e) {
      throw passkeyError(e)
    }
  },
  rename: (id: string, name: string) => post('/api/auth/passkey/update-passkey', { id, name }),
  remove: (id: string) => post('/api/auth/passkey/delete-passkey', { id }),
  /** signs in with a passkey the browser offers; ends with a session cookie */
  signIn: async () => {
    try {
      const { startAuthentication } = await webauthn()
      const optionsJSON = await request<Parameters<typeof startAuthentication>[0]['optionsJSON']>('/api/auth/passkey/generate-authenticate-options')
      const response = await startAuthentication({ optionsJSON })
      await post('/api/auth/passkey/verify-authentication', { response })
    } catch (e) {
      throw passkeyError(e)
    }
  },
}

/** For admins: who has a second step or passkeys, and taking them away from someone who lost their device. */
export const userSecurity = {
  list: () => request<{ users: Record<string, { twoFactor: boolean; passkeys: number }> }>('/api/users/security'),
  reset: (userId: string) => post<{ ok: true; twoFactor: boolean; passkeys: number }>(`/api/users/${encodeURIComponent(userId)}/reset-sign-in`, {}),
}

export const changeOwnPassword = (currentPassword: string, newPassword: string) =>
  post('/api/auth/change-password', { currentPassword, newPassword, revokeOtherSessions: true })

export interface AuditRow {
  id: number
  at: string
  username: string
  role: string | null
  client: string
  fun: string
  target: string | null
  targetType: string | null
  args: string | null
  jid: string | null
  outcome: 'ok' | 'denied' | 'error'
  error: string | null
  ip: string | null
}

export interface AuditFilter {
  q?: string
  outcome?: '' | AuditRow['outcome']
  from?: string
  to?: string
}

const auditParams = (f: AuditFilter) => {
  const p = new URLSearchParams()
  for (const k of ['q', 'outcome', 'from', 'to'] as const) if (f[k]) p.set(k, f[k])
  return p
}

export const auditLog = (opts: AuditFilter & { before?: number; limit?: number } = {}) => {
  const p = auditParams(opts)
  if (opts.before) p.set('before', String(opts.before))
  p.set('limit', String(opts.limit ?? 100))
  return request<{ rows: AuditRow[] }>(`/api/audit?${p}`)
}

/** Where the browser downloads every entry matching a filter as CSV. */
export const auditExportUrl = (f: AuditFilter) => `/api/audit/export?${auditParams(f)}`

// ---- history (recorded by the server from the event bus) ----

/** CSV of every recorded job matching a search and result filter. */
export const jobsExportUrl = (f: { q?: string; result?: string }) => {
  const p = new URLSearchParams()
  if (f.q) p.set('q', f.q)
  if (f.result) p.set('result', f.result)
  return `/api/history/jobs/export?${p}`
}

export interface HistoryJob {
  jid: string
  fun: string
  args: string | null
  target: string | null
  targetType: string | null
  saltUser: string | null
  shakerUser: string | null
  minions: string | null
  dryRun: boolean
  startedAt: string
  returned: number
  failed: number
}

export interface HistoryReturn {
  jid: string
  minion: string
  ret: unknown
  retcode: number | null
  success: boolean | null
  returnedAt: string
}

export interface ComplianceRun {
  jid: string
  target: string | null
  targetType: string | null
  startedAt: string
  by: string | null
  counts: { ok: number; drift: number; error: number; noreturn: number }
}

/** A recorded job seen from one minion: the job plus that minion's return, if it came. */
export interface MinionJob {
  jid: string
  fun: string
  args: string | null
  target: string | null
  targetType: string | null
  saltUser: string | null
  shakerUser: string | null
  dryRun: boolean
  startedAt: string
  returnedAt: string | null
  retcode: number | null
  success: boolean | null
  summary: string | null
  /** the known error it returned, such as an interrupted dpkg */
  known?: KnownErrorId | null
}

/** How a job ended on one minion. Dry runs with pending changes count as drift. */
export function minionOutcome(j: Pick<MinionJob, 'returnedAt' | 'retcode' | 'success' | 'summary' | 'dryRun'>): 'noreturn' | 'failed' | 'drift' | 'changed' | 'ok' {
  if (!j.returnedAt) return 'noreturn'
  let sum: { changed?: number; pending?: number; failed?: number } = {}
  try {
    sum = j.summary ? JSON.parse(j.summary) : {}
  } catch {
    // treat as no summary
  }
  if ((j.retcode ?? 0) !== 0 || j.success === false || (sum.failed ?? 0) > 0) return 'failed'
  if ((sum.pending ?? 0) > 0) return 'drift'
  if ((sum.changed ?? 0) > 0) return 'changed'
  return 'ok'
}

export interface MinionCompliance {
  status: 'ok' | 'drift' | 'error'
  jid: string
  checkedAt: string
}

export interface MinionUpdates {
  packages: number
  jid: string
  checkedAt: string
}

export const history = {
  jobs: (opts: { q?: string; result?: string; before?: number; limit?: number } = {}) => {
    const p = new URLSearchParams()
    if (opts.q) p.set('q', opts.q)
    if (opts.result) p.set('result', opts.result)
    if (opts.before) p.set('before', String(opts.before))
    p.set('limit', String(opts.limit ?? 100))
    return request<{ rows: HistoryJob[]; retentionDays: number }>(`/api/history/jobs?${p}`)
  },
  minionJobs: (id: string, opts: { before?: number; limit?: number } = {}) => {
    const p = new URLSearchParams()
    if (opts.before) p.set('before', String(opts.before))
    p.set('limit', String(opts.limit ?? 50))
    return request<{ rows: MinionJob[]; retentionDays: number }>(`/api/history/minions/${encodeURIComponent(id)}/jobs?${p}`)
  },
  /** Each minion's result in the latest compliance check it returned from. */
  minionCompliance: async () => ({ minions: pick(await fleetState(), 'compliance') }),
  minionUpdates: async () => ({ minions: pick(await fleetState(), 'updates') }),
  job: (jid: string) => request<{ job: HistoryJob; returns: HistoryReturn[] }>(`/api/history/jobs/${encodeURIComponent(jid)}`),
  compliance: (limit = 30) => request<{ runs: ComplianceRun[] }>(`/api/history/compliance?limit=${limit}`),
  /** What still fails in the state runs of the last `hours`, grouped by state and error. */
  failures: (hours = 24) => request<FleetFailures>(`/api/history/failures?hours=${hours}`),
}

export interface FleetFailures {
  groups: FailureGroup[]
  /** state runs read; capped when there were more than the server reads at once */
  runs: number
  capped: boolean
  since: string
  hours: number
  retentionDays?: number
}

/** Job arguments as stored by the master: positional args plus a trailing {__kwarg__: true, ...}. */
export const parseStoredArgs = (args: string | null): unknown[] => {
  try {
    const v = args ? JSON.parse(args) : []
    return Array.isArray(v) ? v : []
  } catch {
    return []
  }
}

// ---- automation (admin) ----

export type ScheduleKind = 'compliance' | 'patches' | 'vulns' | 'osquery' | 'integrity' | 'function' | 'runbook'
export type NotifyEvent = 'drift' | 'patches' | 'vulns' | 'osquery' | 'integrity' | 'falco' | 'acceptance' | 'deadline' | 'approval' | 'change' | 'schedule' | 'job_failed' | 'pending_key' | 'minion_down' | 'report' | 'runbook'

export interface Schedule {
  id: number
  name: string
  kind: ScheduleKind
  fun: string | null
  args: { arg?: unknown[]; kwarg?: Record<string, unknown>; sql?: string; runbookId?: number; params?: Record<string, string> } | null
  target: string
  targetType: string
  cron: string
  enabled: boolean
  createdBy: string | null
  lastRunAt: string | null
  lastJid: string | null
  lastSummary: Record<string, unknown> | null
  nextRunAt: string | null
  cronError: string | null
  /** latest recorded runs, oldest first */
  recentRuns: ScheduleRun[]
  /** the maintenance window it waits for, if any */
  windowId: number | null
  /** compliance checks: fix the drift they find with a change */
  remedy: ScheduleRemedy | null
  /** runbook schedules: the runbook it runs, null once it's gone */
  runbookName?: string | null
}

export interface ScheduleRemedy {
  /** minions at a time: a number or a share like 25%; null for all at once */
  batchSize: string | null
  /** it stops when more minions than this have failed */
  maxFailures: number
}

export interface ScheduleRun {
  jid: string
  startedAt: string
  status: 'ok' | 'changed' | 'failed' | 'noreturn' | 'running'
  detail: string
  /** runbook schedules: the run it started, instead of a job */
  run?: number
}

export interface ScheduleInput {
  name: string
  kind: ScheduleKind
  fun?: string | null
  args?: { arg: unknown[]; kwarg: Record<string, unknown> } | { sql: string } | { runbookId: number; params: Record<string, string> } | null
  target: string
  targetType: string
  cron: string
  windowId?: number | null
  remedy?: ScheduleRemedy | null
}

export interface Channel {
  id: number
  name: string
  kind: 'slack' | 'teams' | 'webhook' | 'email'
  /** a masked webhook URL, or for email the recipients */
  url: string
  events: NotifyEvent[]
  enabled: boolean
  lastSentAt: string | null
  lastError: string | null
  /** JSON webhooks: whether it has a signing secret (the secret itself is shown once) */
  signed?: boolean
}

/** A browser that gets Web Push notifications. */
export interface PushSubscriptionRow {
  id: number
  user: string
  /** e.g. "Firefox on macOS" */
  label: string
  events: NotifyEvent[]
  mine: boolean
  /** only on the signed-in user's own browsers, so a browser can find its row */
  endpoint?: string
  createdAt: string
  lastSentAt: string | null
  lastError: string | null
}

/** Web Push: the server's public key and every admin's browsers; admins only. */
export const push = {
  list: () => request<{ publicKey: string; subscriptions: PushSubscriptionRow[] }>('/api/push'),
  subscribe: (sub: { endpoint: string; keys: { p256dh: string; auth: string }; events: NotifyEvent[]; label: string }) => send<{ id: number }>('POST', '/api/push', sub),
  update: (id: number, events: NotifyEvent[]) => send('PATCH', `/api/push/${id}`, { events }),
  remove: (id: number) => send('DELETE', `/api/push/${id}`),
  test: (id: number) => send('POST', `/api/push/${id}/test`, {}),
}

export interface AutomationMeta {
  kinds: Record<ScheduleKind, string>
  events: Record<NotifyEvent, string>
  timezone: string
  /** whether the server can send email (SMTP_URL is set) */
  email?: boolean
}

/** The weekly report's numbers as JSON: its dates as ISO strings. */
export type ReportStatsJson = Omit<ReportStats, 'from' | 'to'> & { from: string; to: string }

const send = <T>(method: string, path: string, body?: unknown) => request<T>(path, { method, body: body === undefined ? undefined : JSON.stringify(body) })

export interface SharedTarget {
  id: number
  name: string
  target: string
  targetType: string
  createdBy: string | null
}

/** Named targets shared by the team (any signed-in user reads; operators and admins save). */
export const targets = {
  list: () => request<{ targets: SharedTarget[] }>('/api/targets'),
  save: (t: { name: string; target: string; targetType: string }) => send<{ target: SharedTarget }>('POST', '/api/targets', t),
  remove: (id: number) => send('DELETE', `/api/targets/${id}`),
}

/** A note the team keeps on a minion. */
export interface MinionNote {
  note: string
  updatedBy: string | null
  updatedAt: string
}

export const minionNotes = {
  list: () => request<{ notes: Record<string, MinionNote> }>('/api/minion-notes'),
  /** an empty note removes it */
  save: (minion: string, note: string) => send<{ note: MinionNote | null }>('PUT', `/api/minion-notes/${encodeURIComponent(minion)}`, { note }),
}

export interface SavedQuery {
  id: number
  name: string
  sql: string
  createdBy: string | null
}

/** osquery queries saved for the team */
export const queries = {
  list: () => request<{ queries: SavedQuery[] }>('/api/queries'),
  save: (q: { name: string; sql: string }) => send<{ query: SavedQuery }>('POST', '/api/queries', q),
  remove: (id: number) => send('DELETE', `/api/queries/${id}`),
}

export const automation = {
  meta: () => request<AutomationMeta>('/api/automation/meta'),
  schedules: () => request<{ schedules: Schedule[] }>('/api/schedules'),
  createSchedule: (s: ScheduleInput) => send('POST', '/api/schedules', s),
  updateSchedule: (id: number, s: Partial<ScheduleInput> & { enabled?: boolean }) => send('PATCH', `/api/schedules/${id}`, s),
  deleteSchedule: (id: number) => send('DELETE', `/api/schedules/${id}`),
  runSchedule: (id: number) => send<{ jid: string } | { run: number }>('POST', `/api/schedules/${id}/run`, {}),
  channels: () => request<{ channels: Channel[] }>('/api/notifications'),
  createChannel: (c: { name: string; kind: string; url: string; events: NotifyEvent[] }) => send<{ id: number; secret?: string }>('POST', '/api/notifications', c),
  /** a new signing secret for a JSON webhook; the old one stops working */
  rotateSecret: (id: number) => send<{ secret: string }>('POST', `/api/notifications/${id}/secret`, {}),
  updateChannel: (id: number, c: { name?: string; url?: string; events?: NotifyEvent[]; enabled?: boolean }) => send('PATCH', `/api/notifications/${id}`, c),
  deleteChannel: (id: number) => send('DELETE', `/api/notifications/${id}`),
  testChannel: (id: number) => send('POST', `/api/notifications/${id}/test`, {}),
  /** this week's report as it stands (admins) */
  weeklyReport: () => request<{ report: ReportMessage; stats: ReportStatsJson }>('/api/reports/weekly'),
  /** sends it now to the channels that take the weekly report */
  sendWeeklyReport: () => send<{ report: ReportMessage }>('POST', '/api/reports/weekly/send', {}),
}

/** GET /api/system (admins): whether this install works, without secrets. */
export interface SystemStatus {
  version: string
  instance: string
  /** what this instance does: everything, the UI and API only, or the background work only */
  role: 'all' | 'web' | 'worker'
  startedAt: string
  timeZone: string
  saltApi: { url: string; username: string; eauth: string; ok: boolean; ms: number; error: string | null; keys: Record<'accepted' | 'pending' | 'rejected' | 'denied', number> | null }
  events: {
    /** the instance holding the events lease, if any */
    leader: string | null
    /** stale: the holder stopped renewing (crashed or killed); another instance takes over when the lease expires */
    leaderStale: { stale: boolean; renewedAt: string; expiresInSeconds: number } | null
    thisInstance: boolean
    stream: { state: 'stopped' | 'connecting' | 'connected'; since: string | null; lastEventAt: string | null; lastError: string | null } | null
  }
  database: { dialect: 'sqlite' | 'pg'; jobs: number; oldestJob: string | null; retentionDays: number; auditRetentionDays: number }
  notifications: { channels: number; enabled: number; failing: Array<{ name: string; error: string }> }
  schedules: { total: number; enabled: number }
  settings: { publicUrl: string; trustedOrigins: string[]; sso: { name: string; active: boolean } | null; passwordLogin: 'all' | 'admins'; presenceMinutes: number; metrics: boolean; trustProxy: boolean }
}

export type ChangeStatus = 'pending' | 'rejected' | 'queued' | 'running' | 'done' | 'stopped' | 'failed'

/** One function on a target, run in batches, and approved first when the policy asks for it. */
export interface Change {
  id: number
  reason: string
  target: string
  targetType: string
  fun: string
  args: { arg: unknown[]; kwarg: Record<string, unknown> }
  batchSize: string | null
  maxFailures: number
  status: ChangeStatus
  requestedBy: string
  requestedById: string | null
  requestedAt: string
  decidedBy: string | null
  decidedAt: string | null
  decisionNote: string | null
  minions: string[] | null
  batches: Array<{ jid: string | null; minions: string[]; startedAt: string }>
  startedAt: string | null
  finishedAt: string | null
  error: string | null
}

export type MinionOutcome = 'ok' | 'failed' | 'running' | 'waiting'

export interface ChangeInput {
  reason: string
  target: string
  targetType: string
  fun: string
  arg: unknown[]
  kwarg: Record<string, unknown>
  batchSize: string
  maxFailures: number
}

export const changes = {
  /** newest first, a page at a time; the first page also brings every change waiting for approval */
  list: (opts: { before?: number } = {}) =>
    request<{ changes: Change[]; more: boolean; waiting: Change[]; approval: 'off' | 'risky' }>(`/api/changes${opts.before ? `?before=${opts.before}` : ''}`),
  /** `known`: the known error a failed minion returned, such as an interrupted dpkg */
  get: (id: number) => request<{ change: Change; outcome: Record<string, MinionOutcome>; known?: Record<string, KnownErrorId> }>(`/api/changes/${id}`),
  create: (c: ChangeInput) => send<{ change: Change }>('POST', '/api/changes', c),
  approve: (id: number, note?: string) => send('POST', `/api/changes/${id}/approve`, { note }),
  reject: (id: number, note: string) => send('POST', `/api/changes/${id}/reject`, { note }),
  stop: (id: number) => send('POST', `/api/changes/${id}/stop`, {}),
}

/** An enrollment window: new minions matching the pattern are accepted without a click, for a while. */
export interface KeyRule {
  id: number
  pattern: string
  expiresAt: string
  maxAccepts: number
  accepted: string[]
  createdBy: string | null
  createdAt: string
}

export const keyRules = {
  list: () => request<{ rules: KeyRule[] }>('/api/key-rules'),
  open: (pattern: string, hours: number, maxAccepts: number) => send<{ rule: KeyRule }>('POST', '/api/key-rules', { pattern, hours, maxAccepts }),
  close: (id: number) => send('POST', `/api/key-rules/${id}/close`, {}),
}

/** When minions last answered the presence check; `since` is when the first answer was kept. */
export interface MinionsSeen {
  seen: Record<string, string>
  since: string | null
  checking: boolean
}

export const minionsSeen = () => request<MinionsSeen>('/api/minions/seen')

/** A personal API token, without the token itself (shown once, when made). */
export interface ApiToken {
  id: number
  name: string
  prefix: string
  createdAt: string
  expiresAt: string | null
  lastUsedAt: string | null
}

export const tokens = {
  list: () => request<{ tokens: ApiToken[] }>('/api/tokens'),
  create: (name: string, days: number | null) => send<ApiToken & { token: string }>('POST', '/api/tokens', { name, days }),
  remove: (id: number) => send('DELETE', `/api/tokens/${id}`),
}

/** Slack accounts linked to the signed-in user, for the /salt command. */
export interface SlackLink {
  team: string
  slackUser: string
  slackName: string | null
  linkedAt: string
}

export const slack = {
  links: () => request<{ enabled: boolean; links: SlackLink[] }>('/api/slack/links'),
  link: (code: string) => send<{ slackName: string }>('POST', '/api/slack/link', { code }),
  unlink: () => send('DELETE', '/api/slack/links'),
}

/** How one Salt Shaker instance (one master) is doing, as /api/summary sums it up. */
export interface InstanceSummary {
  name: string
  version: string
  url: string
  minions: { accepted: number; notAnswering: number | null }
  pendingKeys: number
  failedJobs: number
  vulns: { critical: number; high: number } | null
  waitingApproval: number
}

export interface Peer {
  id: number
  name: string
  url: string
}

export type PeerStatus = Peer & ({ summary: InstanceSummary; error?: undefined } | { summary?: undefined; error: string })

/** The other instances (masters): for the switcher, the overview, and admins to add or remove. */
export const peers = {
  list: () => request<{ self: { name: string }; peers: Peer[] }>('/api/peers'),
  summary: () => request<InstanceSummary>('/api/summary'),
  status: (fresh = false) => request<{ peers: PeerStatus[] }>(`/api/peers/status${fresh ? '?fresh=1' : ''}`),
  add: (p: { name: string; url: string; token: string }) => send<{ id: number }>('POST', '/api/peers', p),
  remove: (id: number) => send('DELETE', `/api/peers/${id}`),
}

export interface Runbook extends RunbookInput {
  id: number
  /** its latest version's number */
  version: number
  createdBy: string | null
  updatedAt: string
}

/** One saved version of a runbook: what it was, who saved it and how. */
export interface RunbookVersion extends RunbookInput {
  id: number
  runbookId: number
  version: number
  how: 'create' | 'update' | 'import' | 'restore' | 'upgrade'
  savedBy: string | null
  savedAt: string
}

export type RunbookRunStatus = 'pending' | 'running' | 'done' | 'stopped' | 'failed' | 'rejected'

export interface RunbookStepState extends ResolvedStep {
  status: 'waiting' | 'paused' | 'starting' | 'running' | 'done' | 'failed' | 'skipped'
  jid?: string | null
  minions?: string[]
  /** how many minions it runs on in all, when minions lists only those you may see */
  minionCount?: number
  ok?: number
  failed?: string[]
  missing?: string[]
  startedAt?: string
  finishedAt?: string
  error?: string
  /** a step carried over from the run this one continues: it ran there */
  fromRun?: number
  /** a step that waits to go on: who let it, and when it started waiting */
  confirmedBy?: string
  pausedAt?: string
  /** a step run in batches: each batch's job, oldest first; jid is the latest one's */
  batches?: Array<{ jid: string | null; minions: string[]; startedAt: string }>
  /** minions a batched step never got to, because a batch before failed */
  notStarted?: string[]
}

export interface RunbookRun {
  id: number
  runbookId: number | null
  /** the runbook's version it ran with */
  runbookVersion?: number | null
  name: string
  params: Record<string, string>
  steps: RunbookStepState[]
  cursor: number
  status: RunbookRunStatus
  startedBy: string
  startedById: string
  decidedBy: string | null
  startedAt: string
  finishedAt: string | null
  error: string | null
}

/** Saved procedures: everyone with a role reads them, admins write them, operators run them. */
/** A webhook that starts a runbook; its secret is shown only when it's made or replaced. */
export interface RunbookHook {
  id: number
  name: string
  runbookId: number
  /** values it sets */
  params: Record<string, string>
  /** values a call may set */
  fromRequest: string[]
  enabled: boolean
  createdBy: string | null
  createdAt: string
  lastCalledAt: string | null
  lastRunId: number | null
  lastError: string | null
}

export type RunbookHookInput = Pick<RunbookHook, 'name' | 'runbookId' | 'params' | 'fromRequest'>

/** What a call to a webhook answers: the run it started. */
export interface HookCall {
  run: number
  status: RunbookRunStatus
  path: string
}

export const runbookHooks = {
  list: () => request<{ hooks: RunbookHook[] }>('/api/runbook-hooks'),
  create: (h: RunbookHookInput) => send<{ hook: RunbookHook; secret: string }>('POST', '/api/runbook-hooks', h),
  update: (id: number, h: Partial<RunbookHookInput> & { enabled?: boolean }) => send<{ hook: RunbookHook }>('PATCH', `/api/runbook-hooks/${id}`, h),
  remove: (id: number) => send('DELETE', `/api/runbook-hooks/${id}`),
  rotate: (id: number) => send<{ secret: string }>('POST', `/api/runbook-hooks/${id}/secret`, {}),
  /** a call with this body, as a tool would send it */
  test: (id: number, body: string) => request<HookCall>(`/api/runbook-hooks/${id}/test`, { method: 'POST', body: body.trim() || '{}' }),
}

export const runbooks = {
  list: () => request<{ runbooks: Runbook[]; approval: 'off' | 'risky' }>('/api/runbooks'),
  save: (rb: RunbookInput, id?: number) => send<{ runbook: Runbook }>(id ? 'PUT' : 'POST', id ? `/api/runbooks/${id}` : '/api/runbooks', rb),
  remove: (id: number) => send('DELETE', `/api/runbooks/${id}`),
  /** runbooks read from a file; all or none, replacing ones with the same name only when asked */
  import: (rbs: RunbookInput[], replace: boolean) => send<{ created: number; replaced: number }>('POST', '/api/runbooks/import', { runbooks: rbs, replace }),
  versions: (id: number) => request<{ versions: RunbookVersion[] }>(`/api/runbooks/${id}/versions`),
  /** an earlier version saved again as the newest */
  restore: (id: number, version: number) => send<{ runbook: Runbook }>('POST', `/api/runbooks/${id}/versions/${version}/restore`, {}),
  run: (id: number, params: Record<string, string>) => send<{ run: RunbookRun }>('POST', `/api/runbooks/${id}/run`, { params }),
  /** newest first, a page at a time; the first page also brings every run that waits for someone */
  runs: (opts: { runbook?: number; before?: number } = {}) => {
    const p = new URLSearchParams()
    if (opts.runbook) p.set('runbook', String(opts.runbook))
    if (opts.before) p.set('before', String(opts.before))
    return request<{ runs: RunbookRun[]; more: boolean; waiting: RunbookRun[] }>(`/api/runbook-runs${p.size ? `?${p}` : ''}`)
  },
  getRun: (id: number) => request<{ run: RunbookRun }>(`/api/runbook-runs/${id}`),
  act: (id: number, verb: 'stop' | 'approve' | 'reject') => send<{ run: RunbookRun }>('POST', `/api/runbook-runs/${id}/${verb}`, {}),
  /** lets a run that waits before a step go on */
  proceed: (id: number) => send<{ run: RunbookRun }>('POST', `/api/runbook-runs/${id}/proceed`, {}),
  /** a new run from the step that stopped this one */
  continue: (id: number) => send<{ run: RunbookRun }>('POST', `/api/runbook-runs/${id}/continue`, {}),
}

export interface WindowsState {
  windows: MaintenanceWindow[]
  /** the window open now, and when it closes */
  open: { id: number; end: string } | null
  /** otherwise the one that opens first */
  next: { id: number; start: string; end: string } | null
}

/** Maintenance windows: everyone reads them, admins add and remove them. */
export const maintenance = {
  list: () => request<WindowsState>('/api/windows'),
  add: (w: Omit<MaintenanceWindow, 'id'>) => send<{ window: MaintenanceWindow }>('POST', '/api/windows', w),
  remove: (id: number) => send('DELETE', `/api/windows/${id}`),
}

/** Admins limit users to the minions a target matches. */
export const scopes = {
  list: () => request<{ scopes: Array<UserScope & { userId: string; updatedBy: string | null; updatedAt: string }> }>('/api/scopes'),
  set: (userId: string, s: UserScope) => send('PUT', `/api/scopes/${encodeURIComponent(userId)}`, s),
  clear: (userId: string) => send('DELETE', `/api/scopes/${encodeURIComponent(userId)}`),
}

export const system = () => request<SystemStatus>('/api/system')

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'unknown'
/** fixable: with a fix to install; inactive: only in kernels that aren't running; the rest have no fix yet */
export type SeverityCounts = Record<Severity, number> & { fixable: number; inactive: number }

/** How fresh the vulnerability report is, and whether the server is still building it. */
export interface VulnStatus {
  updating: boolean
  progress: { step: 'packages' | 'vulns'; done: number; total: number } | null
  builtAt: string | null
  /** OSV.dev couldn't be reached; the report comes from what was cached */
  error: string | null
  unchecked: number
  /**
   * The lookup of Ubuntu's own statuses, which the report doesn't wait for: whether it's running, and
   * how many CVEs couldn't be read and why, or 0 with an error when it stopped before it was done. Null
   * when the server has it turned off.
   */
  ubuntu: { lookingUp: boolean; progress: { done: number; total: number } | null; failed: number; error: string | null } | null
  /** days to fix in once a fix is out, by severity; empty when fix deadlines are off */
  deadlines: Partial<Record<Severity, number>>
}

/** Distinct CVEs, and findings: one vulnerability in one package version on one minion, a row of the CSV export. */
export interface FindingTotals {
  cves: number
  findings: number
}

export interface VulnMinion extends FindingTotals {
  minion: string
  jid: string
  scannedAt: string
  os: string | null
  ecosystem: string | null
  /**
   * The running kernel's release; whether an installed package provides it, and whether its own
   * vulnerabilities are among the findings. Null when the scan doesn't tell, and the last two also on
   * systems without kernel labels.
   */
  kernel: string | null
  kernelInstalled: boolean | null
  kernelChecked: boolean | null
  packages: number
  error: string | null
  counts: SeverityCounts
  /** vulnerabilities past their fix deadline here, and due within 3 days */
  overdue: number
  dueSoon: number
}

export interface Vuln {
  id: string
  cves: string[]
  severity: Severity
  score: number | null
  summary: string
}

export interface VulnSummary extends Vuln {
  packages: string[]
  /** what can be said of all its findings: not-running only when every one is; null when it's in other packages too */
  kernel: KernelUse | null
  minions: number
  /** minions where a fixed version can be installed */
  fixable: number
  /** Ubuntu's own status when all its findings without a fix there share it; null when there are none */
  ubuntu: UbuntuStatus | 'differs' | null
  ubuntuAsOf: string | null
  /** the earliest fix deadline among its minions, and on how many it has passed */
  dueAt: string | null
  overdue: number
}

export interface VulnFinding extends Vuln {
  package: string
  version: string
  binaries: string[]
  fixed: string | null
  /** whether the package is the running kernel, another one or none; null for everything else */
  kernel: KernelUse | null
  /** Ubuntu's own status, without a fix on one of its releases; null for every other */
  ubuntu: UbuntuStatus | null
  /** when that was read, if it couldn't be read again for too long */
  ubuntuAsOf: string | null
  /** the fix deadline, when its severity has one and a fix is out */
  dueAt: string | null
}

export interface VulnAffected {
  minion: string
  package: string
  version: string
  binaries: string[]
  fixed: string | null
  kernel: KernelUse | null
  ubuntu: UbuntuStatus | null
  ubuntuAsOf: string | null
  dueAt: string | null
}

export interface VulnAcceptance {
  note: string
  acceptedBy: string | null
  acceptedAt: string
  expiresAt: string | null
}

/** One version of a package and the minions it's installed on. */
export interface InstalledPackage {
  name: string
  version: string
  ecosystem: string | null
  os: string | null
  binaries: string[]
  minions: string[]
}

/** Everything installed on one minion, from its latest inventory. */
export interface MinionPackages {
  updating: boolean
  minion: string
  os: string | null
  /** whether the running kernel's own vulnerabilities are among those of the packages; null when the scan doesn't tell */
  kernelChecked: boolean | null
  scannedAt: string
  packages: Array<{ name: string; version: string; binaries: string[]; kernel: KernelUse | null; vulns: number; fixable: number; worst: Severity | null }>
}

export interface PackageSearch {
  updating: boolean
  total: number
  minions: number
  packages: InstalledPackage[]
}

/** An accepted vulnerability; `vuln` is null when no minion has it any more. */
export interface VulnAccepted extends VulnAcceptance {
  id: string
  vuln: Vuln | null
  packages: string[]
  minions: number
}

/** The report's totals on one day (UTC): distinct vulnerabilities by severity, with a fix to install, and minions */
export type VulnDay = Record<Severity, number> & { day: string; fixable: number; minions: number; affected: number }

export const vulns = {
  // no waiting: the server sends the report it has; while it builds the next one the page asks again
  report: () => request<VulnStatus & { totals: FindingTotals; minions: VulnMinion[]; vulns: VulnSummary[]; accepted: VulnAccepted[] }>('/api/vulns?wait=0'),
  /** per-minion counts only, without waiting for a report that's being built */
  minions: () => request<VulnStatus & { minions: VulnMinion[] }>('/api/vulns?only=minions&wait=0'),
  minion: (id: string) => request<VulnStatus & { minion: VulnMinion; findings: VulnFinding[] }>(`/api/vulns/minions/${encodeURIComponent(id)}`),
  /** CSV of every finding matching the page's filters; fix is 1 (has a fixed version to install), 0 (has none) or inactive (in a kernel that isn't running) */
  exportUrl: (f: { severity?: string; fix?: Fix; due?: string; q?: string }) => {
    const p = new URLSearchParams()
    if (f.severity) p.set('severity', f.severity)
    if (f.fix) p.set('fix', f.fix)
    if (f.due) p.set('due', f.due)
    if (f.q) p.set('q', f.q)
    const qs = p.toString()
    return `/api/vulns/export${qs ? `?${qs}` : ''}`
  },
  byId: (id: string) => request<VulnStatus & { vuln: Vuln; minions: VulnAffected[]; acceptance: VulnAcceptance | null }>(`/api/vulns/by-id/${encodeURIComponent(id)}`),
  /** accept the risk of a vulnerability, for `days` or until withdrawn */
  accept: (id: string, note: string, days: number | null) => post<{ accepted: VulnAcceptance & { id: string } }>('/api/vulns/accepted', { id, note, days }),
  minionPackages: (id: string) => request<MinionPackages>(`/api/vulns/minions/${encodeURIComponent(id)}/packages`),
  /** where packages whose name contains `q` are installed */
  packages: (q: string) => request<PackageSearch>(`/api/vulns/packages?q=${encodeURIComponent(q)}`),
  trend: (days = 90) => request<{ days: VulnDay[] }>(`/api/vulns/trend?days=${days}`),
  /** whether an enabled schedule of kind vulns keeps the inventories current */
  scheduled: () => request<{ scheduled: boolean }>('/api/vulns/scheduled'),
  unaccept: (id: string) => request<{ ok: true }>(`/api/vulns/accepted/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  /** per minion, the installed packages with a fixed version for a known vulnerability */
  fixes: (wait = 0) => request<VulnStatus & { minions: VulnFixes }>(`/api/vulns/fixes?wait=${wait}`),
}

/** minion -> installed (binary) package -> the vulnerabilities with a fixed version */
export type VulnFixes = Record<string, { ecosystem: string | null; packages: Record<string, Array<{ id: string; severity: Severity; fixed: string }>> }>

/** Something the integrity check found on a minion: in its baseline, new (a finding), or accepted. */
export interface IntegrityFinding {
  id: number
  minion: string
  check: string
  item: string
  detail: string
  state: 'baseline' | 'new' | 'accepted'
  firstSeen: string
  lastSeen: string
  /** a finding that's no longer there (kept as evidence) */
  goneAt: string | null
  acceptedBy: string | null
  acceptedAt: string | null
}

export interface IntegrityMinion {
  minion: string
  checkedAt: string
  jid: string | null
  error: string | null
  /** null: no successful check yet, so no baseline */
  baselineAt: string | null
  baseline: number
  accepted: number
  findings: number
}

export interface IntegrityOverview {
  findings: IntegrityFinding[]
  minions: IntegrityMinion[]
  schedules: Array<{ id: number; name: string; target: string; targetType: string; cron: string; enabled: boolean; lastRunAt: string | null }>
  falco: {
    /** whether Falco's URL was ever made (someone opened its setup) */
    setUp: boolean
    lastAt: string | null
    /** alerts in the last 24 hours, the urgent ones (critical and up), and on how many minions */
    day: number
    urgent: number
    minions: number
    keep: FalcoPriority
    notify: FalcoPriority
  }
}

export interface FalcoEvent {
  id: number
  at: string
  receivedAt: string
  minion: string
  hostname: string
  rule: string
  priority: FalcoPriority
  output: string
  /** JSON of Falco's output_fields and tags */
  fields: string | null
  tags: string | null
  source: string | null
}

export const integrity = {
  overview: (minion?: string) => request<IntegrityOverview>(`/api/integrity${minion ? `?minion=${encodeURIComponent(minion)}` : ''}`),
  items: (minion: string) => request<{ items: IntegrityFinding[] }>(`/api/integrity/minions/${encodeURIComponent(minion)}/items`),
  accept: (sel: { ids?: number[]; minion?: string }) => post<{ accepted: number }>('/api/integrity/accept', sel),
  reset: (minion: string) => post<{ ok: true }>(`/api/integrity/minions/${encodeURIComponent(minion)}/reset`, {}),
  falcoEvents: (q: { minion?: string; priority?: FalcoPriority; before?: number; limit?: number } = {}) => {
    const p = new URLSearchParams()
    if (q.minion) p.set('minion', q.minion)
    if (q.priority) p.set('priority', q.priority)
    if (q.before) p.set('before', String(q.before))
    if (q.limit) p.set('limit', String(q.limit))
    const qs = p.toString()
    return request<{ events: FalcoEvent[]; more: boolean }>(`/api/falco/events${qs ? `?${qs}` : ''}`)
  },
  falcoSetup: () => request<{ url: string; keep: FalcoPriority; notify: FalcoPriority }>('/api/falco/setup'),
  rotateFalcoToken: () => post<{ url: string }>('/api/falco/token', {}),
}
