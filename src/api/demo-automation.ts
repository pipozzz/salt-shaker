import { Cron } from 'croner'
import { demoRemedyChange } from './demo-changes'
import { demoRunbookCheck, demoRunbookName, demoRunsBy, demoScheduledRun, setDemoRunbookUsers } from './demo-runbooks'
import { demoTrendDays } from './demo-vulns'
import { readRecipients } from '../lib/recipients'
import { nextOpening, openingAt } from '../lib/windows'
import { demoWindowList } from './demo-windows'
import { INVENTORY_KWARG, INVENTORY_SCRIPT } from '../lib/inventory'
import { integritySql } from '../lib/integrity'
import { checkQuery, osqueryCall, OSQUERY_LIBRARY } from '../lib/osquery'
import { recordDemoAudit } from './demo-audit'
import { reportMessage, type ReportStats } from '../lib/report'
import { demoJob, demoJobHistory, demoMinionStatus } from './mock'
import type { automation, AutomationMeta, Channel, NotifyEvent, Schedule, ScheduleInput, ScheduleKind, ScheduleRun } from './server'

/*
 * Schedules and notification channels in the demo: kept in memory (they're gone on reload), with a
 * few made up to start from. Nothing is sent and nothing runs on a schedule; "Run now" records a run.
 */

const KINDS: Record<ScheduleKind, string> = {
  compliance: 'Compliance check (state.apply test=True)',
  patches: 'Patch scan (pkg.list_upgrades)',
  vulns: 'Vulnerability scan (package inventory)',
  osquery: 'osquery query (alert on changes)',
  integrity: 'Integrity check (signs of a break-in, with osquery)',
  function: 'Any function',
  runbook: 'A runbook',
}

const EVENTS: Record<NotifyEvent, string> = {
  drift: 'A scheduled compliance check found drift or errors',
  patches: 'A scheduled patch scan found upgrades',
  vulns: 'A scheduled vulnerability scan found critical or high vulnerabilities with a fix',
  osquery: "A scheduled osquery query's results changed since its last run",
  integrity: 'A scheduled integrity check found signs of a break-in: something new or suspicious on a minion',
  falco: 'Falco saw something suspicious happen on a minion (at FALCO_NOTIFY_PRIORITY or above)',
  acceptance: 'An accepted vulnerability risk ends within 3 days, or has ended',
  deadline: 'A vulnerability is due for a fix within 3 days, or past its fix deadline',
  approval: 'A change is waiting for an admin to approve it',
  change: 'A change finished, was stopped by failures, or failed to start',
  schedule: 'Any scheduled run finished',
  job_failed: 'A job failed on any minion',
  pending_key: 'A new minion is waiting for key approval',
  minion_down: 'A minion stopped responding, or is back',
  report: 'A weekly summary of the fleet, on Mondays at 8:00',
  runbook: 'A runbook run finished, stopped or failed',
}

/** a made-up secret in the server's format; the demo sends nothing it could sign */
const demoSecret = () => `whsec_${Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'[b % 64]).join('')}`

const delay = <T>(v: T) => new Promise<T>((r) => setTimeout(() => r(v), 120))
const fail = (message: string) => Promise.reject(new Error(message))

type Kind = Pick<Schedule, 'kind' | 'fun' | 'args'>

/** What a schedule runs, as the server's lowstateFor builds it. */
function call(s: Kind): [fun: string, arg: unknown[], kwarg: Record<string, unknown>] {
  if (s.kind === 'compliance') return ['state.apply', [], { test: true }]
  if (s.kind === 'patches') return ['pkg.list_upgrades', [], { refresh: true }]
  if (s.kind === 'vulns') return ['cmd.run', [INVENTORY_SCRIPT], { ...INVENTORY_KWARG }]
  if (s.kind === 'osquery' || s.kind === 'integrity') {
    const c = osqueryCall(s.kind === 'integrity' ? integritySql() : (s.args?.sql ?? 'SELECT 1;'))
    return ['cmd.run', c.arg, c.kwarg]
  }
  return [s.fun ?? 'test.ping', s.args?.arg ?? [], s.args?.kwarg ?? {}]
}

/** Runs it on the simulated master, so its jobs are in the history like the server's would be. */
const start = (s: Kind & { name: string; target: string; targetType: string }, when?: Date, instant?: boolean) => {
  const [fun, arg, kwarg] = call(s)
  return demoJob(s.target, s.targetType, fun, arg, kwarg, `schedule:${s.name}`, when, instant)
}

const next = (cron: string, from = new Date()) => new Cron(cron, { paused: true }).nextRun(from)

type Seed = Kind & { name: string; target: string; targetType: string; cron: string; windowId?: number; remedy?: Schedule['remedy'] }

/** the last ten runs, one per cron slot before now, each a job in the demo's history */
function history(s: Seed, status: (i: number) => ScheduleRun['status'], detail: (i: number) => string): ScheduleRun[] {
  const c = new Cron(s.cron, { paused: true })
  const slots: Date[] = []
  const t = new Date(Date.now() - 40 * 86400_000)
  for (let d = c.nextRun(t); d && d < new Date(); d = c.nextRun(d)) slots.push(d)
  return slots.slice(-10).flatMap((d, i) => {
    const job = start(s, d, true)
    return job ? [{ jid: job.jid, startedAt: d.toISOString(), status: status(i), detail: detail(i) }] : []
  })
}

let id = 0
const now = Date.now()
const schedules: Array<Omit<Schedule, 'nextRunAt' | 'cronError'>> = []
function seed(s: Seed & Pick<Schedule, 'lastSummary'>, status: (i: number) => ScheduleRun['status'], detail: (i: number) => string) {
  const recentRuns = history(s, status, detail)
  const last = recentRuns[recentRuns.length - 1]
  schedules.push({ enabled: true, windowId: null, remedy: null, ...s, recentRuns, id: ++id, createdBy: 'demo', lastRunAt: last?.startedAt ?? null, lastJid: last?.jid ?? null })
}
seed(
  { name: 'Nightly compliance', kind: 'compliance', fun: null, args: null, target: '*', targetType: 'glob', cron: '0 2 * * *', remedy: { batchSize: '50%', maxFailures: 1 }, lastSummary: { ok: 4, drift: 1, error: 0, noreturn: 1, remedyChange: demoRemedyChange, remedyMinions: 1 } },
  (i) => (i === 6 ? 'failed' : i > 7 ? 'changed' : 'ok'),
  (i) => (i > 7 ? '4 ok · 1 drifted · 0 errors · 1 no return' : i === 6 ? '4 ok · 0 drifted · 1 error' : '5 ok · 0 drifted · 0 errors'),
)
seed(
  { name: 'Weekly patch scan', kind: 'patches', fun: null, args: null, target: '*', targetType: 'glob', cron: '0 6 * * 1', windowId: 1, lastSummary: { needUpdates: 5, packages: 6, scanned: 5 } },
  () => 'changed',
  () => '5 minions with 6 packages to update',
)
seed(
  {
    name: 'Vulnerability scan',
    kind: 'vulns',
    fun: null,
    args: null,
    target: '*',
    targetType: 'glob',
    cron: '30 3 * * *',
    lastSummary: { scanned: 6, notCovered: 0, affected: 5, critical: 1, high: 3, fixable: 3, inactive: 1, noreturn: 0 },
  },
  () => 'ok',
  () => '6 ok · 0 failed',
)
seed(
  {
    name: 'Watch SSH keys',
    kind: 'osquery',
    fun: null,
    args: { sql: OSQUERY_LIBRARY.find((q) => q.name === 'Authorized SSH keys')!.sql },
    target: 'web-*',
    targetType: 'glob',
    cron: '0 * * * *',
    lastSummary: { baseline: false, minions: 2, rows: 3, added: 1, removed: 0, changedMinions: 1, missing: 0, failed: 0, tooLarge: 0, noreturn: 0, examples: ['web-02: + algorithm=ssh-rsa key_end=Hh4kP9sW2xQe7uJ0aB5n key_file=/home/tmpadmin/.ssh/authorized_keys username=tmpadmin'] },
  },
  () => 'ok',
  () => '2 ok · 0 failed',
)

seed(
  {
    name: 'Integrity check',
    kind: 'integrity',
    fun: null,
    args: null,
    target: '*',
    targetType: 'glob',
    cron: '0 */6 * * *',
    lastSummary: { checked: 4, baselined: 0, found: 4, high: 4, findingMinions: 1, missing: 1, failed: 0, noreturn: 1, examples: [] },
  },
  () => 'ok',
  () => '4 ok · 1 failed',
)

// runs the highstate on the web servers in Patch nights, through the runbook (no runs yet)
schedules.push({
  id: ++id,
  name: 'Web highstate',
  kind: 'runbook',
  fun: null,
  args: { runbookId: 2, params: { target: 'web-*' } },
  target: '',
  targetType: 'glob',
  cron: '0 22 * * 2',
  windowId: 1,
  remedy: null,
  enabled: true,
  createdBy: 'pam',
  lastRunAt: null,
  lastJid: null,
  lastSummary: null,
  recentRuns: [],
})
setDemoRunbookUsers((rid) => schedules.find((s) => s.kind === 'runbook' && s.args?.runbookId === rid)?.name ?? null)

/** A runbook schedule's runs and its last one, from the runs it started (as the server does). */
function runbookView(s: (typeof schedules)[number]) {
  if (s.kind !== 'runbook') return {}
  const runs = demoRunsBy(`schedule:${s.name}`)
  const recentRuns: ScheduleRun[] = runs
    .slice(0, 10)
    .reverse()
    .map((r) => ({
      jid: `run:${r.id}`,
      run: r.id,
      startedAt: r.startedAt,
      status: r.status === 'done' ? 'ok' : r.status === 'running' || r.status === 'pending' ? 'running' : 'failed',
      detail: r.error ? `${r.status}: ${r.error}` : r.status,
    }))
  const last = recentRuns.find((r) => r.run === s.lastSummary?.run)
  return { recentRuns, runbookName: s.args?.runbookId ? demoRunbookName(s.args.runbookId) : null, lastSummary: last ? { ...s.lastSummary, status: last.detail } : s.lastSummary }
}

const channels: Channel[] = [
  { id: 1, name: 'Ops Slack', kind: 'slack', url: 'https://hooks.slack.com/…7Qx2', events: ['drift', 'vulns', 'osquery', 'integrity', 'falco', 'acceptance', 'deadline', 'job_failed', 'report'], enabled: true, lastSentAt: new Date(now - 3 * 3600_000).toISOString(), lastError: null },
  { id: 2, name: 'Incident webhook', kind: 'webhook', url: 'https://alerts.example.com/…ook', events: ['minion_down'], enabled: false, lastSentAt: null, lastError: null, signed: true },
]

/** Its cron slot, or when its window next opens after that (as the server does). */
function runsAt(s: (typeof schedules)[number]) {
  const due = next(s.cron)
  const w = s.windowId ? demoWindowList.find((x) => x.id === s.windowId) : undefined
  if (!due || !w || openingAt(w, due)) return due
  return nextOpening(w, due)?.start ?? null
}

function view(s: (typeof schedules)[number]): Schedule {
  try {
    return { ...s, ...runbookView(s), windowId: s.windowId && demoWindowList.some((w) => w.id === s.windowId) ? s.windowId : null, nextRunAt: s.enabled ? (runsAt(s)?.toISOString() ?? null) : null, cronError: null }
  } catch (e) {
    return { ...s, nextRunAt: null, cronError: e instanceof Error ? e.message : String(e) }
  }
}

/** The same checks as the server's, so the demo's form behaves the same. */
function check(s: Partial<ScheduleInput>, current?: { id: number }) {
  if (!s.name?.trim()) return 'Name is required'
  if (schedules.some((x) => x.name === s.name!.trim() && x.id !== current?.id)) return 'A schedule with this name already exists'
  if (s.kind !== 'runbook' && !s.target?.trim()) return 'Target is required'
  try {
    if (!next(s.cron ?? '')) return `Invalid schedule "${s.cron}": never runs`
  } catch (e) {
    return `Invalid schedule "${s.cron}": ${e instanceof Error ? e.message : e}`
  }
  if (s.kind === 'function' && !s.fun) return 'Function is required'
  const size = s.remedy?.batchSize?.trim()
  if (s.kind === 'compliance' && size && !/^(\d+|\d+(\.\d+)?%)$/.test(size)) return 'Batch size is a number of minions or a percentage, like 25%'
  if (s.kind === 'osquery') return checkQuery((s.args as { sql?: string } | null)?.sql ?? '')
  if (s.kind === 'runbook') {
    const a = s.args as { runbookId?: number; params?: Record<string, string> } | null
    return a?.runbookId ? demoRunbookCheck(a.runbookId, a.params ?? {}) : 'Choose a runbook'
  }
  return null
}

export const demoAutomation: typeof automation = {
  meta: () => delay<AutomationMeta>({ kinds: KINDS, events: EVENTS, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
  schedules: () => delay({ schedules: [...schedules].sort((a, b) => a.name.localeCompare(b.name)).map(view) }),
  createSchedule: (s) => {
    const error = check(s)
    if (error) return fail(error)
    schedules.push({ ...s, ...(s.kind === 'runbook' ? { target: '', targetType: 'glob' } : {}), windowId: s.windowId ?? null, remedy: s.remedy ?? null, name: s.name.trim(), fun: s.fun ?? null, args: (s.args as Schedule['args']) ?? null, id: ++id, enabled: true, createdBy: 'demo', lastRunAt: null, lastJid: null, lastSummary: null, recentRuns: [] })
    recordDemoAudit({ username: 'demo', client: 'admin', fun: 'schedule.create', target: s.name.trim(), args: JSON.stringify(s), outcome: 'ok' })
    return delay(undefined)
  },
  updateSchedule: (sid, changes) => {
    const s = schedules.find((x) => x.id === sid)
    if (!s) return fail('Not found')
    const merged = { ...s, ...changes } as typeof s & ScheduleInput
    const error = Object.keys(changes).length === 1 && 'enabled' in changes ? null : check(merged, s)
    if (error) return fail(error)
    Object.assign(s, changes)
    recordDemoAudit({ username: 'demo', client: 'admin', fun: 'schedule.update', target: s.name, args: JSON.stringify(changes), outcome: 'ok' })
    return delay(undefined)
  },
  deleteSchedule: (sid) => {
    const i = schedules.findIndex((x) => x.id === sid)
    if (i >= 0) recordDemoAudit({ username: 'demo', client: 'admin', fun: 'schedule.delete', target: schedules[i].name, outcome: 'ok' })
    if (i >= 0) schedules.splice(i, 1)
    return delay(undefined)
  },
  runSchedule: (sid) => {
    const s = schedules.find((x) => x.id === sid)
    if (!s) return fail('Not found')
    const at = new Date()
    if (s.kind === 'runbook') {
      const r = s.args?.runbookId ? demoScheduledRun(s.args.runbookId, s.args.params ?? {}, `schedule:${s.name}`) : { error: 'Its runbook no longer exists' }
      s.lastSummary = r
      if ('error' in r) return fail('The run could not start; see the schedule for details')
      s.lastRunAt = at.toISOString()
      return delay(r)
    }
    const job = start(s)
    if (!job) return fail('No minions matched the target')
    const jid = job.jid
    s.lastRunAt = at.toISOString()
    s.lastJid = jid
    s.recentRuns = [...s.recentRuns, { jid, startedAt: at.toISOString(), status: 'ok' as const, detail: `${job.minions.length} minions` }].slice(-10)
    return delay({ jid })
  },
  channels: () => delay({ channels: channels.map((c) => ({ ...c })) }),
  createChannel: (c) => {
    if (!c.name.trim()) return fail('Name is required')
    const recipients = c.kind === 'email' ? readRecipients(c.url) : null
    if (recipients && 'error' in recipients) return fail(recipients.error)
    if (!recipients && !/^https?:\/\//.test(c.url)) return fail('Webhook URL must use http or https')
    const masked = recipients ? recipients.to.join(', ') : (() => {
      const u = new URL(c.url)
      return `${u.protocol}//${u.host}/…${(u.pathname + u.search).slice(-4)}`
    })()
    const cid = Math.max(0, ...channels.map((x) => x.id)) + 1
    channels.push({ id: cid, name: c.name.trim(), kind: c.kind as Channel['kind'], url: masked, events: c.events, enabled: true, lastSentAt: null, lastError: null, signed: c.kind === 'webhook' })
    recordDemoAudit({ username: 'demo', client: 'admin', fun: 'notification.create', target: c.name.trim(), args: JSON.stringify({ kind: c.kind, events: c.events }), outcome: 'ok' })
    return delay(c.kind === 'webhook' ? { id: cid, secret: demoSecret() } : { id: cid })
  },
  rotateSecret: (cid) => {
    const c = channels.find((x) => x.id === cid)
    if (!c) return fail('Not found')
    if (c.kind !== 'webhook') return fail('Only JSON webhooks are signed')
    c.signed = true
    recordDemoAudit({ username: 'demo', client: 'admin', fun: 'notification.rotate_secret', target: c.name, outcome: 'ok' })
    return delay({ secret: demoSecret() })
  },
  updateChannel: (cid, changes) => {
    const c = channels.find((x) => x.id === cid)
    if (!c) return fail('Not found')
    Object.assign(c, changes)
    return delay(undefined)
  },
  deleteChannel: (cid) => {
    const i = channels.findIndex((x) => x.id === cid)
    if (i >= 0) channels.splice(i, 1)
    return delay(undefined)
  },
  weeklyReport: () => {
    const stats = demoReportStats()
    return delay({ report: reportMessage(stats), stats: { ...stats, from: stats.from.toISOString(), to: stats.to.toISOString() } })
  },
  sendWeeklyReport: () => {
    const at = new Date().toISOString()
    for (const c of channels) if (c.enabled && c.events.includes('report')) c.lastSentAt = at
    return delay({ report: demoReport() })
  },
  // nothing leaves the browser in the demo
  testChannel: (cid) => {
    const c = channels.find((x) => x.id === cid)
    if (c) c.lastSentAt = new Date().toISOString()
    return delay(undefined)
  },
}

/** The demo's weekly report: its minions and jobs, and made-up totals for the rest. */
function demoReport() {
  return reportMessage(demoReportStats())
}

function demoReportStats(): ReportStats {
  const to = new Date()
  const from = new Date(+to - 7 * 86400_000)
  const { up, down } = demoMinionStatus()
  const jobs = demoJobHistory(+from)
  // the same numbers as the demo's vulnerability trend
  const trend = demoTrendDays(8)
  const [weekAgo, today] = [trend[0], trend[trend.length - 1]]
  return {
    from,
    to,
    minions: { accepted: up.length + down.length, notAnswering: down.length, quiet: down.includes('cache-01') ? 1 : 0 },
    jobs: { run: jobs.length, failed: jobs.filter((j) => j.failed > 0).length },
    changes: { done: 1, stopped: 0, waiting: 1 },
    vulns: { critical: today.critical, high: today.high, fixable: today.fixable, criticalBefore: weekAgo.critical, highBefore: weekAgo.high },
    commands: { count: 37, people: 3 },
  }
}
