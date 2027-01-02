import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { and, count, desc, eq, inArray, or } from 'drizzle-orm'
import { Hono } from 'hono'
import { compress } from 'hono/compress'
import { secureHeaders } from 'hono/secure-headers'
import { timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from 'hono'
import { auditCsv, auditFilter, auditWhere } from './audit'
import { CLIENT_IP_HEADER, createAuth, emailFor } from './auth'
import { isUsername, USERNAME_RULE } from '../src/lib/username'
import { loadConfig } from './config'
import { openDatabase } from './db'
import { HistoryRecorder, returnFailed } from './history'
import { INSTANCE_ID, Leader } from './leader'
import { LoopDelay } from './loop'
import { JOB_RESULTS, jobHistory, jobsCsv } from './job-history'
import { minionJobs } from './minion-jobs'
import { fleetFailures } from './failures'
import { MinionCollector, minionRoutes, minionState } from './minions'
import { complianceCounts } from './summaries'
import { collectMetrics, formatMetrics } from './metrics'
import { Notifier } from './notify'
import { PresenceWatcher } from './presence'
import { systemStatus } from './system'
import { UbuntuVexClient } from './ubuntu-status'
import { OsvClient, VulnService } from './vulns'
import { automationRoutes } from './routes/automation'
import { pushRoutes } from './routes/push'
import { targetRoutes } from './routes/targets'
import { noteRoutes } from './routes/notes'
import { queryRoutes } from './routes/queries'
import { scopeRoutes } from './routes/scopes'
import { changeRoutes } from './routes/changes'
import { tokenRoutes, userForToken } from './tokens'
import { KeyAutoAccept, keyRuleRoutes } from './keyrules'
import { recordSeen, seenRoutes } from './seen'
import { reportRoutes, WeeklyReport } from './report'
import { slackRoutes } from './slack'
import { windowRoutes } from './windows'
import { hookRoutes, hookUser } from './runbook-hooks'
import { runbookRoutes, RunbookRunner, runbookScheduler, scheduleUser } from './runbooks'
import { smtpMailer } from './mail'
import { peerRoutes, summarize } from './peers'
import { ChangeRunner, needsApproval } from './changes'
import { cachedExpand, checkScope, loadScope } from './scope'
import { narrowRead, pick, refuseRead, sees, visibleEvent, visibleList, type Visible } from './visible'
import { vulnRoutes } from './routes/vulns'
import { inviteRoutes } from './invites'
import { securityRoutes } from './routes/security'
import { integrityRoutes } from './routes/integrity'
import { Scheduler } from './scheduler'
import { authorize, jidOf } from './policy'
import { isRole, ROLE_PERMS, type Role } from './roles'
import pkg from '../package.json' with { type: 'json' }
import { EventHub } from './events'
import { SaltService, UpstreamError } from './salt'
import type { AuditRow, Env, SessionUser } from './types'

const config = loadConfig()
const { db, schema, provider } = await openDatabase(config)
let auth = createAuth(config, db, schema, provider)
let ssoActive = !!config.oidc
const startedAt = new Date()

// Better Auth reads the OIDC discovery document once, when it is created, and drops the provider if
// that fails. If the IdP isn't reachable at start-up, keep checking and rebuild auth once it is.
if (config.oidc) {
  const discoveryUrl = config.oidc.discoveryUrl
  const reachable = () =>
    fetch(discoveryUrl, { signal: AbortSignal.timeout(5000) })
      .then((r) => r.ok)
      .catch(() => false)
  if (!(await reachable())) {
    ssoActive = false
    console.warn(`sso: ${discoveryUrl} is not reachable yet; SSO stays off until it is`)
    const retry = setInterval(async () => {
      if (!(await reachable())) return
      clearInterval(retry)
      auth = createAuth(config, db, schema, provider)
      ssoActive = true
      console.log('sso: identity provider reachable, SSO enabled')
    }, 10_000)
  }
}
const salt = new SaltService(config.saltApi)
// for work nobody waits for, so a busy scheduler never takes a user's turn at salt-api
const saltBackground = salt.background()
// one connection to the master's event bus for the recorder and every open tab
const events = new EventHub(salt)
// a key came, went or changed: the key lists kept for a moment are out of date
events.tap((e) => {
  if (e.tag === 'salt/key' || e.tag === 'salt/auth') salt.forget('key.')
})
// accepted minion ids, so minions whose key was deleted drop out of the vulnerability report
let keysCache: { at: number; ids: string[]; pending: number } | null = null
/** The master's keys, kept for a minute: accepted minion ids, and how many wait for approval. */
const keyList = async () => {
  if (!keysCache || Date.now() - keysCache.at > 60_000) {
    const res = (await salt.call({ client: 'wheel', fun: 'key.list_all' })) as { data?: { return?: { minions?: string[]; minions_pre?: string[] } } } | null
    const ids = res?.data?.return?.minions
    if (!Array.isArray(ids)) return null
    keysCache = { at: Date.now(), ids, pending: res?.data?.return?.minions_pre?.length ?? 0 }
  }
  return keysCache
}
const acceptedMinions = async () => (await keyList())?.ids ?? null
// ROLE: a web instance leaves the background work to a worker, a worker doesn't serve the UI or API
const background = config.role !== 'web'
const vulns = new VulnService(db, schema, new OsvClient(config.osvApiUrl), {
  minions: acceptedMinions,
  builds: background,
  fixDeadlines: config.fixDeadlines,
  // also on a web instance, which looks nothing up: without it, it doesn't show the worker's statuses
  ubuntu: config.ubuntuVexUrl ? new UbuntuVexClient(config.ubuntuVexUrl) : null,
})
const history = new HistoryRecorder(db, schema, events, config.historyDays, config.auditDays, saltBackground)
const notifier = new Notifier(db, schema, config.publicUrl)
if (config.smtpUrl) notifier.mail = smtpMailer(config.smtpUrl, config.smtpFrom)
history.onEvent((tag, data) => notifier.onEvent(tag, data))
history.onReturn((r) => notifier.onReturn(r))
const weeklyReport = new WeeklyReport({ db, schema, accepted: acceptedMinions, send: (m) => notifier.emit('report', m), overdue: () => vulns.overdueCount() })
// the fleet's state for Minions, Map and Overview, read from the master here instead of by every page
const minions = new MinionCollector({ db, schema, salt: saltBackground, checksStatus: config.presenceMinutes <= 0 })
history.onEvent((tag) => minions.onEvent(tag))
history.onReturn((r) => void minions.onReturn(r).catch((e) => console.warn('minions: recording a return failed', e)))
const presence = new PresenceWatcher(saltBackground, notifier, config.presenceMinutes * 60_000, 2, (up, down) => Promise.all([recordSeen(db, schema, up), minions.recordStatus(up, down)]))
// with several instances on one database, only the lease holder follows the event bus and watches
// for minions going down, so jobs are recorded once and alerts aren't duplicated
const eventsLeader = new Leader(db, schema, 'events', {
  onAcquire: () => {
    history.start()
    presence.start()
    minions.start()
    weeklyReport.start()
    vulns.watch()
  },
  onLose: () => {
    history.stop()
    presence.stop()
    minions.stop()
    weeklyReport.stop()
    vulns.unwatch()
  },
})
if (background) eventsLeader.start()

const loopDelay = new LoopDelay()
loopDelay.start()

// a web instance records nothing itself: say so when no worker has held the lease for a while
if (config.role === 'web') {
  let unfollowedSince: number | null = null
  let warned = false
  setInterval(() => {
    void eventsLeader
      .holderNow()
      .then((holder) => {
        if (holder) {
          if (warned) console.log('events: a worker follows the event bus again')
          unfollowedSince = null
          warned = false
          return
        }
        unfollowedSince ??= Date.now()
        // once per outage, after two minutes without a worker (one may just be restarting)
        if (!warned && Date.now() - unfollowedSince >= 120_000) {
          warned = true
          console.warn('events: no instance follows the event bus, so jobs are not recorded and schedules do not run; start one with ROLE=worker or ROLE=all')
        }
      })
      .catch(() => undefined)
  }, 60_000).unref()
}

const app = new Hono<Env>()

/** The caller's IP: the socket peer, or the first X-Forwarded-For hop when behind a trusted proxy. */
function clientIp(c: Context<Env>) {
  if (config.trustProxy) {
    const fwd = c.req.header('x-forwarded-for')?.split(',')[0]?.trim()
    if (fwd) return fwd
  }
  return c.env.incoming?.socket?.remoteAddress ?? null
}

// gzip for the UI bundle and JSON answers (fleet grains, history) when no proxy in front compresses
// them; the event stream is left alone (its content type isn't compressible, so it keeps flushing)
app.use('*', compress())

app.use(
  '*',
  secureHeaders({
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      connectSrc: ["'self'"],
      imgSrc: ["'self'", 'data:'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ['https://fonts.gstatic.com'],
      frameAncestors: ["'none'"],
    },
    referrerPolicy: 'same-origin',
    xFrameOptions: 'DENY',
  }),
)

app.get('/healthz', (c) => c.text('ok\n'))

// Prometheus scrape endpoint, off unless METRICS_TOKEN is set (key and schedule names aren't public)
app.get('/metrics', async (c) => {
  if (!config.metricsToken) return c.text('Not found\n', 404)
  const given = Buffer.from(c.req.header('authorization')?.replace(/^Bearer\s+/i, '') ?? '')
  const want = Buffer.from(config.metricsToken)
  if (given.length !== want.length || !timingSafeEqual(given, want)) return c.text('Unauthorized\n', 401, { 'WWW-Authenticate': 'Bearer' })
  const gauges = await collectMetrics({ db, schema, salt: { call: saltBackground.call, stats: salt.stats }, version: pkg.version, isLeader: eventsLeader.isLeader, followed: !!(await eventsLeader.holderNow().catch(() => null)), loopDelay: loopDelay.takeMax() })
  return c.text(formatMetrics(gauges), 200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' })
})

// a worker answers health checks and metrics only
if (config.role === 'worker') app.all('*', (c) => c.text('This instance is a worker (ROLE=worker); the UI and API are served by the web instances\n', 404))

// The API is cookie-authenticated, so refuse state-changing requests from other origins.
// Browsers always send Origin on POST; requests without one (curl, scripts) carry no cookies by accident.
const trustedOrigins = new Set([config.publicUrl, ...config.trustedOrigins])
app.use('/api/*', async (c, next) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    const origin = c.req.header('origin')
    if (origin && !trustedOrigins.has(origin)) return c.json({ error: 'Cross-origin request refused' }, 403)
  }
  await next()
})

app.on(['GET', 'POST'], '/api/auth/*', async (c) => {
  // hand Better Auth a trustworthy client IP for its rate limiter (overwriting anything the client sent)
  const headers = new Headers(c.req.raw.headers)
  headers.set(CLIENT_IP_HEADER, clientIp(c) ?? 'unknown')
  const res = await auth.handler(new Request(c.req.raw, { headers }))
  // our session hook refusing a user surfaces as a 500 from Better Auth; it's a 403
  if (res.status === 500 && res.headers.get('content-type')?.includes('json')) {
    const body = (await res.clone().json().catch(() => null)) as { code?: string } | null
    if (body?.code === 'FAILED_TO_CREATE_SESSION') return c.json({ error: 'This account cannot sign in here', code: body.code }, 403)
  }
  return res
})

app.use('/api/*', async (c, next) => {
  // runbook webhooks check their own secret; their bearer token isn't an API token
  // and so does Falco, with the token in its URL
  if (c.req.path.startsWith('/api/hooks/') || c.req.path.startsWith('/api/ingest/')) {
    c.set('user', null)
    c.set('expiresAt', null)
    c.set('via', 'session')
    return next()
  }
  // scripts and CI use a personal API token; the web UI, its session cookie
  const bearer = /^Bearer (\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
  if (bearer) {
    const user = await userForToken(db, schema, bearer)
    if (!user) return c.json({ error: 'Invalid or expired API token' }, 401)
    c.set('user', user)
    c.set('expiresAt', null)
    c.set('via', 'token')
    return next()
  }
  const s = await auth.api.getSession({ headers: c.req.raw.headers })
  c.set('user', (s?.user as SessionUser | undefined) ?? null)
  c.set('expiresAt', s?.session.expiresAt ? new Date(s.session.expiresAt) : null)
  c.set('via', 'session')
  await next()
})

const userCount = async () => (await db.select({ n: count() }).from(schema.user))[0]?.n ?? 0

app.get('/api/config', async (c) =>
  c.json({
    mode: 'server',
    version: pkg.version,
    setupRequired: (await userCount()) === 0,
    sso: config.oidc ? { name: config.oidc.name, providerId: 'oidc', rolesFromIdp: !!config.oidc.roleClaim } : null,
    passwordLogin: config.oidc ? config.passwordLogin : 'all',
    approval: config.approval,
  }),
)

// first run: create the initial admin while there are no users at all
let settingUp = false
app.post('/api/setup', async (c) => {
  if (settingUp || (await userCount()) > 0) return c.json({ error: 'Setup is already done' }, 409)
  settingUp = true
  try {
    const body = await c.req.json<{ username?: string; name?: string; password?: string }>()
    const username = body.username?.trim().toLowerCase() ?? ''
    if (!isUsername(username)) return c.json({ error: `Username: ${USERNAME_RULE}` }, 400)
    if (!body.password || body.password.length < 10) return c.json({ error: 'Password must be at least 10 characters' }, 400)
    await auth.api.createUser({ body: { email: emailFor(username), password: body.password, name: body.name?.trim() || username, role: 'admin', data: { username } } })
    return c.json({ ok: true })
  } finally {
    settingUp = false
  }
})

app.get('/api/me', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  const role = isRole(user.role) ? user.role : 'viewer'
  // the minions they're limited to, if any, so the UI can say so
  const scope = await loadScope(db, schema, user.id)
  // for their own Security page: whether a second step is on, and whether there is a password to ask for (SSO users have none)
  const [row] = await db.select({ twoFactor: schema.user.twoFactorEnabled }).from(schema.user).where(eq(schema.user.id, user.id)).limit(1)
  const credential = await db.select({ id: schema.account.id }).from(schema.account).where(and(eq(schema.account.userId, user.id), eq(schema.account.providerId, 'credential'))).limit(1)
  return c.json({
    user: { id: user.id, name: user.name, username: user.username, role },
    perms: ROLE_PERMS[role],
    scope,
    saltMaster: config.saltMaster,
    expiresAt: c.get('expiresAt'),
    signIn: { twoFactor: !!row?.twoFactor, password: credential.length > 0 },
  })
})

const audit = (row: AuditRow) => db.insert(schema.auditLog).values({ ...row, at: new Date() })

// here, before the routes whose guards cover everything mounted after them: an invitation link is
// opened by someone who isn't signed in yet
app.route(
  '/api',
  inviteRoutes({
    db,
    schema,
    audit,
    createUser: async (u) => (await auth.api.createUser({ body: { email: emailFor(u.username), password: u.password, name: u.name, role: u.role as Exclude<Role, 'none'>, data: { username: u.username } } })).user.id,
    passwordAllowed: (role) => !(config.oidc && config.passwordLogin === 'admins' && role !== 'admin'),
  }),
)

// enrollment windows accept matching new keys; the event bus is followed by one instance only
const keyAutoAccept = new KeyAutoAccept({ db, schema, salt: saltBackground, notify: (m) => notifier.emit('pending_key', m), audit })
history.onEvent((tag, data) => void keyAutoAccept.onEvent(tag, data).catch((e) => console.warn('keys: auto-accept failed', e)))

/** Which minions a target matches, from the master's grains cache, for scoped users' calls. */
const expandTarget = cachedExpand(async (tgt, tgtType) => Object.keys(((await salt.call({ client: 'runner', fun: 'cache.grains', tgt, tgt_type: tgtType })) ?? {}) as Record<string, unknown>))

/** The minions a user sees: null for the whole fleet, else the ones their scope matches now. */
async function visibleTo(user: SessionUser): Promise<Visible> {
  const scope = await loadScope(db, schema, user.id)
  return scope ? new Set(await expandTarget(scope.target, scope.targetType)) : null
}

/** Where recorded jobs ran, for narrowing jobs.list_jobs. */
async function jobMinions(jids: string[]) {
  const t = schema.job
  const out = new Map<string, string[]>()
  for (let i = 0; i < jids.length; i += 400) {
    const rows = await db.select({ jid: t.jid, minions: t.minions }).from(t).where(inArray(t.jid, jids.slice(i, i + 400)))
    for (const r of rows) out.set(r.jid, visibleList(null, r.minions) ?? [])
  }
  return out
}

/**
 * One salt-api call on a user's behalf, with every check the console's calls get: the role's
 * permissions, the user's scope, approvals, and the audit log. Used by /api/salt and Slack.
 */
async function saltAs(user: SessionUser, input: unknown, ip: string | null, opts: { approved?: boolean; background?: boolean } = {}): Promise<{ status: number; body: { return?: unknown; error?: string; needsApproval?: boolean } }> {
  const username = user.username ?? user.name
  const decision = authorize(user.role, username, input)
  if (!decision.ok) {
    if (decision.status === 403 && decision.fun) {
      await audit({ userId: user.id, username, role: user.role, client: decision.client ?? '?', fun: decision.fun, outcome: 'denied', error: decision.reason, ip })
    }
    return { status: decision.status, body: { error: decision.reason } }
  }
  const { audited } = decision
  let { low } = decision
  // a scoped user runs only on their minions: the target is checked and narrowed to them
  const scope = await loadScope(db, schema, user.id)
  // and reads what the master knows about the fleet (status, grains, jobs, keys) for them alone
  let visible: Visible = null
  if (scope) {
    const narrowed = await checkScope(scope, low, expandTarget).catch((e: Error) => ({ ok: false as const, reason: `Couldn't check your access: ${e.message}` }))
    if (!narrowed.ok) {
      await audit({ userId: user.id, username, role: user.role, client: String(low.client), fun: String(low.fun), target: typeof low.tgt === 'string' ? low.tgt : null, targetType: typeof low.tgt_type === 'string' ? low.tgt_type : null, outcome: 'denied', error: narrowed.reason, ip })
      return { status: 403, body: { error: narrowed.reason } }
    }
    low = narrowed.low
    if (!String(low.client).startsWith('local')) {
      visible = new Set(await expandTarget(scope.target, scope.targetType).catch(() => []))
      const refused = refuseRead(visible, low)
      if (refused) return { status: 403, body: { error: refused } }
    }
  }
  // with APPROVAL_REQUIRED=risky, an operator's command that changes minions goes through a change
  // a runbook run an admin approved has had its approval
  if (!opts.approved && String(low.client).startsWith('local') && needsApproval(config.approval, user.role, String(low.fun), (low.kwarg ?? {}) as Record<string, unknown>)) {
    const reason = `${String(low.fun)} needs an admin's approval: request it as a change`
    await audit({ userId: user.id, username, role: user.role, client: String(low.client), fun: String(low.fun), target: typeof low.tgt === 'string' ? low.tgt : null, targetType: typeof low.tgt_type === 'string' ? low.tgt_type : null, outcome: 'denied', error: reason, ip })
    return { status: 403, body: { error: reason, needsApproval: true } }
  }
  const base = {
    userId: user.id,
    username,
    role: user.role,
    client: String(low.client),
    fun: String(low.fun),
    target: typeof low.tgt === 'string' ? low.tgt : null,
    targetType: typeof low.tgt_type === 'string' ? low.tgt_type : null,
    args: JSON.stringify({ arg: low.arg ?? [], kwarg: low.kwarg ?? {}, ...Object.fromEntries(Object.entries(low).filter(([k]) => !['client', 'fun', 'tgt', 'tgt_type', 'arg', 'kwarg', 'metadata'].includes(k))) }),
    ip,
  }
  try {
    const ret = await salt.call(low, { lane: opts.background ? 'background' : 'interactive' })
    if (audited) await audit({ ...base, jid: jidOf(ret), outcome: 'ok' })
    return { status: 200, body: { return: visible ? await narrowRead(visible, low, ret, jobMinions) : ret } }
  } catch (e) {
    const err = e instanceof UpstreamError ? e : new UpstreamError(String(e), 502)
    if (audited) await audit({ ...base, outcome: 'error', error: err.message })
    return { status: err.status, body: { error: err.message } }
  }
}

app.post('/api/salt', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  const res = await saltAs(user, await c.req.json().catch(() => null), clientIp(c))
  return c.json(res.body, res.status as 200)
})

// how often a scoped user's open event stream looks again at which minions they see
const VISIBLE_REFRESH_MS = 60_000

app.get('/api/salt/events', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  try {
    // a scoped user gets only the events about their minions
    let only: Parameters<typeof events.open>[2]
    const scope = await loadScope(db, schema, user.id)
    if (scope) {
      let visible = new Set(await expandTarget(scope.target, scope.targetType))
      const again = setInterval(() => {
        expandTarget(scope.target, scope.targetType).then(
          (ids) => (visible = new Set(ids)),
          () => undefined,
        )
      }, VISIBLE_REFRESH_MS)
      again.unref?.()
      c.req.raw.signal.addEventListener('abort', () => clearInterval(again), { once: true })
      only = (e) => {
        const seen = visibleEvent(visible, e.tag, e.data)
        return seen === 'same' ? e.frame : seen ? EventHub.frame(e.tag, seen) : null
      }
    }
    return new Response(await events.open(c.req.raw.signal, undefined, only), { headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' } })
  } catch (e) {
    return c.json({ error: e instanceof Error ? e.message : 'events failed' }, 502)
  }
})

const canReadAudit = (user: SessionUser | null) => user?.role === 'admin' || user?.role === 'operator'

app.get('/api/audit', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  if (!canReadAudit(user)) return c.json({ error: 'Admins and operators only' }, 403)
  const limit = Math.min(Number(c.req.query('limit') ?? 100) || 100, 500)
  const t = schema.auditLog
  const rows = await db.select().from(t).where(auditWhere(schema, auditFilter((k) => c.req.query(k)))).orderBy(desc(t.id)).limit(limit)
  return c.json({ rows })
})

const AUDIT_EXPORT_MAX = 100_000

app.get('/api/audit/export', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  if (!canReadAudit(user)) return c.json({ error: 'Admins and operators only' }, 403)
  const t = schema.auditLog
  const filter = { ...auditFilter((k) => c.req.query(k)), before: null }
  const rows = await db.select().from(t).where(auditWhere(schema, filter)).orderBy(desc(t.id)).limit(AUDIT_EXPORT_MAX)
  const name = `audit-${new Date().toISOString().slice(0, 10)}.csv`
  return c.body(auditCsv(rows), 200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' })
})

// ---- job history (recorded from the event bus by HistoryRecorder) ----

app.get('/api/history/jobs', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  const limit = Math.min(Number(c.req.query('limit') ?? 100) || 100, 500)
  const before = Number(c.req.query('before')) || null
  const result = JOB_RESULTS.find((x) => x === c.req.query('result')) ?? null
  const rows = await jobHistory(db, schema, { q: c.req.query('q'), result, before, limit, visible: await visibleTo(user) })
  return c.json({ rows, retentionDays: config.historyDays })
})

// before /:jid, which would take "export" for a jid
const JOBS_EXPORT_MAX = 100_000
app.get('/api/history/jobs/export', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  const result = JOB_RESULTS.find((x) => x === c.req.query('result')) ?? null
  const rows = await jobHistory(db, schema, { q: c.req.query('q'), result, limit: JOBS_EXPORT_MAX, visible: await visibleTo(user) })
  const name = `jobs-${new Date().toISOString().slice(0, 10)}.csv`
  return c.body(jobsCsv(rows), 200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' })
})

app.get('/api/history/jobs/:jid', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  const jid = c.req.param('jid')
  const [jobRow] = await db.select().from(schema.job).where(eq(schema.job.jid, jid)).limit(1)
  if (!jobRow) return c.json({ error: 'Not in history' }, 404)
  const visible = await visibleTo(user)
  const returns = (await db.select().from(schema.jobReturn).where(eq(schema.jobReturn.jid, jid))).filter((x) => sees(visible, x.minion))
  const job = visible ? { ...jobRow, minions: JSON.stringify(visibleList(visible, jobRow.minions) ?? []), returned: returns.length, failed: returns.filter(returnFailed).length } : jobRow
  // a job that ran on none of a scoped user's minions isn't theirs to see
  if (visible && job.minions === '[]' && !returns.length) return c.json({ error: 'Not in history' }, 404)
  return c.json({ job, returns: returns.map((x) => ({ ...x, ret: x.ret ? JSON.parse(x.ret) : null })) })
})

/** Jobs that ran on one minion, with its own result in each. */
app.get('/api/history/minions/:id/jobs', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  if (!sees(await visibleTo(user), c.req.param('id'))) return c.json({ error: 'Outside your access' }, 403)
  const limit = Math.min(Number(c.req.query('limit') ?? 50) || 50, 200)
  const rows = await minionJobs(db, schema, c.req.param('id'), { before: Number(c.req.query('before')) || null, limit })
  return c.json({ rows, retentionDays: config.historyDays })
})

/** Each minion's result in the latest compliance check that it returned from. */
app.get('/api/history/compliance/minions', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  const all = pick(await visibleTo(user), (await minionState(db, schema)).minions)
  return c.json({ minions: Object.fromEntries(Object.entries(all).flatMap(([id, m]) => (m.compliance ? [[id, m.compliance]] : []))) })
})

/** What still fails in the recent state runs, grouped by state and error. */
const FAILURE_HOURS = [24, 72, 168]
app.get('/api/history/failures', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  const hours = FAILURE_HOURS.find((h) => h === Number(c.req.query('hours'))) ?? 24
  return c.json({ ...(await fleetFailures(db, schema, { hours, visible: await visibleTo(user) })), hours, retentionDays: config.historyDays })
})

/** For admins: whether salt-api, the event bus, the database and notifications work. */
app.get('/api/system', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  if (user.role !== 'admin') return c.json({ error: 'Admins only' }, 403)
  return c.json(await systemStatus({ db, schema, salt, config, version: pkg.version, instance: INSTANCE_ID, startedAt, leader: eventsLeader, stream: events.status, ssoActive }))
})

/** Each minion's pending upgrades from the latest patch scan that it answered. */
app.get('/api/history/updates/minions', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  const all = pick(await visibleTo(user), (await minionState(db, schema)).minions)
  return c.json({ minions: Object.fromEntries(Object.entries(all).flatMap(([id, m]) => (m.updates ? [[id, m.updates]] : []))) })
})

/** Past compliance checks (dry-run highstates) with per-status minion counts. */
app.get('/api/history/compliance', async (c) => {
  const user = c.get('user')
  if (!user) return c.json({ error: 'Not signed in' }, 401)
  const limit = Math.min(Number(c.req.query('limit') ?? 30) || 30, 200)
  const visible = await visibleTo(user)
  const t = schema.job
  // a scoped user's checks are the ones that ran on any of their minions, counted on those alone
  const jobs = (
    await db
      .select()
      .from(t)
      .where(and(eq(t.dryRun, true), or(eq(t.fun, 'state.apply'), eq(t.fun, 'state.highstate'))))
      .orderBy(desc(t.startedAt))
      .limit(visible ? limit * 5 : limit)
  )
    .map((j) => ({ ...j, list: visibleList(visible, j.minions) ?? [] }))
    .filter((j) => !visible || j.list.length)
    .slice(0, limit)
  const jids = jobs.map((j) => j.jid)
  const rets = jids.length ? await db.select({ jid: schema.jobReturn.jid, minion: schema.jobReturn.minion, summary: schema.jobReturn.summary }).from(schema.jobReturn).where(inArray(schema.jobReturn.jid, jids)) : []
  const runs = jobs.map((j) => {
    const mine = rets.filter((x) => x.jid === j.jid && sees(visible, x.minion))
    const counts = complianceCounts(mine, j.list.length)
    return { jid: j.jid, target: j.target, targetType: j.targetType, startedAt: j.startedAt, by: j.shakerUser ?? j.saltUser, args: j.args, counts }
  })
  return c.json({ runs })
})

const scheduler = new Scheduler(db, schema, saltBackground, notifier, (row) => audit({ ...row, role: 'system' }))
scheduler.vulns = vulns
if (background) scheduler.start()
// batched rollouts and approved changes; claims each step in the database, so every instance can run it
const changeRunner = new ChangeRunner({ db, schema, salt: saltBackground, notifier, audit, expand: expandTarget })
if (background) changeRunner.start()

/** Who a runbook run acts as: its starter, while their account still may run commands. */
async function activeUser(id: string): Promise<SessionUser | null> {
  // a scheduled run acts as its schedule
  if (id.startsWith('schedule:')) return scheduleUser(db, schema, id)
  // and a webhook's, as the webhook
  if (id.startsWith('hook:')) return hookUser(db, schema, id)
  const u = schema.user
  const [row] = await db.select({ id: u.id, name: u.name, username: u.username, role: u.role, banned: u.banned }).from(u).where(eq(u.id, id)).limit(1)
  if (!row || row.banned || !row.role || row.role === 'none' || row.role === 'viewer') return null
  return { id: row.id, name: row.name, username: row.username, role: row.role }
}
const runbookRunner = new RunbookRunner({ db, schema, saltAs, loadUser: activeUser, notifier, expand: expandTarget })
if (background) runbookRunner.start()
scheduler.runbooks = runbookScheduler({ db, schema, runner: runbookRunner, notifier, audit, approval: config.approval })
// before automation: its admin-only middleware covers /api/* from where it's mounted
// first: Slack signs its requests instead of signing in, and targetRoutes' guard covers every /api route after it
app.route('/api', integrityRoutes({ db, schema, notifier, audit, publicUrl: config.publicUrl, falco: config.falco, visibleTo }))
app.route('/api', slackRoutes({ db, schema, secret: config.slackSigningSecret, publicUrl: config.publicUrl, saltAs, audit }))
app.route('/api', windowRoutes({ db, schema, audit }))
app.route('/api', runbookRoutes({ db, schema, runner: runbookRunner, notifier, audit, approval: config.approval, visibleTo }))
app.route('/api', hookRoutes({ db, schema, runner: runbookRunner, notifier, audit, approval: config.approval }))
app.route('/api', targetRoutes({ db, schema }))
app.route('/api', noteRoutes({ db, schema, audit, visibleTo }))
app.route('/api', queryRoutes({ db, schema }))
app.route('/api', scopeRoutes({ db, schema, audit }))
app.route('/api', securityRoutes({ db, schema, audit }))
app.route('/api', tokenRoutes({ db, schema, audit }))
app.route('/api', keyRuleRoutes({ db, schema, audit }))
app.route('/api', reportRoutes({ report: weeklyReport }))
const summary = () =>
  summarize({
    db,
    schema,
    name: config.instanceName,
    version: pkg.version,
    url: config.publicUrl,
    keys: async () => {
      const k = await keyList().catch(() => null)
      return k && { accepted: k.ids, pending: k.pending }
    },
  })
app.route('/api', peerRoutes({ db, schema, audit, self: summary }))
app.route('/api', minionRoutes({ db, schema, collector: minions, salt, visibleTo }))
app.route('/api', seenRoutes({ db, schema, checking: config.presenceMinutes > 0, visibleTo }))
app.route('/api', changeRoutes({ db, schema, runner: changeRunner, notifier, audit, expand: expandTarget, approval: config.approval, visibleTo }))
app.route('/api', vulnRoutes({ vulns, audit, visibleTo }))
app.route('/api', pushRoutes({ db, schema, notifier, audit }))
app.route('/api', automationRoutes({ db, schema, scheduler, notifier, audit }))

app.all('/api/*', (c) => c.json({ error: 'Not found' }, 404))

// the built SPA; unknown paths fall back to index.html for client-side routing
const indexHtml = join(config.staticDir, 'index.html')
app.use('/assets/*', serveStatic({ root: config.staticDir, onFound: (_p, c) => c.header('Cache-Control', 'public, max-age=31536000, immutable') }))
app.use('*', serveStatic({ root: config.staticDir }))
app.get('*', (c) => {
  if (!existsSync(indexHtml)) return c.text('UI not built: run npm run build', 404)
  c.header('Cache-Control', 'no-cache')
  return c.html(readFileSync(indexHtml, 'utf8'))
})

const server = serve({ fetch: app.fetch, port: config.port }, (info) => {
  console.log(`salt-shaker ${pkg.version} listening on :${info.port} (role ${config.role}, ${provider}, salt-api ${config.saltApi.url})`)
})

// release the events lease on shutdown so another instance takes over without waiting for it to expire
for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, async () => {
    scheduler.stop()
    loopDelay.stop()
    await eventsLeader.stop()
    events.stop()
    server.close()
    process.exit(0)
  })
}
