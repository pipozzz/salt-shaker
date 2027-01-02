import type { Change, HistoryJob, RunbookRun, MinionCompliance, MinionUpdates, VulnAccepted, VulnMinion, VulnSummary } from '../api/server'
import type { KeyList } from '../api/types'
import { vulnFix } from './kernel'

/*
 * The fleet overview: a few numbers per area and a list of what needs someone's attention,
 * worst first, each pointing at the page where it gets fixed. Everything here is computed from
 * data the other pages already load; nothing is missing just because one source failed.
 */

export interface OverviewInput {
  now: number
  keys: KeyList | null
  /** null while manage.status is still asking the minions */
  status: { up: string[]; down: string[] } | null
  compliance: Record<string, MinionCompliance> | null
  updates: Record<string, MinionUpdates> | null
  vulns: { minions: VulnMinion[]; vulns: VulnSummary[]; accepted: VulnAccepted[] } | null
  /** failed jobs of the last day, newest first; null where there is no job history */
  failedJobs: HistoryJob[] | null
  /** changes, newest first, and whether this user decides approvals (admins) */
  changes?: Change[] | null
  approver?: boolean
  /** runbook runs: every one that waits for someone, and the newest */
  runs?: RunbookRun[] | null
  /** who's looking, to tell them which paused runs are theirs to go on with */
  me?: string | null
  /** the integrity check's new findings (by minion and severity) and Falco's alerts of the last day */
  integrity?: { findings: Array<{ minion: string; high: boolean }>; falco: { urgent: number; day: number; minions: number } } | null
}

export type AttentionLevel = 'critical' | 'warning' | 'info'

export interface AttentionItem {
  id: string
  level: AttentionLevel
  title: string
  detail?: string
  /** where it gets looked at or fixed */
  to: string
  action: string
}

export interface Overview {
  minions: { accepted: number; up: number | null; down: number | null; pending: number }
  compliance: { checked: number; ok: number; drift: number; error: number; checkedAt: string | null } | null
  patches: { scanned: number; needing: number; packages: number; checkedAt: string | null } | null
  /**
   * critical and high: those with a fix; unfixed: the critical and high ones without one; inactive:
   * the critical and high ones only in kernels that aren't running
   */
  vulns: { critical: number; high: number; unfixed: number; inactive: number; affected: number; scanned: number; overdue: number } | null
  jobs: { failed: number } | null
  attention: AttentionItem[]
}

const DAY = 86400_000
const LEVEL: Record<AttentionLevel, number> = { critical: 0, warning: 1, info: 2 }
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
/** "a, b, c and 4 more" */
const names = (ids: string[], max = 4) => (ids.length <= max ? ids.join(', ') : `${ids.slice(0, max).join(', ')} and ${ids.length - max} more`)
const latest = (dates: string[]) => dates.reduce<string | null>((a, d) => (!a || d > a ? d : a), null)

export function overview(i: OverviewInput): Overview {
  const accepted = new Set(i.keys?.minions ?? [])
  const attention: AttentionItem[] = []
  const add = (item: AttentionItem) => attention.push(item)

  // minions
  const down = i.status ? i.status.down.filter((m) => !accepted.size || accepted.has(m)).sort() : null
  const pending = i.keys?.minions_pre ?? []
  if (down?.length) add({ id: 'down', level: 'critical', title: `${plural(down.length, 'minion')} not responding`, detail: names(down), to: '/minions?status=down', action: 'See them' })
  if (pending.length) add({ id: 'keys', level: 'warning', title: `${plural(pending.length, 'new minion')} waiting for approval`, detail: names([...pending].sort()), to: '/keys', action: 'Review keys' })

  // compliance: each minion's latest check
  let compliance: Overview['compliance'] = null
  if (i.compliance) {
    const rows = Object.entries(i.compliance).filter(([m]) => !accepted.size || accepted.has(m))
    const failed = rows.filter(([, c]) => c.status === 'error').map(([m]) => m).sort()
    const drifted = rows.filter(([, c]) => c.status === 'drift').map(([m]) => m).sort()
    const checkedAt = latest(rows.map(([, c]) => c.checkedAt))
    compliance = { checked: rows.length, ok: rows.length - failed.length - drifted.length, drift: drifted.length, error: failed.length, checkedAt }
    if (failed.length) add({ id: 'compliance-error', level: 'critical', title: `Highstate fails on ${plural(failed.length, 'minion')}`, detail: names(failed), to: '/compliance', action: 'Check compliance' })
    if (drifted.length) add({ id: 'compliance-drift', level: 'warning', title: `${plural(drifted.length, 'minion')} drifted from ${drifted.length === 1 ? 'its' : 'their'} states`, detail: names(drifted), to: '/compliance', action: 'Remediate' })
    if (!rows.length || (checkedAt && i.now - Date.parse(checkedAt) > 7 * DAY))
      add({ id: 'compliance-stale', level: 'info', title: rows.length ? 'No compliance check in a week' : 'No compliance check yet', detail: 'A nightly schedule keeps drift from piling up.', to: '/compliance', action: 'Check now' })
  }

  // vulnerabilities, accepted ones already left out by the report
  let vulns: Overview['vulns'] = null
  if (i.vulns && i.vulns.minions.length) {
    const scanned = i.vulns.minions.filter((m) => !m.error)
    const bad = i.vulns.vulns.filter((v) => v.severity === 'critical' || v.severity === 'high')
    const fixableBad = bad.filter((v) => vulnFix(v) === '1')
    vulns = {
      critical: fixableBad.filter((v) => v.severity === 'critical').length,
      high: fixableBad.filter((v) => v.severity === 'high').length,
      unfixed: bad.filter((v) => vulnFix(v) === '0').length,
      inactive: bad.filter((v) => vulnFix(v) === 'inactive').length,
      affected: scanned.filter((m) => m.counts.critical + m.counts.high + m.counts.medium + m.counts.low + m.counts.unknown > 0).length,
      scanned: scanned.length,
      overdue: i.vulns.vulns.filter((v) => v.overdue > 0).length,
    }
    if (fixableBad.length) {
      const worst = fixableBad[0]
      add({
        id: 'vulns',
        level: vulns.critical ? 'critical' : 'warning',
        title: `${plural(fixableBad.length, 'critical or high vulnerability', 'critical or high vulnerabilities')} with a fix`,
        detail: `${worst.id} in ${worst.packages.join(', ')} on ${plural(worst.fixable, 'minion')}${fixableBad.length > 1 ? `, and ${fixableBad.length - 1} more` : ''}`,
        to: '/patches',
        action: 'Upgrade',
      })
    }
    // fix deadlines: the ones past due, worst first, then those due within 3 days
    const overdue = i.vulns.vulns.filter((v) => v.overdue > 0)
    if (overdue.length) {
      const worst = overdue[0]
      add({
        id: 'vulns-overdue',
        level: overdue.some((v) => v.severity === 'critical') ? 'critical' : 'warning',
        title: `${plural(overdue.length, 'vulnerability', 'vulnerabilities')} past ${overdue.length === 1 ? 'its' : 'their'} fix deadline`,
        detail: `${worst.id} in ${worst.packages.join(', ')} on ${plural(worst.overdue, 'minion')}${worst.dueAt ? `, was due ${worst.dueAt.slice(0, 10)}` : ''}${overdue.length > 1 ? `, and ${overdue.length - 1} more` : ''}`,
        to: '/vulnerabilities?due=overdue',
        action: 'See them',
      })
    }
    const dueSoon = i.vulns.vulns.filter((v) => !v.overdue && v.dueAt && Date.parse(v.dueAt) - i.now <= 3 * DAY)
    if (dueSoon.length)
      add({ id: 'vulns-due', level: 'info', title: `${plural(dueSoon.length, 'vulnerability', 'vulnerabilities')} due for a fix within 3 days`, detail: names(dueSoon.map((v) => v.id), 3), to: '/vulnerabilities?due=soon', action: 'See them' })
    const lastScan = latest(i.vulns.minions.map((m) => m.scannedAt))
    if (lastScan && i.now - Date.parse(lastScan) > 7 * DAY) add({ id: 'vulns-stale', level: 'info', title: 'No vulnerability scan in a week', detail: 'New advisories only show up after a scan.', to: '/vulnerabilities', action: 'Scan' })
    const ending = i.vulns.accepted.filter((a) => a.expiresAt && Date.parse(a.expiresAt) - i.now < 7 * DAY && Date.parse(a.expiresAt) > i.now)
    if (ending.length) add({ id: 'acceptances', level: 'info', title: `${plural(ending.length, 'accepted risk')} ending within a week`, detail: names(ending.map((a) => a.id), 3), to: '/vulnerabilities?view=accepted', action: 'Review' })
  }

  // signs of a break-in
  if (i.integrity) {
    const { findings, falco } = i.integrity
    if (findings.length) {
      const where = [...new Set(findings.map((f) => f.minion))].sort()
      add({
        id: 'integrity',
        level: findings.some((f) => f.high) ? 'critical' : 'warning',
        title: `${plural(findings.length, 'sign')} of a break-in on ${plural(where.length, 'minion')}`,
        detail: names(where),
        to: '/integrity',
        action: 'Look into it',
      })
    }
    if (falco.urgent) add({ id: 'falco', level: 'critical', title: `${plural(falco.urgent, 'critical Falco alert')} in the last day`, detail: `${plural(falco.day, 'alert')} in all, on ${plural(falco.minions, 'minion')}`, to: '/integrity?tab=falco', action: 'See them' })
  }

  // patches: each minion's latest scan
  let patches: Overview['patches'] = null
  if (i.updates) {
    const rows = Object.entries(i.updates).filter(([m]) => !accepted.size || accepted.has(m))
    const needing = rows.filter(([, u]) => u.packages > 0)
    patches = { scanned: rows.length, needing: needing.length, packages: needing.reduce((n, [, u]) => n + u.packages, 0), checkedAt: latest(rows.map(([, u]) => u.checkedAt)) }
    // the vulnerability item already says what's urgent; this is the rest
    if (needing.length && !attention.some((a) => a.id === 'vulns'))
      add({ id: 'patches', level: 'info', title: `${plural(needing.length, 'minion')} with pending upgrades`, detail: names(needing.map(([m]) => m).sort()), to: '/patches', action: 'Patch' })
  }

  // jobs
  let jobs: Overview['jobs'] = null
  if (i.failedJobs) {
    const recent = i.failedJobs.filter((j) => i.now - Date.parse(j.startedAt) < DAY)
    jobs = { failed: recent.length }
    if (recent.length) {
      const last = recent[0]
      add({
        id: 'jobs',
        level: 'warning',
        title: `${plural(recent.length, 'job')} failed in the last day`,
        detail: `Latest: ${last.fun} on ${last.target ?? '?'}, failed on ${plural(last.failed, 'minion')}`,
        to: '/jobs?result=failed',
        action: 'See jobs',
      })
    }
  }

  // changes: what waits for an approver, and rollouts that stopped in the last day
  if (i.changes) {
    const waiting = i.changes.filter((c) => c.status === 'pending')
    if (waiting.length && i.approver)
      add({ id: 'approvals', level: 'warning', title: `${plural(waiting.length, 'change')} waiting for approval`, detail: waiting.map((c) => `#${c.id} ${c.fun} by ${c.requestedBy}`).join(', '), to: '/changes', action: 'Review' })
    for (const c of i.changes.filter((c) => (c.status === 'stopped' || c.status === 'failed') && c.finishedAt && i.now - Date.parse(c.finishedAt) < DAY && !(c.error ?? '').startsWith('Stopped by')))
      add({ id: `change-${c.id}`, level: 'critical', title: `Change #${c.id} ${c.status}: ${c.fun} on ${c.target}`, detail: c.error ?? undefined, to: `/changes/${c.id}`, action: 'See it' })
  }

  // runbook runs: what waits for an approver or for whoever started it, and runs that failed in the last day
  if (i.runs) {
    const waiting = i.runs.filter((r) => r.status === 'pending' && r.startedBy !== i.me)
    if (waiting.length && i.approver)
      add({ id: 'run-approvals', level: 'warning', title: `${plural(waiting.length, 'runbook run')} waiting for approval`, detail: waiting.map((r) => `#${r.id} ${r.name} by ${r.startedBy}`).join(', '), to: '/runbooks', action: 'Review' })
    for (const r of i.runs) {
      const step = r.status === 'running' && r.steps[r.cursor]?.status === 'paused' ? r.steps[r.cursor] : null
      if (step && (i.approver || r.startedBy === i.me))
        add({ id: `run-${r.id}`, level: 'warning', title: `Runbook run #${r.id} ${r.name} waits to go on`, detail: `Step ${r.cursor + 1}, ${step.name}, started by ${r.startedBy}`, to: `/runbooks/runs/${r.id}`, action: 'See it' })
      else if ((r.status === 'stopped' || r.status === 'failed') && r.finishedAt && i.now - Date.parse(r.finishedAt) < DAY && !(r.error ?? '').startsWith('Stopped by'))
        add({ id: `run-${r.id}`, level: 'critical', title: `Runbook run #${r.id} ${r.name} ${r.status}`, detail: r.error ?? undefined, to: `/runbooks/runs/${r.id}`, action: 'See it' })
    }
  }

  attention.sort((a, b) => LEVEL[a.level] - LEVEL[b.level])
  return {
    minions: { accepted: accepted.size, up: down ? accepted.size - down.length : null, down: down?.length ?? null, pending: pending.length },
    compliance,
    patches,
    vulns,
    jobs,
    attention,
  }
}
