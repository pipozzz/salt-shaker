import { describe, expect, it } from 'vitest'
import type { Change, HistoryJob, RunbookRun, VulnMinion, VulnSummary } from '../api/server'
import { overview, type OverviewInput } from './overview'

const NOW = Date.UTC(2026, 10, 11, 12)
const ago = (hours: number) => new Date(NOW - hours * 3600_000).toISOString()
const counts = (c: Partial<VulnMinion['counts']> = {}) => ({ critical: 0, high: 0, medium: 0, low: 0, unknown: 0, fixable: 0, inactive: 0, ...c })
const vuln = (id: string, severity: VulnSummary['severity'], fixable: number, packages = ['openssl'], due: Partial<Pick<VulnSummary, 'dueAt' | 'overdue'>> = {}): VulnSummary => ({ id, cves: [], severity, score: null, summary: '', packages, kernel: null, minions: fixable || 1, fixable, ubuntu: null, ubuntuAsOf: null, dueAt: null, overdue: 0, ...due })
const job = (fun: string, hoursAgo: number, failed = 1): HistoryJob => ({ jid: `j${hoursAgo}`, fun, args: null, target: 'web-*', targetType: 'glob', saltUser: null, shakerUser: 'ann', minions: null, dryRun: false, startedAt: ago(hoursAgo), returned: 2, failed })

const base: OverviewInput = {
  now: NOW,
  keys: { minions: ['db-01', 'web-01', 'web-02'], minions_pre: [], minions_rejected: [], minions_denied: [] },
  status: { up: ['db-01', 'web-01', 'web-02'], down: [] },
  compliance: null,
  updates: null,
  vulns: null,
  failedJobs: null,
}

describe('overview', () => {
  it('is all clear for a healthy fleet, and leaves out what it has no data for', () => {
    const o = overview(base)
    expect(o.minions).toEqual({ accepted: 3, up: 3, down: 0, pending: 0 })
    expect([o.compliance, o.patches, o.vulns, o.jobs]).toEqual([null, null, null, null])
    expect(o.attention).toEqual([])
  })

  it("doesn't know who answers until manage.status is back", () => {
    expect(overview({ ...base, status: null }).minions).toEqual({ accepted: 3, up: null, down: null, pending: 0 })
  })

  it('puts what is down or failing first, then drift, then the rest', () => {
    const o = overview({
      ...base,
      keys: { ...base.keys!, minions_pre: ['new-02', 'new-01'] },
      status: { up: ['web-01', 'web-02'], down: ['db-01', 'gone-01'] },
      compliance: {
        'web-01': { status: 'drift', jid: '1', checkedAt: ago(2) },
        'web-02': { status: 'error', jid: '1', checkedAt: ago(2) },
        'db-01': { status: 'ok', jid: '1', checkedAt: ago(2) },
        // no longer accepted: left out
        'old-01': { status: 'drift', jid: '0', checkedAt: ago(200) },
      },
      failedJobs: [job('cmd.run', 1, 2), job('state.apply', 30)],
    })
    expect(o.attention.map((a) => [a.level, a.title, a.detail, a.to])).toEqual([
      ['critical', '1 minion not responding', 'db-01', '/minions?status=down'],
      ['critical', 'Highstate fails on 1 minion', 'web-02', '/compliance'],
      ['warning', '2 new minions waiting for approval', 'new-01, new-02', '/keys'],
      ['warning', '1 minion drifted from its states', 'web-01', '/compliance'],
      ['warning', '1 job failed in the last day', 'Latest: cmd.run on web-*, failed on 2 minions', '/jobs?result=failed'],
    ])
    expect(o.minions).toEqual({ accepted: 3, up: 2, down: 1, pending: 2 })
    expect(o.compliance).toEqual({ checked: 3, ok: 1, drift: 1, error: 1, checkedAt: ago(2) })
    expect(o.jobs).toEqual({ failed: 1 })
  })

  it('says so when compliance or the vulnerability scan is old', () => {
    const o = overview({
      ...base,
      compliance: { 'web-01': { status: 'ok', jid: '1', checkedAt: ago(8 * 24) } },
      vulns: { minions: [{ minion: 'web-01', jid: '2', scannedAt: ago(9 * 24), os: 'debian 12', ecosystem: 'Debian:12', kernel: null, kernelInstalled: null, kernelChecked: null, packages: 400, error: null, counts: counts(), cves: 0, findings: 0, overdue: 0, dueSoon: 0 }], vulns: [], accepted: [] },
    })
    expect(o.attention.map((a) => a.id)).toEqual(['compliance-stale', 'vulns-stale'])
    expect(overview({ ...base, compliance: {} }).attention.map((a) => a.title)).toEqual(['No compliance check yet'])
  })

  it('points at Patches for critical or high vulnerabilities with a fix, instead of listing every upgrade', () => {
    const o = overview({
      ...base,
      vulns: {
        minions: [
          { minion: 'web-01', jid: '2', scannedAt: ago(3), os: 'debian 12', ecosystem: 'Debian:12', kernel: null, kernelInstalled: null, kernelChecked: null, packages: 400, error: null, counts: counts({ critical: 1, low: 2, fixable: 1 }), cves: 3, findings: 3, overdue: 0, dueSoon: 0 },
          { minion: 'db-01', jid: '2', scannedAt: ago(3), os: 'debian 12', ecosystem: 'Debian:12', kernel: null, kernelInstalled: null, kernelChecked: null, packages: 400, error: null, counts: counts(), cves: 0, findings: 0, overdue: 0, dueSoon: 0 },
          { minion: 'web-02', jid: '2', scannedAt: ago(3), os: null, ecosystem: null, kernel: null, kernelInstalled: null, kernelChecked: null, packages: 0, error: 'not covered', counts: counts(), cves: 0, findings: 0, overdue: 0, dueSoon: 0 },
        ],
        vulns: [vuln('CVE-1', 'critical', 2), vuln('CVE-2', 'high', 1, ['nginx']), vuln('CVE-3', 'low', 0)],
        accepted: [
          { id: 'CVE-9', vuln: null, packages: [], minions: 0, note: 'not exposed', acceptedBy: 'ann', acceptedAt: ago(100), expiresAt: ago(-48) },
          { id: 'CVE-8', vuln: null, packages: [], minions: 0, note: 'later', acceptedBy: 'ann', acceptedAt: ago(100), expiresAt: ago(-24 * 30) },
        ],
      },
      updates: { 'web-01': { packages: 3, jid: '3', checkedAt: ago(5) }, 'db-01': { packages: 0, jid: '3', checkedAt: ago(5) } },
    })
    expect(o.vulns).toEqual({ critical: 1, high: 1, unfixed: 0, inactive: 0, affected: 1, scanned: 2, overdue: 0 })
    expect(o.patches).toEqual({ scanned: 2, needing: 1, packages: 3, checkedAt: ago(5) })
    expect(o.attention.map((a) => [a.id, a.level, a.detail])).toEqual([
      ['vulns', 'critical', 'CVE-1 in openssl on 2 minions, and 1 more'],
      ['acceptances', 'info', 'CVE-9'],
    ])
  })

  it('counts the critical and high vulnerabilities with a fix, and those without one apart', () => {
    const minion = { minion: 'web-01', jid: '2', scannedAt: ago(3), os: 'ubuntu 26.04', ecosystem: 'Ubuntu:26.04:LTS', kernel: null, kernelInstalled: null, kernelChecked: null, packages: 700, error: null, counts: counts({ critical: 2, high: 4, medium: 1, low: 1, fixable: 4 }), cves: 8, findings: 8, overdue: 0, dueSoon: 0 }
    const vulns = [
      vuln('CVE-1', 'critical', 0, ['linux']),
      vuln('CVE-2', 'critical', 1),
      // a fix on some of its minions counts as a fix
      { ...vuln('CVE-3', 'high', 1, ['nginx']), minions: 3 },
      vuln('CVE-4', 'high', 1, ['sudo']),
      vuln('CVE-5', 'high', 0, ['linux']),
      vuln('CVE-6', 'high', 0, ['linux']),
      // neither critical nor high
      vuln('CVE-7', 'medium', 1, ['curl']),
      vuln('CVE-8', 'low', 0, ['tar']),
    ]
    expect(overview({ ...base, vulns: { minions: [minion], vulns, accepted: [] } }).vulns).toMatchObject({ critical: 1, high: 2, unfixed: 3 })
    // nothing to fix: all of it waits for the distribution
    const waiting = overview({ ...base, vulns: { minions: [minion], vulns: [vulns[0], vulns[4]], accepted: [] } })
    expect(waiting.vulns).toMatchObject({ critical: 0, high: 0, unfixed: 2 })
    expect(waiting.attention).toEqual([])
  })

  it('counts the critical and high vulnerabilities that are only in kernels not running in neither, but still says so', () => {
    const minion = { minion: 'web-01', jid: '2', scannedAt: ago(3), os: 'ubuntu 26.04', ecosystem: 'Ubuntu:26.04:LTS', kernel: '7.0.0-56-generic', kernelInstalled: true, kernelChecked: true, packages: 700, error: null, counts: counts({ critical: 2, high: 1, low: 1, inactive: 2 }), cves: 4, findings: 4, overdue: 0, dueSoon: 0 }
    const vulns: VulnSummary[] = [
      { ...vuln('CVE-1', 'critical', 0, ['linux']), kernel: 'not-running' },
      { ...vuln('CVE-2', 'critical', 0, ['linux']), kernel: 'running' },
      { ...vuln('CVE-3', 'high', 1, ['linux']), kernel: 'not-a-kernel' },
      { ...vuln('CVE-4', 'low', 0, ['linux']), kernel: 'not-running' },
    ]
    expect(overview({ ...base, vulns: { minions: [minion], vulns, accepted: [] } }).vulns).toMatchObject({ critical: 0, high: 1, unfixed: 1, inactive: 1 })
    expect(overview({ ...base, vulns: { minions: [minion], vulns: [vulns[0]], accepted: [] } })).toMatchObject({ vulns: { critical: 0, high: 0, unfixed: 0, inactive: 1 }, attention: [] })
  })

  it('says which vulnerabilities are past their fix deadline, and which are due soon', () => {
    const minion = { minion: 'web-01', jid: '2', scannedAt: ago(3), os: 'debian 12', ecosystem: 'Debian:12', kernel: null, kernelInstalled: null, kernelChecked: null, packages: 400, error: null, counts: counts({ high: 2, medium: 1, fixable: 3 }), cves: 3, findings: 3, overdue: 1, dueSoon: 1 }
    const vulns = [vuln('CVE-1', 'high', 2, ['sudo'], { dueAt: ago(48), overdue: 2 }), vuln('CVE-2', 'high', 1, ['nginx'], { dueAt: ago(-24) }), vuln('CVE-3', 'medium', 1, ['curl'], { dueAt: ago(-24 * 10) })]
    const o = overview({ ...base, vulns: { minions: [minion], vulns, accepted: [] } })
    expect(o.vulns?.overdue).toBe(1)
    expect(o.attention.map((a) => [a.id, a.level, a.title, a.detail, a.to])).toEqual([
      ['vulns', 'warning', '2 critical or high vulnerabilities with a fix', 'CVE-1 in sudo on 2 minions, and 1 more', '/patches'],
      ['vulns-overdue', 'warning', '1 vulnerability past its fix deadline', `CVE-1 in sudo on 2 minions, was due ${ago(48).slice(0, 10)}`, '/vulnerabilities?due=overdue'],
      ['vulns-due', 'info', '1 vulnerability due for a fix within 3 days', 'CVE-2', '/vulnerabilities?due=soon'],
    ])
    // a critical one past due is critical
    const critical = overview({ ...base, vulns: { minions: [minion], vulns: [vuln('CVE-4', 'critical', 1, ['openssl'], { dueAt: ago(1), overdue: 1 })], accepted: [] } })
    expect(critical.attention.find((a) => a.id === 'vulns-overdue')?.level).toBe('critical')
  })

  it('lists pending upgrades when nothing urgent does', () => {
    const o = overview({ ...base, updates: { 'web-01': { packages: 3, jid: '3', checkedAt: ago(5) }, 'web-02': { packages: 1, jid: '3', checkedAt: ago(5) } } })
    expect(o.attention).toMatchObject([{ id: 'patches', level: 'info', title: '2 minions with pending upgrades', detail: 'web-01, web-02', to: '/patches' }])
  })

  it('asks admins to decide waiting changes, and says when a rollout stopped', () => {
    const change = (id: number, status: Change['status'], extra: Partial<Change> = {}): Change => ({ id, reason: 'r', target: 'web-*', targetType: 'glob', fun: 'state.apply', args: { arg: [], kwarg: {} }, batchSize: '1', maxFailures: 0, status, requestedBy: 'olga', requestedById: 'u', requestedAt: ago(3), decidedBy: null, decidedAt: null, decisionNote: null, minions: null, batches: [], startedAt: null, finishedAt: null, error: null, ...extra })
    const changes = [change(3, 'pending'), change(2, 'stopped', { finishedAt: ago(2), error: '1 minion failed (web-02); at most 0 allowed' }), change(1, 'stopped', { finishedAt: ago(1), error: 'Stopped by olga' })]
    expect(overview({ ...base, changes, approver: true }).attention.map((a) => [a.level, a.title, a.to])).toEqual([
      ['critical', 'Change #2 stopped: state.apply on web-*', '/changes/2'],
      ['warning', '1 change waiting for approval', '/changes'],
    ])
    expect(overview({ ...base, changes, approver: false }).attention.map((a) => a.id)).toEqual(['change-2'])
  })

  it('asks admins to approve runbook runs, tells whoever may go on with a paused one, and says when one failed', () => {
    const step = (status: RunbookRun['steps'][number]['status'], name = 'Restart') => ({ name, fun: 'service.restart', target: 'web-01', targetType: 'glob', arg: [], kwarg: {}, continueOnFailure: false, status, jid: null, minions: [], failed: [], missing: [] }) as unknown as RunbookRun['steps'][number]
    const run = (id: number, status: RunbookRun['status'], extra: Partial<RunbookRun> = {}): RunbookRun => ({ id, runbookId: 1, name: 'Restart a service', params: {}, steps: [step('done', 'Check'), step('waiting')], cursor: 0, status, startedBy: 'olga', startedById: 'u', decidedBy: null, startedAt: ago(3), finishedAt: null, error: null, ...extra })
    const runs = [
      run(5, 'pending'),
      run(4, 'pending', { startedBy: 'ada' }),
      run(3, 'running', { cursor: 1, steps: [step('done', 'Check'), step('paused')] }),
      run(2, 'failed', { finishedAt: ago(2), error: 'Restart failed on web-01' }),
      run(1, 'stopped', { finishedAt: ago(1), error: 'Stopped by olga' }),
    ]
    // ada is an admin: she decides olga's run, not her own, and may let olga's go on
    expect(overview({ ...base, runs, approver: true, me: 'ada' }).attention.map((a) => [a.level, a.title, a.detail, a.to])).toEqual([
      ['critical', 'Runbook run #2 Restart a service failed', 'Restart failed on web-01', '/runbooks/runs/2'],
      ['warning', '1 runbook run waiting for approval', '#5 Restart a service by olga', '/runbooks'],
      ['warning', 'Runbook run #3 Restart a service waits to go on', 'Step 2, Restart, started by olga', '/runbooks/runs/3'],
    ])
    // olga, an operator, sees her own paused run and the failure, not the approvals
    expect(overview({ ...base, runs, approver: false, me: 'olga' }).attention.map((a) => a.id)).toEqual(['run-2', 'run-3'])
    expect(overview({ ...base, runs, approver: false, me: 'bob' }).attention.map((a) => a.id)).toEqual(['run-2'])
  })

  it('says when the integrity check found signs of a break-in, and when Falco raised critical alerts', () => {
    const quiet = overview({ ...base, integrity: { findings: [], falco: { urgent: 0, day: 3, minions: 1 } } })
    expect(quiet.attention.map((a) => a.id)).toEqual([])
    const o = overview({ ...base, integrity: { findings: [{ minion: 'web-02', high: false }, { minion: 'db-01', high: true }, { minion: 'db-01', high: true }], falco: { urgent: 2, day: 5, minions: 2 } } })
    expect(o.attention.map((a) => [a.id, a.level, a.title, a.detail, a.to])).toEqual([
      ['integrity', 'critical', '3 signs of a break-in on 2 minions', 'db-01, web-02', '/integrity'],
      ['falco', 'critical', '2 critical Falco alerts in the last day', '5 alerts in all, on 2 minions', '/integrity?tab=falco'],
    ])
    expect(overview({ ...base, integrity: { findings: [{ minion: 'web-02', high: false }], falco: { urgent: 0, day: 0, minions: 0 } } }).attention[0].level).toBe('warning')
  })
})
