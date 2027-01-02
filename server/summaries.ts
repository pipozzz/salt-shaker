/** Turns stored job returns into the short summaries shown in history and sent in notifications. */

export interface StoredReturn {
  minion: string
  ret: string | null
  retcode: number | null
  success: boolean | null
  summary: string | null
}

export interface ComplianceCounts {
  ok: number
  drift: number
  error: number
  noreturn: number
}

/** One minion's bucket in a compliance check: failed or non-state returns are errors. */
export function complianceStatus(summary: string | null): 'ok' | 'drift' | 'error' {
  const s = summary ? (JSON.parse(summary) as { failed: number; pending: number; changed: number }) : null
  if (!s || s.failed) return 'error'
  return s.pending + s.changed ? 'drift' : 'ok'
}

/** The minions a compliance check found drifted (pending changes, no errors): what a remedy applies. */
export function driftedMinions(returns: Array<Pick<StoredReturn, 'summary'> & { minion: string }>) {
  return returns.filter((r) => complianceStatus(r.summary) === 'drift').map((r) => r.minion).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
}

/** Same buckets as the Compliance page. */
export function complianceCounts(returns: Array<Pick<StoredReturn, 'summary'>>, expectedMinions: number): ComplianceCounts {
  const counts = { ok: 0, drift: 0, error: 0, noreturn: 0 }
  for (const r of returns) counts[complianceStatus(r.summary)]++
  counts.noreturn = Math.max(0, expectedMinions - returns.length)
  return counts
}

export interface PatchSummary {
  scanned: number
  needUpdates: number
  packages: number
  /** package -> number of minions that have an upgrade for it */
  top: Array<[string, number]>
  noreturn: number
}

export function patchSummary(returns: Array<Pick<StoredReturn, 'ret'>>, expectedMinions: number): PatchSummary {
  const perPackage = new Map<string, number>()
  let needUpdates = 0
  for (const r of returns) {
    const ups = r.ret ? (JSON.parse(r.ret) as unknown) : null
    if (!ups || typeof ups !== 'object' || Array.isArray(ups)) continue
    const names = Object.keys(ups)
    if (names.length) needUpdates++
    for (const n of names) perPackage.set(n, (perPackage.get(n) ?? 0) + 1)
  }
  const top = [...perPackage.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5)
  return { scanned: returns.length, needUpdates, packages: perPackage.size, top, noreturn: Math.max(0, expectedMinions - returns.length) }
}

export function failureSummary(returns: Array<Pick<StoredReturn, 'minion' | 'retcode' | 'success'>>, expectedMinions: number) {
  const failed = returns.filter((r) => (r.retcode ?? 0) !== 0 || r.success === false).map((r) => r.minion)
  return { returned: returns.length, failed, noreturn: Math.max(0, expectedMinions - returns.length) }
}

export type Severity = 'info' | 'warning' | 'error'

export interface Message {
  title: string
  lines: string[]
  severity: Severity
  /** path inside Salt Shaker, e.g. /jobs/<jid> */
  path?: string
}

const minions = (n: number) => `${n} ${n === 1 ? 'minion' : 'minions'}`
const list = (ids: string[], max = 5) => ids.slice(0, max).join(', ') + (ids.length > max ? ` +${ids.length - max} more` : '')

export function complianceMessage(name: string, target: string, c: ComplianceCounts, jid: string): Message {
  const bad = c.drift + c.error
  return {
    title: bad ? `Compliance "${name}": ${c.drift} drifted, ${c.error} with errors` : `Compliance "${name}": all ${minions(c.ok)} in compliance`,
    lines: [`Target: ${target}`, `${c.ok} ok · ${c.drift} drifted · ${c.error} errors · ${c.noreturn} no return`],
    severity: c.error ? 'error' : bad || c.noreturn ? 'warning' : 'info',
    path: `/jobs/${jid}`,
  }
}

export function patchMessage(name: string, target: string, p: PatchSummary, jid: string): Message {
  return {
    title: p.needUpdates ? `Patches "${name}": ${minions(p.needUpdates)} with ${p.packages} ${p.packages === 1 ? 'package' : 'packages'} to upgrade` : `Patches "${name}": everything up to date`,
    lines: [`Target: ${target}`, ...(p.top.length ? [`Most common: ${p.top.map(([n, k]) => `${n} (${k})`).join(', ')}`] : []), ...(p.noreturn ? [`${minions(p.noreturn)} did not return`] : [])],
    severity: p.needUpdates ? 'warning' : 'info',
    path: `/jobs/${jid}`,
  }
}

export function functionMessage(name: string, fun: string, target: string, f: ReturnType<typeof failureSummary>, jid: string): Message {
  return {
    title: f.failed.length ? `Schedule "${name}": ${fun} failed on ${minions(f.failed.length)}` : `Schedule "${name}": ${fun} succeeded on ${minions(f.returned)}`,
    lines: [`Target: ${target}`, ...(f.failed.length ? [`Failed: ${list(f.failed)}`] : []), ...(f.noreturn ? [`${minions(f.noreturn)} did not return`] : [])],
    severity: f.failed.length ? 'error' : f.noreturn ? 'warning' : 'info',
    path: `/jobs/${jid}`,
  }
}

export function jobFailedMessage(fun: string, failedMinions: string[], by: string | null, jid: string): Message {
  return {
    title: `${fun} failed on ${minions(failedMinions.length)}`,
    lines: [`Minions: ${list(failedMinions)}`, ...(by ? [`Started by: ${by}`] : [])],
    severity: 'error',
    path: `/jobs/${jid}`,
  }
}

export function pendingKeyMessage(id: string): Message {
  return { title: `New minion waiting for approval: ${id}`, lines: ['Check its key fingerprint before accepting it.'], severity: 'warning', path: '/keys' }
}

export function minionsDownMessage(ids: string[]): Message {
  return {
    title: ids.length === 1 ? `Minion stopped responding: ${ids[0]}` : `${minions(ids.length)} stopped responding`,
    lines: [...(ids.length > 1 ? [`Minions: ${list(ids)}`] : []), 'It did not answer the last two checks (manage.status).'],
    severity: 'error',
    path: ids.length === 1 ? `/minions/${encodeURIComponent(ids[0])}` : '/',
  }
}

export function minionsUpMessage(ids: string[]): Message {
  return {
    title: ids.length === 1 ? `Minion is responding again: ${ids[0]}` : `${minions(ids.length)} are responding again`,
    lines: ids.length > 1 ? [`Minions: ${list(ids)}`] : [],
    severity: 'info',
    path: ids.length === 1 ? `/minions/${encodeURIComponent(ids[0])}` : '/',
  }
}

export function vulnMessage(name: string, target: string, v: { scanned: number; notCovered: number; affected: number; critical: number; high: number; fixable: number; inactive?: number; noreturn: number }, error: string | null): Message {
  const found = v.critical + v.high
  const counts = [v.critical && `${v.critical} critical`, v.high && `${v.high} high`].filter(Boolean).join(' and ')
  const inactive = v.inactive ? `, ${v.inactive} ${found ? 'more ' : ''}only on a kernel not running` : ''
  return {
    title: (found ? `Vulnerabilities "${name}": ${counts} on ${minions(v.affected)}, ${v.fixable} with a fix` : `Vulnerabilities "${name}": nothing critical or high on ${minions(v.scanned)}`) + inactive,
    lines: [
      `Target: ${target}`,
      ...(v.notCovered ? [`${minions(v.notCovered)} not covered (unsupported OS or the scan failed)`] : []),
      ...(v.noreturn ? [`${minions(v.noreturn)} did not return`] : []),
      ...(error ? [error] : []),
    ],
    severity: v.critical ? 'error' : found ? 'warning' : 'info',
    path: '/vulnerabilities',
  }
}

interface AcceptanceLine {
  vulnId: string
  note: string
  acceptedBy: string | null
  expiresAt: Date | null
  severity: string | null
  minions: number
}

const acceptanceLine = (a: AcceptanceLine) =>
  `${a.vulnId} (${[a.severity, `${minions(a.minions)}`].filter(Boolean).join(', ')}): "${a.note}", accepted by ${a.acceptedBy ?? 'someone'}${a.expiresAt ? `, ends ${a.expiresAt.toISOString().slice(0, 10)}` : ''}`

/** One message for the acceptances about to end, one for those that ended (they count again). */
export function acceptanceMessages(soon: AcceptanceLine[], ended: AcceptanceLine[]): Message[] {
  const out: Message[] = []
  if (soon.length)
    out.push({
      title: soon.length === 1 ? `Risk acceptance of ${soon[0].vulnId} ends within 3 days` : `${soon.length} risk acceptances end within 3 days`,
      lines: [...soon.map(acceptanceLine), 'Accept it again to extend it, or plan the upgrade.'],
      severity: 'warning',
      path: '/vulnerabilities?view=accepted',
    })
  if (ended.length)
    out.push({
      title: ended.length === 1 ? `Risk acceptance of ${ended[0].vulnId} ended; it counts again` : `${ended.length} risk acceptances ended; they count again`,
      lines: ended.map(acceptanceLine),
      severity: ended.some((a) => a.severity === 'critical' || a.severity === 'high') ? 'error' : 'warning',
      path: '/vulnerabilities',
    })
  return out
}

export interface DeadlineLine {
  vulnId: string
  severity: string
  package: string
  minion: string
  dueAt: Date
}

/** "web-01, web-02 and 3 more" */
const someMinions = (ids: string[], max = 5) => (ids.length <= max ? ids.join(', ') : `${ids.slice(0, max).join(', ')} and ${ids.length - max} more`)

/** One line per vulnerability, earliest due first, with the minions it's due on. */
function deadlineLines(list: DeadlineLine[], due: (d: string) => string, max = 10) {
  const by = new Map<string, { first: DeadlineLine; packages: Set<string>; minions: string[]; dueAt: Date }>()
  for (const d of list) {
    const e = by.get(d.vulnId) ?? { first: d, packages: new Set<string>(), minions: [], dueAt: d.dueAt }
    e.packages.add(d.package)
    e.minions.push(d.minion)
    if (d.dueAt < e.dueAt) e.dueAt = d.dueAt
    by.set(d.vulnId, e)
  }
  const rows = [...by.values()].sort((a, b) => +a.dueAt - +b.dueAt || a.first.vulnId.localeCompare(b.first.vulnId))
  const lines = rows.slice(0, max).map((e) => `${e.first.vulnId} (${e.first.severity}, ${[...e.packages].sort().join(', ')}) on ${someMinions(e.minions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true })))}: ${due(e.dueAt.toISOString().slice(0, 10))}`)
  if (rows.length > max) lines.push(`and ${rows.length - max} more`)
  return { count: by.size, lines }
}

const vulnerabilities = (n: number) => `${n} ${n === 1 ? 'vulnerability' : 'vulnerabilities'}`

/** One message for the fixes due within 3 days, one for those past due. */
export function deadlineMessages(soon: DeadlineLine[], overdue: DeadlineLine[]): Message[] {
  const out: Message[] = []
  if (soon.length) {
    const { count, lines } = deadlineLines(soon, (d) => `due ${d}`)
    out.push({
      title: count === 1 ? `Fix for ${soon[0].vulnId} is due within 3 days on ${minions(soon.length)}` : `${vulnerabilities(count)} due for a fix within 3 days`,
      lines: [...lines, 'Upgrade the packages, or accept the risk to stop the clock.'],
      severity: 'warning',
      path: '/vulnerabilities?due=soon',
    })
  }
  if (overdue.length) {
    const { count, lines } = deadlineLines(overdue, (d) => `was due ${d}`)
    out.push({
      title: count === 1 ? `Fix for ${overdue[0].vulnId} is overdue on ${minions(overdue.length)}` : `${vulnerabilities(count)} past their fix deadline`,
      lines,
      severity: overdue.some((d) => d.severity === 'critical' || d.severity === 'high') ? 'error' : 'warning',
      path: '/vulnerabilities?due=overdue',
    })
  }
  return out
}
