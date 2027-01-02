import { Hono } from 'hono'
import { findingsCsv, type FindingRow } from '../../src/lib/export'
import { actionable, findingFix, FIXES, kernelOfAll, type KernelUse } from '../../src/lib/kernel'
import { ubuntuOfAll, type UbuntuStatus } from '../../src/lib/ubuntu'
import type { AuditRow, Env, SessionUser } from '../types'
import { sees, type Visible } from '../visible'
import { DEADLINE_WARNING_MS, findingTotals, SEVERITIES, severityCounts, type Acceptance, type Finding, type MinionVulns, type VulnInfo, type VulnReport, type VulnService } from '../vulns'

const RANK = Object.fromEntries(SEVERITIES.map((s, i) => [s, i])) as Record<string, number>

const vulnFields = ({ id, cves, severity, score, summary }: VulnInfo) => ({ id, cves, severity, score, summary })
/** The minion's counts, its CVEs and findings, and how many of its vulnerabilities are past their fix deadline, or due within 3 days. */
function minionFields({ findings, ...m }: MinionVulns, due: Map<string, Date>, now: number) {
  const ids = (want: string) => new Set(findings.filter((f) => dueMatches(want, due.get(`${f.vuln.id}|${m.minion}`), now)).map((f) => f.vuln.id)).size
  return { ...m, counts: severityCounts(findings), ...findingTotals([{ findings }]), overdue: ids('overdue'), dueSoon: ids('soon') }
}
const acceptanceFields = (a: Acceptance) => ({ note: a.note, acceptedBy: a.acceptedBy, acceptedAt: a.acceptedAt, expiresAt: a.expiresAt })
const findingFields = (f: Finding, dueAt: Date | null = null) => ({ ...vulnFields(f.vuln), package: f.package, version: f.version, binaries: f.binaries, fixed: f.fixed, kernel: f.kernel, ubuntu: f.ubuntu, ubuntuAsOf: f.ubuntuAsOf, dueAt })
/** The fix deadline of a vulnerability on a minion as one of its findings has it: none in a kernel that isn't running. */
const dueOf = (due: Map<string, Date>, f: Finding, minion: string) => (f.kernel === 'not-running' ? undefined : due.get(`${f.vuln.id}|${minion}`))
/** soon: due within this long; the page and the notifications agree */
const SOON_MS = DEADLINE_WARNING_MS
/** Whether a due date matches ?due=overdue|soon|any (any: has a deadline). */
const dueMatches = (want: string, due: Date | undefined, now: number) =>
  !want || (!!due && (want === 'any' || (want === 'overdue' ? +due <= now : want === 'soon' ? +due > now && +due - now <= SOON_MS : false)))

/** The vulnerability report, for everyone signed in. Scans themselves are ordinary jobs. */
export function vulnRoutes({ vulns, audit = async () => {}, visibleTo = async () => null }: { vulns: VulnService; audit?: (row: AuditRow) => Promise<unknown>; visibleTo?: (user: SessionUser) => Promise<Visible> }) {
  const r = new Hono<Env>()

  /** The report as the user may see it: a scoped user's minions only. */
  const report = async (c: { get: (k: 'user') => Env['Variables']['user'] }, waitMs: number) => {
    const got = await vulns.get(waitMs, { stale: true })
    const v = await visibleTo(c.get('user')!)
    if (!v) return got
    const mine = (x: VulnReport | null) => (x ? { ...x, minions: x.minions.filter((m) => v.has(m.minion)) } : x)
    return { ...got, report: mine(got.report), all: mine(got.all) }
  }

  // only these paths: a '*' here would apply to every /api route mounted after this one
  for (const path of ['/vulns', '/vulns/*']) {
    r.use(path, async (c, next) => {
      const user = c.get('user')
      if (!user) return c.json({ error: 'Not signed in' }, 401)
      if (user.role === 'none') return c.json({ error: 'No role' }, 403)
      await next()
    })
  }

  const status = (report: Awaited<ReturnType<VulnService['get']>>) => ({
    updating: report.updating,
    progress: report.updating ? vulns.progress : null,
    builtAt: report.report?.builtAt ?? null,
    error: report.report?.error ?? null,
    unchecked: report.report?.unchecked ?? 0,
    /** the lookup of Ubuntu's own statuses, which the report doesn't wait for; null when it's turned off */
    ubuntu: report.report?.ubuntu ? { ...report.report.ubuntu, progress: report.report.ubuntu.lookingUp ? vulns.ubuntuProgress : null } : null,
    /** days to fix in, by severity; empty when fix deadlines are off */
    deadlines: vulns.fixDeadlines,
  })

  /** Per-minion counts and every vulnerability found, worst and most widespread first. */
  r.get('/vulns', async (c) => {
    // a report that's there is sent right away, also while the next one is built; ?wait= is how long
    // to wait for the first one. ?only=minions leaves out the vulnerability list
    const wait = c.req.query('wait')
    const got = await report(c, wait === undefined ? 20_000 : Math.min(Number(wait) || 0, 60_000))
    const minions = got.report?.minions ?? []
    const due = await vulns.dueDates(got.report)
    const now = vulns.clock()
    const minionRows = () => minions.map((m) => minionFields(m, due, now)).sort((a, b) => a.minion.localeCompare(b.minion))
    if (c.req.query('only') === 'minions') return c.json({ ...status(got), minions: minionRows(), vulns: [] })
    const byId = new Map<string, { vuln: VulnInfo; packages: Set<string>; kernels: Set<KernelUse | null>; minions: Set<string>; fixable: Set<string>; findings: Finding[]; overdue: Set<string>; dueAt: Date | null }>()
    for (const m of minions) {
      for (const f of m.findings) {
        const e = byId.get(f.vuln.id) ?? { vuln: f.vuln, packages: new Set(), kernels: new Set(), minions: new Set(), fixable: new Set(), findings: [], overdue: new Set(), dueAt: null }
        e.packages.add(f.package)
        e.kernels.add(f.kernel)
        e.minions.add(m.minion)
        e.findings.push(f)
        if (actionable(f)) e.fixable.add(m.minion)
        const d = due.get(`${f.vuln.id}|${m.minion}`)
        if (d && (!e.dueAt || d < e.dueAt)) e.dueAt = d
        if (d && +d <= now) e.overdue.add(m.minion)
        byId.set(f.vuln.id, e)
      }
    }
    // kernel and ubuntu: what can be said of all its findings; dueAt: the earliest fix deadline among its minions;
    // overdue: on how many it has passed
    const list = [...byId.values()]
      .map((e) => ({ ...vulnFields(e.vuln), packages: [...e.packages].sort(), kernel: kernelOfAll(e.kernels), minions: e.minions.size, fixable: e.fixable.size, ...ubuntuOfAll(e.findings), dueAt: e.dueAt, overdue: e.overdue.size }))
      .sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.minions - a.minions || (b.score ?? 0) - (a.score ?? 0) || a.id.localeCompare(b.id))
    // the accepted ones, with where they're still found
    const found = new Map<string, { vuln: VulnInfo; minions: Set<string>; packages: Set<string> }>()
    for (const m of got.all?.minions ?? []) {
      for (const f of m.findings) {
        if (!got.accepted.has(f.vuln.id)) continue
        const e = found.get(f.vuln.id) ?? { vuln: f.vuln, minions: new Set(), packages: new Set() }
        e.minions.add(m.minion)
        e.packages.add(f.package)
        found.set(f.vuln.id, e)
      }
    }
    const accepted = [...got.accepted.values()]
      .map((a) => {
        const e = found.get(a.vulnId)
        return { id: a.vulnId, vuln: e ? vulnFields(e.vuln) : null, packages: e ? [...e.packages].sort() : [], minions: e?.minions.size ?? 0, ...acceptanceFields(a) }
      })
      .sort((a, b) => +b.acceptedAt - +a.acceptedAt)
    return c.json({ ...status(got), totals: findingTotals(minions), minions: minionRows(), vulns: list, accepted })
  })

  const writer = (c: { get: (k: 'user') => Env['Variables']['user'] }) => {
    const u = c.get('user')!
    return u.role === 'admin' || u.role === 'operator' ? (u.username ?? u.name) : null
  }
  // accepting a risk is a security decision: who did it, and who tried, goes in the audit log
  const record = (c: { get: (k: 'user') => Env['Variables']['user'] }, fun: string, target: string, outcome: string, extra: Partial<AuditRow> = {}) => {
    const u = c.get('user')!
    return audit({ userId: u.id, username: u.username ?? u.name, role: u.role, client: 'console', fun, target, outcome, ...extra })
  }

  /** Accept the risk of a vulnerability: { id, note, days? }. Operators and admins. */
  r.post('/vulns/accepted', async (c) => {
    const by = writer(c)
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>
    const id = typeof body.id === 'string' ? body.id.trim() : ''
    if (!by) {
      const error = 'Only operators and admins can accept vulnerabilities'
      await record(c, 'vulns.accept', id.slice(0, 200), 'denied', { error })
      return c.json({ error }, 403)
    }
    const note = typeof body.note === 'string' ? body.note.trim() : ''
    const days = body.days == null ? null : Number(body.days)
    if (!id || id.length > 200) return c.json({ error: 'A vulnerability id is required' }, 400)
    if (!note || note.length > 1000) return c.json({ error: 'Say why the risk is accepted (max 1000 characters)' }, 400)
    if (days !== null && !(Number.isInteger(days) && days >= 1 && days <= 3650)) return c.json({ error: 'days must be a whole number from 1 to 3650' }, 400)
    const now = new Date()
    const a: Acceptance = { vulnId: id, note, acceptedBy: by, acceptedAt: now, expiresAt: days ? new Date(+now + days * 86400_000) : null }
    await vulns.accept(a)
    await record(c, 'vulns.accept', id, 'ok', { args: JSON.stringify({ note, days }) })
    return c.json({ accepted: { id, ...acceptanceFields(a) } }, 201)
  })

  r.delete('/vulns/accepted/:id', async (c) => {
    const id = c.req.param('id')
    if (!writer(c)) {
      const error = 'Only operators and admins can withdraw an acceptance'
      await record(c, 'vulns.unaccept', id, 'denied', { error })
      return c.json({ error }, 403)
    }
    if (!(await vulns.unaccept(id))) return c.json({ error: 'Not accepted' }, 404)
    await record(c, 'vulns.unaccept', id, 'ok')
    return c.json({ ok: true })
  })

  /**
   * Every finding as CSV, with the page's filters: ?severity=critical,high&fix=1&due=overdue&q=openssl.
   * fix=1 keeps the findings with a fixed version to install, fix=0 those without one on that minion,
   * and fix=inactive those in a kernel that isn't running, which are in neither.
   */
  r.get('/vulns/export', async (c) => {
    const got = await report(c, 3000)
    const due = await vulns.dueDates(got.report)
    const now = vulns.clock()
    const severities = (c.req.query('severity') ?? '').split(',').filter(Boolean)
    const fix = FIXES.find((f) => f === c.req.query('fix'))
    const dueWant = c.req.query('due') ?? ''
    const q = (c.req.query('q') ?? '').toLowerCase()
    const rows: FindingRow[] = []
    for (const m of got.report?.minions ?? []) {
      for (const f of m.findings) {
        if (severities.length && !severities.includes(f.vuln.severity)) continue
        if (fix && findingFix(f) !== fix) continue
        const d = dueOf(due, f, m.minion)
        if (!dueMatches(dueWant, d, now)) continue
        if (q && ![m.minion, f.package, f.vuln.id, f.vuln.summary, ...f.vuln.cves].some((x) => x.toLowerCase().includes(q))) continue
        rows.push({ minion: m.minion, os: m.os, scannedAt: m.scannedAt, ...findingFields(f, d ?? null) })
      }
    }
    rows.sort((a, b) => a.minion.localeCompare(b.minion) || RANK[a.severity] - RANK[b.severity] || a.package.localeCompare(b.package) || a.id.localeCompare(b.id))
    const name = `vulnerabilities-${new Date().toISOString().slice(0, 10)}.csv`
    return c.body(findingsCsv(rows), 200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${name}"`, 'Cache-Control': 'no-store' })
  })

  /**
   * Per minion, the installed packages that have a fixed version for a known vulnerability, for the
   * Patches page to compare with the version on offer: { web-01: { ecosystem, packages: { libssl3:
   * [{ id, severity, fixed }] } } }. Keyed by binary package, as pkg.list_upgrades names them.
   * Kernels that aren't running are left out.
   * Waits for a report that's being built only as long as ?wait= says (ms, at most 60s).
   */
  r.get('/vulns/fixes', async (c) => {
    const got = await report(c, Math.min(Number(c.req.query('wait')) || 0, 60_000))
    const out: Record<string, { ecosystem: string | null; packages: Record<string, Array<{ id: string; severity: string; fixed: string }>> }> = {}
    for (const m of got.report?.minions ?? []) {
      for (const f of m.findings) {
        if (!actionable(f)) continue
        const e = (out[m.minion] ??= { ecosystem: m.ecosystem, packages: {} })
        for (const b of f.binaries) (e.packages[b] ??= []).push({ id: f.vuln.id, severity: f.vuln.severity, fixed: f.fixed })
      }
    }
    return c.json({ ...status(got), minions: out })
  })

  /** Where a package is installed: ?q=openssl (at least 2 characters), from the latest inventories. */
  r.get('/vulns/packages', async (c) => {
    const q = (c.req.query('q') ?? '').trim()
    if (q.length < 2) return c.json({ error: 'Search for at least 2 characters' }, 400)
    return c.json(await vulns.packages(q.slice(0, 100), 200, await visibleTo(c.get('user')!)))
  })

  /** The report's daily totals (accepted vulnerabilities left out), oldest first: ?days=90 (at most 730). */
  r.get('/vulns/trend', async (c) => {
    const days = Math.min(Math.max(Number(c.req.query('days')) || 90, 1), 730)
    // the daily totals are the whole fleet's
    if (await visibleTo(c.get('user')!)) return c.json({ days: [] })
    return c.json({ days: await vulns.trend(days) })
  })

  /** Whether a schedule keeps the inventories current, so the page can say when none does. */
  r.get('/vulns/scheduled', async (c) => c.json({ scheduled: await vulns.scheduled() }))

  /** What was found on one minion. */
  r.get('/vulns/minions/:id', async (c) => {
    const got = await report(c, 3000)
    const m = got.report?.minions.find((x) => x.minion === c.req.param('id'))
    if (!m) return c.json({ error: 'This minion has no inventory yet' }, 404)
    const due = await vulns.dueDates(got.report)
    const findings = m.findings.map((f) => findingFields(f, dueOf(due, f, m.minion) ?? null)).sort((a, b) => RANK[a.severity] - RANK[b.severity] || a.package.localeCompare(b.package) || a.id.localeCompare(b.id))
    return c.json({ ...status(got), minion: minionFields(m, due, vulns.clock()), findings })
  })

  /** Everything installed on one minion, from its latest inventory. */
  r.get('/vulns/minions/:id/packages', async (c) => {
    if (!sees(await visibleTo(c.get('user')!), c.req.param('id'))) return c.json({ error: 'This minion has no inventory yet' }, 404)
    const found = await vulns.minionPackages(c.req.param('id'))
    if (!found) return c.json({ error: 'This minion has no inventory yet' }, 404)
    return c.json(found)
  })

  /** The minions one vulnerability was found on. */
  r.get('/vulns/by-id/:id', async (c) => {
    const got = await report(c, 3000)
    const id = c.req.param('id')
    let vuln: VulnInfo | null = null
    // an accepted vulnerability has no deadline: the filtered report leaves it out
    const due = await vulns.dueDates(got.report)
    const affected: Array<{ minion: string; package: string; version: string; binaries: string[]; fixed: string | null; kernel: KernelUse | null; ubuntu: UbuntuStatus | null; ubuntuAsOf: Date | null; dueAt: Date | null }> = []
    for (const m of got.all?.minions ?? []) {
      for (const f of m.findings) {
        if (f.vuln.id !== id) continue
        vuln = f.vuln
        affected.push({ minion: m.minion, package: f.package, version: f.version, binaries: f.binaries, fixed: f.fixed, kernel: f.kernel, ubuntu: f.ubuntu, ubuntuAsOf: f.ubuntuAsOf, dueAt: dueOf(due, f, m.minion) ?? null })
      }
    }
    if (!vuln) return c.json({ error: 'Not found on any minion' }, 404)
    affected.sort((a, b) => a.minion.localeCompare(b.minion) || a.package.localeCompare(b.package))
    const a = got.accepted.get(id)
    return c.json({ ...status(got), vuln: vulnFields(vuln), minions: affected, acceptance: a ? acceptanceFields(a) : null })
  })

  return r
}
