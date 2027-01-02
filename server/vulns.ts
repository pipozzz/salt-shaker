import { and, desc, eq, gte, inArray, isNotNull, isNull, like, sql } from 'drizzle-orm'
import { INVENTORY_MARKER } from '../src/lib/inventory'
import { actionable, type KernelUse } from '../src/lib/kernel'
import { compareVersions } from '../src/lib/pkgversion'
import type { UbuntuStatus } from '../src/lib/ubuntu'
import type { Db, Schema } from './db'
import { kernelsOf, runningKernel } from './kernel'
import { codenameOf, cveOf, ubuntuStatus, UbuntuVexError, type UbuntuVexClient } from './ubuntu-status'
import { sees, type Visible } from './visible'

/*
 * Known vulnerabilities in the packages installed on minions. An inventory job (cmd.run with
 * INVENTORY_SCRIPT) lists each minion's packages; this module matches them against OSV.dev, which
 * gathers the distributions' own security trackers, and caches what it learns in the database.
 */

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'unknown'] as const
export type Severity = (typeof SEVERITIES)[number]

export interface Package {
  /** source package on Debian, Ubuntu and Alpine; the package itself on RPM systems */
  name: string
  version: string
  /** installed packages built from it */
  binaries: string[]
}

export interface Inventory {
  os: { id: string; versionId: string; version: string }
  ecosystem: string | null
  /** the running kernel's release (uname -r); null in scans from before the script printed it */
  kernel: string | null
  packages: Package[]
}

/** Reads the inventory script's output; null when it isn't one (e.g. an error message). */
export function parseInventory(out: unknown): Inventory | null {
  if (typeof out !== 'string') return null
  let os: Inventory['os'] | null = null
  let kernel: string | null = null
  const pkgs = new Map<string, Package>()
  for (const line of out.split('\n')) {
    const f = line.replace(/\r$/, '').split('\t')
    if (f[0] === 'os' && !os) os = { id: f[1] ?? '', versionId: f[2] ?? '', version: f[3] ?? '' }
    else if (f[0] === 'kernel') kernel ??= f[1]?.trim() || null
    else if (f[0] === 'pkg' && f[1] && f[2]) {
      const key = `${f[1]}\0${f[2]}`
      const p = pkgs.get(key) ?? { name: f[1], version: f[2], binaries: [] }
      if (f[3] && !p.binaries.includes(f[3])) p.binaries.push(f[3])
      pkgs.set(key, p)
    }
  }
  if (!os) return null
  return { os, ecosystem: ecosystemFor(os.id, os.versionId, os.version), kernel, packages: [...pkgs.values()] }
}

/** The OSV ecosystem of a distribution release, from /etc/os-release; null if OSV doesn't cover it. */
export function ecosystemFor(id: string, versionId: string, version = ''): string | null {
  const major = versionId.split('.')[0]
  switch (id) {
    case 'debian':
      return /^\d+$/.test(major) ? `Debian:${major}` : null
    case 'ubuntu':
      return /^\d+\.\d+$/.test(versionId) ? `Ubuntu:${versionId}${/LTS/.test(version) ? ':LTS' : ''}` : null
    case 'almalinux':
      return /^\d+$/.test(major) ? `AlmaLinux:${major}` : null
    case 'rocky':
      return /^\d+$/.test(major) ? `Rocky Linux:${major}` : null
    case 'alpine': {
      const m = versionId.match(/^(\d+\.\d+)/)
      return m ? `Alpine:v${m[1]}` : null
    }
    default:
      return null
  }
}

/** The CVSS v3.x base score of a vector like CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H. */
export function cvss3Score(vector: string): number | null {
  if (!/^CVSS:3\.[01]\//.test(vector)) return null
  const m = Object.fromEntries(vector.split('/').slice(1).map((p) => p.split(':') as [string, string]))
  const AV = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }[m.AV]
  const AC = { L: 0.77, H: 0.44 }[m.AC]
  const UI = { N: 0.85, R: 0.62 }[m.UI]
  const scope = m.S
  const PR = (scope === 'C' ? { N: 0.85, L: 0.68, H: 0.5 } : { N: 0.85, L: 0.62, H: 0.27 })[m.PR as 'N']
  const cia = { H: 0.56, L: 0.22, N: 0 }
  const C = cia[m.C as 'H']
  const I = cia[m.I as 'H']
  const A = cia[m.A as 'H']
  if ([AV, AC, UI, PR, C, I, A].some((x) => x === undefined) || (scope !== 'U' && scope !== 'C')) return null
  const iss = 1 - (1 - C) * (1 - I) * (1 - A)
  const impact = scope === 'U' ? 6.42 * iss : 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02) ** 15
  if (impact <= 0) return 0
  const exploit = 8.22 * AV! * AC! * PR * UI!
  const raw = scope === 'U' ? Math.min(impact + exploit, 10) : Math.min(1.08 * (impact + exploit), 10)
  // CVSS 3.1 "round up" to one decimal, avoiding floating point surprises
  const i = Math.round(raw * 100000)
  return i % 10000 === 0 ? i / 100000 : (Math.floor(i / 10000) + 1) / 10
}

export const scoreSeverity = (s: number): Severity => (s >= 9 ? 'critical' : s >= 7 ? 'high' : s >= 4 ? 'medium' : s > 0 ? 'low' : 'unknown')

/** What the console shows of an OSV record. */
export interface VulnInfo {
  id: string
  summary: string
  /** CVE ids it covers */
  cves: string[]
  severity: Severity
  /** CVSS v3 base score, when the record has a vector */
  score: number | null
  /** first fixed version per `ecosystem|package` */
  fixed: Record<string, string>
}

interface OsvRecord {
  id: string
  summary?: string
  details?: string
  aliases?: string[]
  upstream?: string[]
  severity?: { type: string; score: string }[]
  affected?: {
    package?: { name: string; ecosystem: string }
    ranges?: { type: string; events: Record<string, string>[] }[]
    ecosystem_specific?: { urgency?: string }
  }[]
}

const DISTRO_RATING: Record<string, Severity> = { critical: 'critical', important: 'high', high: 'high', moderate: 'medium', medium: 'medium', low: 'low', negligible: 'low', unimportant: 'low' }

/** Bumped when vulnInfo() needs something the cached records lack, so they're read from OSV.dev again. */
const INFO_VERSION = 1

/** The CVE ids a record names or, when it names none, the one in its own id, as in UBUNTU-CVE-2024-2511. */
function cvesOf(named: string[], id: string): string[] {
  const inId = id.match(/-(CVE-\d+-\d+)$/)?.[1]
  return named.length || !inId ? named : [inId]
}

/** The parts of an OSV record we keep, with one severity for it. */
export function vulnInfo(r: OsvRecord): VulnInfo {
  const cves = cvesOf([...new Set([...(r.upstream ?? []), ...(r.aliases ?? []), r.id].filter((x) => /^CVE-\d+-\d+$/.test(x)))], r.id)
  const vector = r.severity?.find((s) => s.type === 'CVSS_V3')?.score
  const score = vector ? cvss3Score(vector) : null
  // the distribution's own rating first: it accounts for how the package is built and used there
  // (Debian marks disputed or irrelevant CVEs "unimportant", whatever their CVSS score)
  const ubuntu = r.severity?.find((s) => s.type === 'Ubuntu')?.score.toLowerCase()
  const prefix = r.summary?.match(/^(Critical|Important|Moderate|Low):/)?.[1].toLowerCase()
  const urgency = r.affected?.map((a) => a.ecosystem_specific?.urgency?.replace(/\*+$/, '').toLowerCase()).find((u) => u && u in DISTRO_RATING)
  const severity = (ubuntu && DISTRO_RATING[ubuntu]) || (prefix && DISTRO_RATING[prefix]) || (urgency && DISTRO_RATING[urgency]) || (score !== null ? scoreSeverity(score) : undefined) || 'unknown'
  const fixed: Record<string, string> = {}
  for (const a of r.affected ?? []) {
    if (!a.package) continue
    for (const range of a.ranges ?? []) {
      if (range.type !== 'ECOSYSTEM') continue
      const f = range.events.map((e) => e.fixed).filter(Boolean).at(-1)
      if (f) fixed[`${a.package.ecosystem}|${a.package.name}`] = f
    }
  }
  const text = (r.summary || (r.details ?? '').replace(/^Issue summary:\s*/i, '')).replace(/\s+/g, ' ').trim()
  return { id: r.id, summary: text.length > 240 ? `${text.slice(0, 237)}…` : text, cves, severity, score, fixed }
}

/**
 * Advisories that repeat per-CVE records of the same tracker (Debian DSA/DLA, Ubuntu USN): counting
 * both would list each problem twice.
 */
const isDuplicateAdvisory = (id: string) => /^(DSA|DLA|DTSA|USN)-/.test(id)

export interface OsvRef {
  id: string
  modified: string
}

export interface OsvQuery {
  ecosystem: string
  name: string
  version: string
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>

/** The bits of the OSV.dev API we use. */
export class OsvClient {
  constructor(
    private base = 'https://api.osv.dev',
    private fetchFn: Fetch = fetch,
  ) {}

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await this.fetchFn(`${this.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) })
    if (!res.ok) throw new Error(`OSV.dev answered ${res.status} for ${path}`)
    return (await res.json()) as T
  }

  /** The vulnerabilities affecting each package version, in the order asked. */
  async query(queries: OsvQuery[]): Promise<OsvRef[][]> {
    const out: OsvRef[][] = queries.map(() => [])
    for (let i = 0; i < queries.length; i += 1000) {
      let ask: { at: number; page_token?: string }[] = queries.slice(i, i + 1000).map((_, j) => ({ at: i + j }))
      while (ask.length) {
        const body = { queries: ask.map(({ at, page_token }) => ({ package: { name: queries[at].name, ecosystem: queries[at].ecosystem }, version: queries[at].version, page_token })) }
        const res = await this.post<{ results: { vulns?: OsvRef[]; next_page_token?: string }[] }>('/v1/querybatch', body)
        // a missing answer isn't "no vulnerabilities", and would be cached as that
        if (res.results.length !== ask.length) throw new Error(`OSV.dev answered for ${res.results.length} of ${ask.length} packages`)
        // a package with very many vulnerabilities is paged: ask again for just those. Not from
        // /v1/query, which answers with the full records instead of their ids
        const more: typeof ask = []
        for (const [j, r] of res.results.entries()) {
          const { at } = ask[j]
          out[at].push(...(r.vulns ?? []))
          if (r.next_page_token) more.push({ at, page_token: r.next_page_token })
        }
        ask = more
      }
    }
    return out
  }

  async vuln(id: string): Promise<OsvRecord> {
    const res = await this.fetchFn(`${this.base}/v1/vulns/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(30_000) })
    if (!res.ok) throw new Error(`OSV.dev answered ${res.status} for ${id}`)
    return (await res.json()) as OsvRecord
  }
}

export interface Finding {
  vuln: VulnInfo
  package: string
  version: string
  binaries: string[]
  /** the first version with the fix, when there is one */
  fixed: string | null
  /**
   * Whether the package is the running kernel, another one or none; null for everything else. For
   * another one it's about this vulnerability: `unmatched` when the running kernel may have it too.
   */
  kernel: KernelUse | null
  /** what Ubuntu itself says about a finding without a fix on one of its releases; null for every other, and when that's turned off */
  ubuntu: UbuntuStatus | null
  /** when that was read, if it's older than it should be because it couldn't be read again yet */
  ubuntuAsOf: Date | null
}

export interface MinionVulns {
  minion: string
  jid: string
  scannedAt: Date
  /** e.g. "debian 12" */
  os: string | null
  ecosystem: string | null
  /**
   * The running kernel's release; whether an installed package provides it, and whether its own
   * vulnerabilities are among the findings (see runningKernel). Null when the scan doesn't tell, and
   * the last two also on systems whose kernels aren't told apart.
   */
  kernel: string | null
  kernelInstalled: boolean | null
  kernelChecked: boolean | null
  packages: number
  /** why the minion has no results: the scan failed or OSV doesn't cover its OS */
  error: string | null
  findings: Finding[]
}

export interface Acceptance {
  vulnId: string
  note: string
  acceptedBy: string | null
  acceptedAt: Date
  expiresAt: Date | null
}

export type AcceptanceNotice = Acceptance & { severity: Severity | null; minions: number }

/** how long before an acceptance ends that it's announced */
export const ACCEPTANCE_WARNING_MS = 3 * 86400_000

/** Days to fix a vulnerability in once its fix is out, by severity; a severity left out has no deadline. */
export type FixDeadlines = Partial<Record<Severity, number>>
export const DEFAULT_FIX_DEADLINES = 'critical:7,high:30'
/** how long before a fix deadline it's announced */
export const DEADLINE_WARNING_MS = 3 * 86400_000

/** FIX_DEADLINE_DAYS, e.g. "critical:7,high:30,medium:90"; "off" turns fix deadlines off. */
export function parseFixDeadlines(value: string | undefined): FixDeadlines {
  const v = (value ?? DEFAULT_FIX_DEADLINES).trim().toLowerCase()
  if (!v || v === 'off') return {}
  const out: FixDeadlines = {}
  for (const part of v.split(',').map((p) => p.trim()).filter(Boolean)) {
    const m = /^([a-z]+)\s*[:=]\s*(\d+)$/.exec(part)
    if (!m || !(SEVERITIES as readonly string[]).includes(m[1]) || +m[2] < 1 || +m[2] > 3650)
      throw new Error(`FIX_DEADLINE_DAYS: "${part}" isn't severity:days, e.g. critical:7,high:30 (${SEVERITIES.join(', ')}; 1 to 3650 days), or off`)
    out[m[1] as Severity] = +m[2]
  }
  return out
}

/** When a vulnerability known with its fix since `since` is due, or null when its severity has no deadline. */
export function fixDueAt(deadlines: FixDeadlines, severity: Severity, since: Date): Date | null {
  const days = deadlines[severity]
  return days ? new Date(+since + days * 86400_000) : null
}

/** One vulnerability on one minion whose fix deadline is near or past. */
export interface DeadlineNotice {
  vulnId: string
  severity: Severity
  package: string
  minion: string
  dueAt: Date
}

/** The report without the accepted vulnerabilities. */
export function withoutAccepted(report: VulnReport, accepted: Map<string, Acceptance>): VulnReport {
  if (!accepted.size) return report
  return { ...report, minions: report.minions.map((m) => ({ ...m, findings: m.findings.filter((f) => !accepted.has(f.vuln.id)) })) }
}

export type VulnTotals = Record<Severity, number> & { fixable: number; minions: number; affected: number }

/** Distinct vulnerabilities by severity and with a fix to install, and how many scanned minions have any. */
export function vulnTotals(report: VulnReport): VulnTotals {
  const seen = new Map<string, Severity>()
  const fixable = new Set<string>()
  let minions = 0
  let affected = 0
  for (const m of report.minions) {
    if (m.error) continue
    minions++
    if (m.findings.length) affected++
    for (const f of m.findings) {
      seen.set(f.vuln.id, f.vuln.severity)
      if (actionable(f)) fixable.add(f.vuln.id)
    }
  }
  const t = { critical: 0, high: 0, medium: 0, low: 0, unknown: 0, fixable: fixable.size, minions, affected }
  for (const sev of seen.values()) t[sev]++
  return t
}

export interface InstalledPackage {
  name: string
  version: string
  ecosystem: string | null
  os: string | null
  binaries: string[]
  minions: string[]
}

export interface VulnReport {
  builtAt: Date
  minions: MinionVulns[]
  /** set when OSV.dev couldn't be reached; what's shown then comes from the cache */
  error: string | null
  /** package versions OSV.dev was never asked about (it couldn't be reached) */
  unchecked: number
  /** the lookup of Ubuntu's own statuses; null when it's turned off */
  ubuntu: UbuntuLookup | null
}

/** How far Ubuntu's statuses are. Never in the report's `error`: without them it's as complete as with them. */
export interface UbuntuLookup {
  /** they're being looked up, and the report is saved once more with what comes */
  lookingUp: boolean
  /** CVEs whose status couldn't be read, and why; their findings keep the last one known. 0 with an error when nobody counted them */
  failed: number
  error: string | null
}

type UbuntuRow = Schema['ubuntuStatus']['$inferSelect']
/** A source package in a release, for which a CVE's file has a status. */
type UbuntuPackage = Pick<UbuntuRow, 'release' | 'package'>
const ubuntuKey = (cve: string, { release, package: name }: UbuntuPackage) => `${cve}|${release}|${name}`

/** A minion's inventory job return, without the (large) output. */
export interface ScanRef {
  minion: string
  jid: string
  startedAt: Date
  ok: boolean
}

const chunks = <T>(xs: T[], n: number) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n))

/**
 * Lets other requests run. better-sqlite3 and JSON.parse are synchronous, so a report build over a
 * large fleet would otherwise hold the event loop (and every API call) for as long as it takes.
 */
const yieldToLoop = () => new Promise<void>((r) => setImmediate(r))

/**
 * Each minion's latest inventory since `since`: the newest one that succeeded, or its newest failure
 * when none did. Only metadata is read, so this is cheap enough to run on every request.
 */
export async function latestScans(db: Db, schema: Schema, since: Date): Promise<ScanRef[]> {
  const t = schema.job
  const r = schema.jobReturn
  const jobs = await db
    .select({ jid: t.jid, startedAt: t.startedAt })
    .from(t)
    .where(and(eq(t.fun, 'cmd.run'), gte(t.startedAt, since), like(t.args, `%${INVENTORY_MARKER}%`)))
    .orderBy(desc(t.startedAt))
    .limit(1000)
  if (!jobs.length) return []
  const startedAt = new Map(jobs.map((j) => [j.jid, j.startedAt]))
  const rows: { jid: string; minion: string; retcode: number | null }[] = []
  for (const c of chunks([...startedAt.keys()], 500)) rows.push(...(await db.select({ jid: r.jid, minion: r.minion, retcode: r.retcode }).from(r).where(inArray(r.jid, c))))
  // newest first, so a minion's latest good inventory wins, and its latest failure shows when it never had one
  const all = rows.map((x) => ({ minion: x.minion, jid: x.jid, startedAt: startedAt.get(x.jid)!, ok: !x.retcode })).sort((a, b) => +b.startedAt - +a.startedAt)
  const out = new Map<string, ScanRef>()
  for (const s of all) {
    const prev = out.get(s.minion)
    if (!prev || (!prev.ok && s.ok)) out.set(s.minion, s)
  }
  return [...out.values()]
}

interface Parsed {
  inventory: Inventory | null
  error: string | null
}

/** Reads and parses the output of the given inventory returns. */
async function loadInventories(db: Db, schema: Schema, scans: ScanRef[]) {
  const r = schema.jobReturn
  const out = new Map<string, Parsed>()
  // one scan of the whole fleet is one jid with every minion's (large) package list: read a few
  // minions at a time, and let other requests in between
  const byJid = new Map<string, string[]>()
  for (const s of scans) byJid.set(s.jid, [...(byJid.get(s.jid) ?? []), s.minion])
  for (const [jid, minions] of byJid) for (const c of chunks(minions, 20)) {
    const rows = await db.select({ jid: r.jid, minion: r.minion, ret: r.ret, retcode: r.retcode }).from(r).where(and(eq(r.jid, jid), inArray(r.minion, c)))
    for (const x of rows) {
      const key = `${x.jid}|${x.minion}`
      let value: unknown = null
      try {
        value = x.ret ? JSON.parse(x.ret) : null
      } catch {
        value = null
      }
      const inventory = !x.retcode ? parseInventory(value) : null
      out.set(key, { inventory, error: inventory ? null : typeof value === 'string' && value.trim() ? value.trim().split('\n')[0].slice(0, 200) : 'The scan returned nothing usable' })
    }
    await yieldToLoop()
  }
  return out
}

async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>) {
  let i = 0
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) await fn(items[i++])
  }))
}

export interface VulnServiceOptions {
  /** how long OSV's answer for a package version is trusted before asking again */
  packageTtlMs?: number
  /** how long a report is reused when no new inventory came in */
  reportTtlMs?: number
  /** inventories older than this are left out (minions that are gone, or no longer scanned) */
  windowDays?: number
  /** the accepted minions; others (keys deleted since) are left out. Null when unknown. */
  minions?: () => Promise<string[] | null>
  now?: () => number
  /**
   * false on an instance that only serves the UI (ROLE=web): it never builds the report, it shows
   * the one a worker saved and picks up each new one
   */
  builds?: boolean
  /** days to fix a vulnerability in once its fix is out, by severity */
  fixDeadlines?: FixDeadlines
  /** where Ubuntu's own statuses are read; without it they're neither looked up nor shown */
  ubuntu?: UbuntuVexClient | null
}

/**
 * Builds the vulnerability report from the latest inventories and OSV.dev, caching OSV's answers in
 * the database. Building can take a while the first time (every vulnerability record is fetched
 * once), so callers wait a bounded time and show the previous report meanwhile.
 */
export class VulnService {
  private report: (VulnReport & { key: string }) | null = null
  private building: Promise<VulnReport> | null = null
  progress: { step: 'packages' | 'vulns'; done: number; total: number } | null = null
  private packageTtlMs: number
  private reportTtlMs: number
  private windowMs: number
  private minions: () => Promise<string[] | null>
  private now: () => number
  private builds: boolean
  readonly fixDeadlines: FixDeadlines
  private ubuntu: UbuntuVexClient | null
  /** parsed inventories by `jid|minion`, so a rebuild only reads new ones */
  private parsed = new Map<string, Parsed>()

  constructor(
    private db: Db,
    private schema: Schema,
    private osv: OsvClient,
    opts: VulnServiceOptions = {},
  ) {
    this.packageTtlMs = opts.packageTtlMs ?? 12 * 3600_000
    this.reportTtlMs = opts.reportTtlMs ?? 3600_000
    this.windowMs = (opts.windowDays ?? 30) * 86400_000
    this.minions = opts.minions ?? (async () => null)
    this.now = opts.now ?? Date.now
    this.builds = opts.builds ?? true
    this.fixDeadlines = opts.fixDeadlines ?? {}
    this.ubuntu = opts.ubuntu ?? null
  }

  private watching: ReturnType<typeof setInterval> | null = null

  /**
   * Builds the report whenever new inventories came in, without waiting for someone to open a
   * page: on the instance that follows the event bus, so there is a fresh one for the others.
   */
  watch(intervalMs = 60_000) {
    if (this.watching || !this.builds) return
    const look = () => void this.get(0).catch((e) => console.warn('vulns: checking the report failed', e))
    look()
    this.watching = setInterval(look, intervalMs)
  }

  unwatch() {
    if (this.watching) clearInterval(this.watching)
    this.watching = null
  }

  /** The service's clock, so callers compare due dates with the time they were made with. */
  clock() {
    return this.now()
  }

  /** Acceptances that haven't expired, by vulnerability id. */
  async accepted(): Promise<Map<string, Acceptance>> {
    const rows = await this.db.select().from(this.schema.vulnAcceptance)
    const now = this.now()
    return new Map(rows.filter((r) => !r.expiresAt || +r.expiresAt > now).map((r) => [r.vulnId, r]))
  }

  /** Accepts the risk of a vulnerability on every minion, replacing an earlier acceptance. */
  async accept(a: Acceptance) {
    const t = this.schema.vulnAcceptance
    await this.db.insert(t).values(a).onConflictDoUpdate({ target: t.vulnId, set: { note: a.note, acceptedBy: a.acceptedBy, acceptedAt: a.acceptedAt, expiresAt: a.expiresAt, warnedAt: null, endedNotifiedAt: null } })
  }

  /**
   * Acceptances ending within three days, and those that have ended, that nobody was told about
   * yet. Each is claimed in the database first, so it's announced once, by one server instance.
   */
  async acceptanceNotices(): Promise<{ soon: AcceptanceNotice[]; ended: AcceptanceNotice[] }> {
    const t = this.schema.vulnAcceptance
    const now = new Date(this.now())
    const rows = await this.db.select().from(t).where(isNotNull(t.expiresAt))
    const soon: Acceptance[] = []
    const ended: Acceptance[] = []
    for (const r of rows) {
      const left = +r.expiresAt! - +now
      if (left <= 0 && !r.endedNotifiedAt) {
        const claimed = await this.db.update(t).set({ endedNotifiedAt: now }).where(and(eq(t.vulnId, r.vulnId), isNull(t.endedNotifiedAt))).returning({ id: t.vulnId })
        if (claimed.length) ended.push(r)
      } else if (left > 0 && left <= ACCEPTANCE_WARNING_MS && !r.warnedAt) {
        const claimed = await this.db.update(t).set({ warnedAt: now }).where(and(eq(t.vulnId, r.vulnId), isNull(t.warnedAt))).returning({ id: t.vulnId })
        if (claimed.length) soon.push(r)
      }
    }
    if (!soon.length && !ended.length) return { soon: [], ended: [] }
    // what each one covers, from the report with the accepted ones in it
    const all = this.report
    const where = (id: string) => {
      let severity: Severity | null = null
      let minions = 0
      for (const m of all?.minions ?? []) {
        const f = m.findings.find((x) => x.vuln.id === id)
        if (f) {
          severity = f.vuln.severity
          minions++
        }
      }
      return { severity, minions }
    }
    const notice = (a: Acceptance): AcceptanceNotice => ({ ...a, ...where(a.vulnId) })
    return { soon: soon.map(notice), ended: ended.map(notice) }
  }

  async unaccept(vulnId: string): Promise<boolean> {
    const t = this.schema.vulnAcceptance
    const gone = await this.db.delete(t).where(eq(t.vulnId, vulnId)).returning({ id: t.vulnId })
    return gone.length > 0
  }

  /**
   * The current report without the accepted vulnerabilities (`all` has them too), rebuilt when new
   * inventories came in or it's old, waiting at most `waitMs`. With `stale`, a report that's
   * already there is returned right away while the next one is built: pages show it and ask again.
   */
  async get(waitMs = 20_000, { stale = false } = {}): Promise<{ report: VulnReport | null; all: VulnReport | null; accepted: Map<string, Acceptance>; updating: boolean }> {
    const [got, accepted] = await Promise.all([this.current(waitMs, stale), this.accepted()])
    if (!got.report) return { ...got, all: null, accepted }
    // the filtered report and its totals are reused until the report or the acceptances change
    const key = [...accepted.keys()].sort().join(',')
    let view = this.view
    if (view?.key !== key || view.source !== got.report) {
      const report = withoutAccepted(got.report, accepted)
      this.view = view = { key, source: got.report, report, totals: vulnTotals(report) }
    }
    // the daily totals are written where the report is built
    if (this.builds) await this.record(view.report, view.totals).catch((e) => console.warn('vulns: recording the daily totals failed', e))
    // and so is since when each fix is out, accepted vulnerabilities included: their clock keeps running
    if (this.builds) await this.track(got.report).catch((e) => console.warn('vulns: tracking fixes failed', e))
    return { ...got, all: got.report, report: view.report, accepted }
  }

  private view: { key: string; source: VulnReport; report: VulnReport; totals: VulnTotals } | null = null
  private recorded = ''

  /** Keeps today's totals (UTC) for the trend; written only when they change. */
  private async record(report: VulnReport, totals: VulnTotals) {
    // an incomplete report (OSV unreachable) or one without inventories says nothing about the trend
    if (report.error || !report.minions.length) return
    const day = new Date(this.now()).toISOString().slice(0, 10)
    const key = `${day}|${JSON.stringify(totals)}`
    if (key === this.recorded) return
    const t = this.schema.vulnDaily
    await this.db.insert(t).values({ day, ...totals }).onConflictDoUpdate({ target: t.day, set: totals })
    this.recorded = key
  }

  /** the report vuln_fix was last brought in step with */
  private tracked: VulnReport | null = null

  /**
   * Keeps vuln_fix in step with the report: a fixable vulnerability seen on a minion for the first
   * time starts its clock, one a successful scan no longer finds there (upgraded, or the fix
   * withdrawn, or only in a kernel that no longer runs) stops it, and so does a minion dropping out of
   * the report. A failed scan changes nothing, nor does a report built while OSV.dev couldn't be
   * reached.
   */
  private async track(report: VulnReport) {
    if (report.error || report === this.tracked) return
    const t = this.schema.vulnFix
    const rows = await this.db.select({ vulnId: t.vulnId, minion: t.minion }).from(t)
    const have = new Set(rows.map((r) => `${r.vulnId}|${r.minion}`))
    const want = new Set<string>()
    const scanned = new Set<string>()
    const present = new Set(report.minions.map((m) => m.minion))
    const since = new Date(this.now())
    const added: Array<{ vulnId: string; minion: string; since: Date }> = []
    for (const m of report.minions) {
      if (m.error) continue
      scanned.add(m.minion)
      for (const f of m.findings) {
        const k = `${f.vuln.id}|${m.minion}`
        if (!actionable(f) || want.has(k)) continue
        want.add(k)
        if (!have.has(k)) added.push({ vulnId: f.vuln.id, minion: m.minion, since })
      }
    }
    for (const c of chunks(added, 200)) {
      await this.db.insert(t).values(c).onConflictDoNothing()
      await yieldToLoop()
    }
    const gone = new Map<string, string[]>()
    for (const r of rows) if (!want.has(`${r.vulnId}|${r.minion}`) && (scanned.has(r.minion) || !present.has(r.minion))) gone.set(r.minion, [...(gone.get(r.minion) ?? []), r.vulnId])
    for (const [minion, ids] of gone) for (const c of chunks(ids, 200)) await this.db.delete(t).where(and(eq(t.minion, minion), inArray(t.vulnId, c)))
    this.tracked = report
    this.fixCache = null
  }

  private fixCache: { at: number; rows: Promise<Map<string, Schema['vulnFix']['$inferSelect']>> } | null = null

  /** Since when each fix is out, by `vulnId|minion`; reused for a few seconds. */
  private fixes() {
    if (this.fixCache && this.now() - this.fixCache.at < SCANS_TTL_MS) return this.fixCache.rows
    const rows = this.db
      .select()
      .from(this.schema.vulnFix)
      .then((list) => new Map(list.map((r) => [`${r.vulnId}|${r.minion}`, r])))
    this.fixCache = { at: this.now(), rows }
    rows.catch(() => {
      if (this.fixCache?.rows === rows) this.fixCache = null
    })
    return rows
  }

  /**
   * The fix deadline of every fixable finding in `report` whose severity has one, by
   * `vulnId|minion`. A finding the tracking hasn't caught up with yet has none.
   */
  async dueDates(report: VulnReport | null): Promise<Map<string, Date>> {
    const out = new Map<string, Date>()
    if (!report || !Object.keys(this.fixDeadlines).length) return out
    const fixes = await this.fixes()
    for (const m of report.minions) {
      for (const f of m.findings) {
        const k = `${f.vuln.id}|${m.minion}`
        const row = actionable(f) ? fixes.get(k) : undefined
        const due = row && fixDueAt(this.fixDeadlines, f.vuln.severity, row.since)
        if (due) out.set(k, due)
      }
    }
    return out
  }

  /** Distinct vulnerabilities past their fix deadline on some minion, accepted ones left out; null when deadlines are off. */
  async overdueCount(): Promise<number | null> {
    if (!Object.keys(this.fixDeadlines).length) return null
    const { report } = await this.get(3000, { stale: true })
    const now = this.now()
    const ids = new Set<string>()
    for (const [k, due] of await this.dueDates(report)) if (+due <= now) ids.add(k.slice(0, k.lastIndexOf('|')))
    return ids.size
  }

  /**
   * Fixable vulnerabilities due within three days, and those past due, that nobody was told about
   * yet; accepted ones are left out. Each is claimed in the database first, so it's announced
   * once, by one server instance.
   */
  async deadlineNotices(): Promise<{ soon: DeadlineNotice[]; overdue: DeadlineNotice[] }> {
    const soon: DeadlineNotice[] = []
    const overdue: DeadlineNotice[] = []
    if (!Object.keys(this.fixDeadlines).length) return { soon, overdue }
    const { report } = await this.get(0, { stale: true })
    if (!report) return { soon, overdue }
    const t = this.schema.vulnFix
    this.fixCache = null
    const fixes = await this.fixes()
    const now = this.now()
    const seen = new Set<string>()
    for (const m of report.minions) {
      if (m.error) continue
      for (const f of m.findings) {
        const k = `${f.vuln.id}|${m.minion}`
        const row = actionable(f) && !seen.has(k) ? fixes.get(k) : undefined
        const due = row && fixDueAt(this.fixDeadlines, f.vuln.severity, row.since)
        if (!row || !due) continue
        seen.add(k)
        const notice = { vulnId: f.vuln.id, severity: f.vuln.severity, package: f.package, minion: m.minion, dueAt: due }
        const mine = and(eq(t.vulnId, row.vulnId), eq(t.minion, row.minion))
        if (+due <= now && !row.overdueNotifiedAt) {
          const claimed = await this.db.update(t).set({ overdueNotifiedAt: new Date(now) }).where(and(mine, isNull(t.overdueNotifiedAt))).returning({ id: t.vulnId })
          if (claimed.length) overdue.push(notice)
        } else if (+due > now && +due - now <= DEADLINE_WARNING_MS && !row.warnedAt) {
          const claimed = await this.db.update(t).set({ warnedAt: new Date(now) }).where(and(mine, isNull(t.warnedAt))).returning({ id: t.vulnId })
          if (claimed.length) soon.push(notice)
        }
      }
    }
    if (soon.length || overdue.length) this.fixCache = null
    const order = (a: DeadlineNotice, b: DeadlineNotice) => a.vulnId.localeCompare(b.vulnId) || a.minion.localeCompare(b.minion, undefined, { numeric: true })
    return { soon: soon.sort(order), overdue: overdue.sort(order) }
  }

  /**
   * Installed packages whose name (source or installed package) contains `q`, from the same
   * inventories as the report, one entry per package version with the minions that have it.
   * Exact names come first, then by name and newest version.
   */
  /**
   * Everything installed on one minion, from its latest inventory, with the known vulnerabilities
   * of each package (accepted ones left out). Null when the minion has no inventory.
   */
  async minionPackages(minion: string) {
    const got = await this.get(0)
    const m = got.report?.minions.find((x) => x.minion === minion)
    if (!m) return null
    // a report restored from the database comes without the inventories: read this one
    const k = `${m.jid}|${m.minion}`
    if (!this.parsed.has(k)) {
      const p = (await loadInventories(this.db, this.schema, [{ minion: m.minion, jid: m.jid, startedAt: m.scannedAt, ok: true }])).get(k)
      if (p) this.parsed.set(k, p)
    }
    const inv = this.parsed.get(k)?.inventory
    if (!inv) return null
    const byPkg = new Map<string, Finding[]>()
    for (const f of m.findings) byPkg.set(`${f.package}\0${f.version}`, [...(byPkg.get(`${f.package}\0${f.version}`) ?? []), f])
    // another kernel has one label here, and counts when any of its findings does: also of the accepted
    // ones, which are left out of the numbers only
    const kernels = m.kernelChecked === null ? null : kernelsOf(inv)
    const labels = new Map<string, KernelUse | null>()
    for (const f of got.all?.minions.find((x) => x.minion === minion)?.findings ?? []) {
      const at = `${f.package}\0${f.version}`
      if (labels.get(at) !== 'unmatched') labels.set(at, f.kernel)
    }
    const label = (p: Package): KernelUse | null => {
      const use = kernels?.of(p) ?? null
      return use === 'other' ? (labels.get(`${p.name}\0${p.version}`) ?? (m.kernelChecked ? 'not-running' : 'unmatched')) : use
    }
    const packages = inv.packages
      .map((p) => {
        const found = byPkg.get(`${p.name}\0${p.version}`) ?? []
        const worst = found.reduce<Severity | null>((w, f) => (!w || SEVERITIES.indexOf(f.vuln.severity) < SEVERITIES.indexOf(w) ? f.vuln.severity : w), null)
        return { name: p.name, version: p.version, binaries: [...p.binaries].sort(), kernel: label(p), vulns: found.length, fixable: found.filter(actionable).length, worst }
      })
      .sort((a, b) => a.name.localeCompare(b.name))
    return { updating: got.updating, minion: m.minion, os: m.os, kernelChecked: m.kernelChecked, scannedAt: m.scannedAt, packages }
  }

  async packages(q: string, limit = 200, visible: Visible = null) {
    const got = await this.get(0)
    // a report read from the database comes without the inventories: read the ones not here yet
    const unread = (got.all?.minions ?? []).filter((m) => !this.parsed.has(`${m.jid}|${m.minion}`))
    if (unread.length) for (const [k, p] of await loadInventories(this.db, this.schema, unread.map((m) => ({ minion: m.minion, jid: m.jid, startedAt: m.scannedAt, ok: true })))) this.parsed.set(k, p)
    const needle = q.toLowerCase()
    const groups = new Map<string, InstalledPackage>()
    for (const m of got.all?.minions ?? []) {
      if (!sees(visible, m.minion)) continue
      const inv = this.parsed.get(`${m.jid}|${m.minion}`)?.inventory
      if (!inv) continue
      for (const p of inv.packages) {
        if (!p.name.toLowerCase().includes(needle) && !p.binaries.some((b) => b.toLowerCase().includes(needle))) continue
        const key = `${inv.ecosystem ?? m.os}|${p.name}|${p.version}`
        const g = groups.get(key) ?? { name: p.name, version: p.version, ecosystem: inv.ecosystem, os: m.os, binaries: [], minions: [] }
        for (const b of p.binaries) if (!g.binaries.includes(b)) g.binaries.push(b)
        g.minions.push(m.minion)
        groups.set(key, g)
      }
    }
    const exact = (g: InstalledPackage) => (g.name.toLowerCase() === needle || g.binaries.some((b) => b.toLowerCase() === needle) ? 0 : 1)
    const list = [...groups.values()].sort((a, b) => exact(a) - exact(b) || a.name.localeCompare(b.name) || (a.os ?? '').localeCompare(b.os ?? '') || compareVersions(a.ecosystem, b.version, a.version))
    for (const g of list) {
      g.minions.sort()
      g.binaries.sort()
    }
    return { updating: got.updating, total: list.length, minions: new Set(list.flatMap((g) => g.minions)).size, packages: list.slice(0, limit) }
  }

  /**
   * Whether an enabled schedule keeps the inventories current. Without one nothing scans again,
   * and the inventories drop out of the report once they're older than the window.
   */
  async scheduled(): Promise<boolean> {
    const t = this.schema.schedule
    const rows = await this.db.select({ id: t.id }).from(t).where(and(eq(t.kind, 'vulns'), eq(t.enabled, true))).limit(1)
    return rows.length > 0
  }

  /** The daily totals of the last `days` days, oldest first. */
  async trend(days: number): Promise<Array<VulnTotals & { day: string }>> {
    const t = this.schema.vulnDaily
    const since = new Date(this.now() - days * 86400_000).toISOString().slice(0, 10)
    return this.db.select().from(t).where(gte(t.day, since)).orderBy(t.day)
  }

  /** the latest scans, reused for a few seconds: every page that shows vulnerability counts asks */
  private scansCache: { at: number; scans: Promise<ScanRef[]> } | null = null

  private scans(): Promise<ScanRef[]> {
    if (this.scansCache && this.now() - this.scansCache.at < SCANS_TTL_MS) return this.scansCache.scans
    const scans = (async () => {
      const all = await latestScans(this.db, this.schema, new Date(this.now() - this.windowMs))
      const accepted = await this.minions().catch(() => null)
      if (!accepted) return all
      const keep = new Set(accepted)
      return all.filter((s) => keep.has(s.minion))
    })()
    this.scansCache = { at: this.now(), scans }
    scans.catch(() => {
      if (this.scansCache?.scans === scans) this.scansCache = null
    })
    return scans
  }

  private restored: Promise<void> | null = null

  /** The report saved by the last build, when this server hasn't built one yet. */
  private restore() {
    this.restored ??= (async () => {
      const [row] = await this.db.select().from(this.schema.vulnReport).where(eq(this.schema.vulnReport.id, 'current'))
      if (!row || this.report) return
      // shown until this server has built its own, which also reads the inventories it leaves out
      this.report = this.settled({ key: `restored:${row.key}`, ...unpackReport(row.data, !!this.ubuntu) })
    })().catch((e) => console.warn('vulns: reading the saved report failed', e))
    return this.restored
  }

  private saving: Promise<unknown> = Promise.resolve()

  /**
   * One at a time: a report with its statuses is saved while the next one may be, and the newer has to
   * stay. They're large, so each is only packed when it's its turn. `at` is the row's time, which
   * tells the instances that only show it that there's another one.
   */
  private save(report: VulnReport & { key: string }, at = report.builtAt) {
    const t = this.schema.vulnReport
    const saved = this.saving.then(async () => {
      // packing and writing it both take a while with many minions: let other requests in between
      await yieldToLoop()
      const row = { id: 'current', key: report.key, builtAt: at, data: packReport(report) }
      await yieldToLoop()
      await this.db.insert(t).values(row).onConflictDoUpdate({ target: t.id, set: row })
    })
    this.saving = saved.catch(() => undefined)
    return saved
  }

  /**
   * A saved report says that Ubuntu's statuses are being looked up until whoever looks them up saves it
   * again. When that server stopped and didn't come back, nobody does, and the page would wait for ever.
   */
  private settled<T extends VulnReport>(report: T): T {
    if (!report.ubuntu?.lookingUp || this.now() - +report.builtAt <= LOOKUP_MS) return report
    return { ...report, ubuntu: { ...report.ubuntu, lookingUp: false, error: 'the lookup stopped before it was done' } }
  }

  private saved: { at: number; key: string | null } = { at: 0, key: null }
  /** the time of the saved row that `report` is from, which is later than its own once Ubuntu's statuses are in it */
  private savedAt: number | null = null

  /** On an instance that doesn't build: the report a worker saved, read again when another one is there. */
  private async reload() {
    if (this.now() - this.saved.at < SCANS_TTL_MS) return
    const t = this.schema.vulnReport
    const [head] = await this.db.select({ key: t.key, builtAt: t.builtAt }).from(t).where(eq(t.id, 'current'))
    this.saved = { at: this.now(), key: head?.key ?? null }
    if (!head || this.savedAt === +head.builtAt) return
    const [row] = await this.db.select().from(t).where(eq(t.id, 'current'))
    if (!row) return
    this.report = { key: `saved:${row.key}`, ...unpackReport(row.data, !!this.ubuntu) }
    this.savedAt = +row.builtAt
  }

  private async current(waitMs: number, stale = false): Promise<{ report: VulnReport | null; updating: boolean }> {
    if (!this.builds) {
      const [scans] = await Promise.all([this.scans(), this.reload()])
      if (this.report) this.report = this.settled(this.report)
      // newer inventories than the saved report covers: a worker is building the next one
      return { report: this.report, updating: scans.map((s) => `${s.minion}:${s.jid}`).sort().join(',') !== (this.saved.key ?? '') }
    }
    const [scans] = await Promise.all([this.scans(), this.restore()])
    const key = scans.map((s) => `${s.minion}:${s.jid}`).sort().join(',')
    const fresh = this.report && this.report.key === key && this.now() - +this.report.builtAt < this.reportTtlMs
    if (!fresh && !this.building) {
      this.building = this.build(scans, key).finally(() => {
        this.building = null
        this.progress = null
      })
      // a failed build keeps the previous report; the error is in the next one
      this.building.catch((e) => console.warn('vulns: building the report failed', e))
    }
    if (this.building) {
      if (stale && this.report) return { report: this.report, updating: true }
      const done = await Promise.race([this.building.then(() => true, () => true), new Promise<false>((r) => setTimeout(() => r(false), waitMs))])
      return { report: this.report, updating: !done }
    }
    return { report: this.report, updating: false }
  }

  private async build(scans: ScanRef[], key: string): Promise<VulnReport> {
    const { db, schema } = this
    let error: string | null = null

    // only inventories not parsed before are read from the database
    const fresh = await loadInventories(db, schema, scans.filter((s) => !this.parsed.has(`${s.jid}|${s.minion}`)))
    const parsed = new Map<string, Parsed>()
    for (const s of scans) {
      const k = `${s.jid}|${s.minion}`
      parsed.set(k, this.parsed.get(k) ?? fresh.get(k) ?? { inventory: null, error: 'The scan returned nothing usable' })
    }
    this.parsed = parsed
    const inventories = scans.map((scan) => ({ scan, ...parsed.get(`${scan.jid}|${scan.minion}`)! }))

    // every package version in the fleet, once
    const wanted = new Map<string, OsvQuery>()
    for (const i of inventories) {
      const eco = i.inventory?.ecosystem
      if (!eco) continue
      for (const p of i.inventory!.packages) wanted.set(`${eco}|${p.name}|${p.version}`, { ecosystem: eco, name: p.name, version: p.version })
    }

    // what OSV said before, and what to ask again
    const ecosystems = [...new Set([...wanted.values()].map((q) => q.ecosystem))]
    const known = new Map<string, OsvRef[]>()
    const stale: OsvQuery[] = []
    if (ecosystems.length) {
      // only the names installed now: the cache also holds every version seen before
      const byKey = new Map<string, typeof schema.osvPackage.$inferSelect>()
      const t = schema.osvPackage
      for (const c of chunks([...new Set([...wanted.values()].map((q) => q.name))], 500)) {
        for (const r of await db.select().from(t).where(and(inArray(t.ecosystem, ecosystems), inArray(t.name, c)))) byKey.set(`${r.ecosystem}|${r.name}|${r.version}`, r)
        await yieldToLoop()
      }
      for (const [k, q] of wanted) {
        const row = byKey.get(k)
        if (row) known.set(k, JSON.parse(row.vulns) as OsvRef[])
        if (!row || this.now() - +row.fetchedAt > this.packageTtlMs) stale.push(q)
      }
    }
    if (stale.length) {
      try {
        this.progress = { step: 'packages', done: 0, total: stale.length }
        const answers = await this.osv.query(stale)
        const fetchedAt = new Date(this.now())
        const rows = stale.map((q, i) => ({ ...q, vulns: JSON.stringify(answers[i] ?? []), fetchedAt }))
        for (const c of chunks(rows, 200)) {
          await db
            .insert(schema.osvPackage)
            .values(c)
            .onConflictDoUpdate({ target: [schema.osvPackage.ecosystem, schema.osvPackage.name, schema.osvPackage.version], set: { vulns: sql`excluded.vulns`, fetchedAt: sql`excluded.fetched_at` } })
          await yieldToLoop()
        }
        stale.forEach((q, i) => known.set(`${q.ecosystem}|${q.name}|${q.version}`, answers[i] ?? []))
        this.progress = { step: 'packages', done: stale.length, total: stale.length }
      } catch (e) {
        error = `Couldn't ask OSV.dev about the packages: ${e instanceof Error ? e.message : String(e)}`
      }
    }

    // the vulnerability records, fetched once and again only when OSV says they changed
    const refs = new Map<string, string>()
    for (const list of known.values()) for (const r of list) if (!isDuplicateAdvisory(r.id)) refs.set(r.id, r.modified)
    const infos = new Map<string, VulnInfo>()
    const missing: string[] = []
    for (const c of chunks([...refs.keys()], 500)) {
      const rows = await db.select().from(schema.osvVuln).where(inArray(schema.osvVuln.id, c))
      const have = new Set<string>()
      for (const r of rows) {
        const data = JSON.parse(r.data) as VulnInfo & { v?: number }
        // cached before CVEs were read from ids
        infos.set(r.id, { ...data, cves: cvesOf(data.cves, r.id) })
        if (r.modified === refs.get(r.id) && data.v === INFO_VERSION) have.add(r.id)
      }
      for (const id of c) if (!have.has(id)) missing.push(id)
      await yieldToLoop()
    }
    if (missing.length) {
      this.progress = { step: 'vulns', done: 0, total: missing.length }
      const failures: string[] = []
      await pool(missing, 8, async (id) => {
        try {
          const info = vulnInfo(await this.osv.vuln(id))
          const row = { id, modified: refs.get(id)!, data: JSON.stringify({ ...info, v: INFO_VERSION }), fetchedAt: new Date(this.now()) }
          await db.insert(schema.osvVuln).values(row).onConflictDoUpdate({ target: schema.osvVuln.id, set: row })
          infos.set(id, info)
        } catch (e) {
          failures.push(e instanceof Error ? e.message : String(e))
        }
        this.progress!.done++
      })
      if (failures.length && !error) error = `Couldn't fetch ${failures.length} of ${missing.length} vulnerability records from OSV.dev: ${failures[0]}`
    }

    // the vulnerabilities listed for a running kernel, which many minions have in common
    const listed = new Map<string, Set<string>>()
    const answer = (eco: string, p: Package) => {
      const k = `${eco}|${p.name}|${p.version}`
      const refs = known.get(k)
      if (refs && !listed.has(k)) listed.set(k, new Set(refs.flatMap((r) => (infos.has(r.id) ? [r.id] : []))))
      return listed.get(k)
    }

    // the latest version that anything is fixed in, for the packages that a running kernel comes from
    const newest = new Map<string, string | undefined>()
    const newestFix = (eco: string, name: string) => {
      const k = `${eco}|${name}`
      if (!newest.has(k)) newest.set(k, [...infos.values()].reduce<string | undefined>((max, { fixed: { [k]: v } }) => (v && (!max || compareVersions(eco, v, max) > 0) ? v : max), undefined))
      return newest.get(k)
    }

    let unchecked = 0
    const minions: MinionVulns[] = []
    for (const [n, { scan, inventory, error: scanError }] of inventories.entries()) {
      if (n % 50 === 49) await yieldToLoop()
      minions.push(matchMinion(scan, inventory, scanError))
    }
    function matchMinion(scan: ScanRef, inventory: Inventory | null, scanError: string | null): MinionVulns {
      const eco = inventory?.ecosystem ?? null
      const kernels = inventory && eco ? kernelsOf(inventory) : null
      const running = kernels && runningKernel(eco!, kernels.running, (p) => answer(eco!, p), (name) => newestFix(eco!, name))
      const base = {
        minion: scan.minion,
        jid: scan.jid,
        scannedAt: scan.startedAt,
        os: inventory ? `${inventory.os.id} ${inventory.os.versionId}`.trim() : null,
        ecosystem: eco,
        kernel: inventory?.kernel ?? null,
        kernelInstalled: kernels && kernels.running.length > 0,
        kernelChecked: running && running.checked,
        packages: inventory?.packages.length ?? 0,
      }
      if (!inventory) return { ...base, error: scanError, findings: [] }
      if (!eco) return { ...base, error: `OSV.dev has no vulnerability data for ${base.os || 'this OS'}`, findings: [] }
      const findings: Finding[] = []
      for (const p of inventory.packages) {
        const list = known.get(`${eco}|${p.name}|${p.version}`)
        if (!list) {
          unchecked++
          continue
        }
        const use = kernels?.of(p) ?? null
        for (const ref of list) {
          const vuln = infos.get(ref.id)
          if (!vuln) continue
          const kernel = use === 'other' ? (running!.settles(vuln) ? 'not-running' : 'unmatched') : use
          findings.push({ vuln, package: p.name, version: p.version, binaries: p.binaries, fixed: vuln.fixed[`${eco}|${p.name}`] ?? null, kernel, ubuntu: null, ubuntuAsOf: null })
        }
      }
      return { ...base, error: null, findings }
    }

    const report = { key, builtAt: new Date(this.now()), minions, error, unchecked, ubuntu: null }
    const statuses = this.ubuntu && (await this.ubuntuStatuses(report, new Map(inventories.map((i) => [i.scan.minion, i.inventory && codenameOf(i.inventory.os.version)]))))
    this.report = statuses?.report ?? report
    // both are made anew for this one, and would keep the one before in memory while this one is saved
    this.view = null
    this.tracked = null
    await this.save(this.report).catch((e) => console.warn('vulns: saving the report failed', e))
    // nothing waits for it: what's asked for the report gets this one, and a scheduled scan its summary
    statuses?.lookUp()
    return this.report
  }

  /** the lookup of Ubuntu's statuses, settled when none is running */
  lookup: Promise<void> = Promise.resolve()
  ubuntuProgress: { done: number; total: number } | null = null

  /**
   * Puts Ubuntu's own status on every finding without a fix, as far as it's known, and returns a
   * way to look up the rest: what's missing, or older than an answer of OSV.dev is trusted. `releases`
   * has each minion's codename.
   */
  private async ubuntuStatuses(report: VulnReport & { key: string }, releases: Map<string, string | null>) {
    const at = this.now()
    const isOld = (r: UbuntuRow) => at - +r.fetchedAt > this.packageTtlMs
    /** What to ask about a finding; null when it isn't one of these, or nothing tells its release or CVE. */
    const askFor = (m: MinionVulns, f: Finding) => {
      const [release, cve] = [releases.get(m.minion), cveOf(f.vuln)]
      return release && cve ? { cve, of: { release, package: f.package } } : null
    }
    const isUbuntu = (m: MinionVulns) => !!m.ecosystem?.startsWith('Ubuntu:')

    // one file per CVE, whatever releases and packages it's in
    const wanted = new Map<string, Map<string, UbuntuPackage>>()
    for (const [n, m] of report.minions.entries()) {
      if (n % 50 === 49) await yieldToLoop()
      if (!isUbuntu(m)) continue
      for (const f of m.findings) {
        const ask = f.fixed ? null : askFor(m, f)
        if (ask) wanted.set(ask.cve, (wanted.get(ask.cve) ?? new Map()).set(ubuntuKey(ask.cve, ask.of), ask.of))
      }
    }
    const read = async () => {
      const t = this.schema.ubuntuStatus
      const rows = new Map<string, UbuntuRow>()
      for (const c of chunks([...wanted.keys()], 500)) {
        for (const r of await this.db.select().from(t).where(inArray(t.cve, c))) rows.set(ubuntuKey(r.cve, r), r)
        await yieldToLoop()
      }
      return rows
    }
    const due = (rows: Map<string, UbuntuRow>) => [...wanted].flatMap(([cve, of]) => ([...of.keys()].some((k) => !rows.has(k) || isOld(rows.get(k)!)) ? [cve] : []))
    /**
     * Sets the statuses from these rows; what isn't there is unknown, and an old one says from when it is.
     * On the findings themselves: a kernel alone has thousands on each minion, and a second copy of a
     * fleet's doesn't fit in memory.
     */
    const setStatuses = async (minions: MinionVulns[], rows: Map<string, UbuntuRow>) => {
      for (const [n, m] of minions.entries()) {
        if (n % 50 === 49) await yieldToLoop()
        if (!isUbuntu(m)) continue
        for (const f of m.findings) {
          if (f.fixed) continue
          const ask = askFor(m, f)
          const row = ask && rows.get(ubuntuKey(ask.cve, ask.of))
          f.ubuntu = (row?.status ?? 'unknown') as UbuntuStatus
          f.ubuntuAsOf = row && f.ubuntu !== 'unknown' && isOld(row) ? row.fetchedAt : null
        }
      }
    }

    const known = await read()
    await setStatuses(report.minions, known)
    const missing = due(known).length
    const ubuntu: UbuntuLookup = { lookingUp: missing > 0, failed: 0, error: null }

    const lookUp = async () => {
      // null once a newer report took its place, whose lookup goes on from what this one wrote. The round
      // only asks for it: if it held on to the report, that would stay in memory next to the newer one
      const current = () => (this.report?.ubuntu === ubuntu ? this.report : null)
      if (!current()) return
      let rows: Map<string, UbuntuRow> | null = null
      let error: string | null = null
      try {
        rows = await read()
        error = await this.fetchStatuses(due(rows), wanted, rows, () => !current())
      } catch (e) {
        // the database, as a file that can't be read throws nothing here
        console.warn('vulns: keeping Ubuntu’s statuses failed', e)
        error = "the server couldn't store them"
      }
      this.ubuntuProgress = null
      const report = current()
      if (!report) return
      if (rows) await setStatuses(report.minions, rows)
      if (!current()) return
      // a new object, which get() goes by, from the same check of OSV.dev; only the saved row has a later time
      const done = { ...report, ubuntu: { lookingUp: false, failed: rows ? due(rows).length : missing, error } }
      this.report = done
      await this.save(done, new Date(Math.max(this.now(), +done.builtAt + 1))).catch((e) => console.warn('vulns: saving the report with Ubuntu’s statuses failed', e))
    }
    return {
      report: { ...report, ubuntu },
      /** One round at a time; the one before ends soon, as its report is no longer the latest. */
      lookUp: () => {
        if (missing) this.lookup = this.lookup.then(lookUp).catch((e) => console.warn('vulns: looking up Ubuntu’s statuses failed', e))
      },
    }
  }

  /**
   * Reads the files of these CVEs and writes each one's statuses to the table and `rows` as it comes.
   * Says why the first that couldn't be read couldn't, or what ended it.
   */
  private async fetchStatuses(cves: string[], wanted: Map<string, Map<string, UbuntuPackage>>, rows: Map<string, UbuntuRow>, over: () => boolean) {
    const t = this.schema.ubuntuStatus
    const ubuntu = this.ubuntu!
    const AT_ONCE = 8
    let error: string | null = null
    // Many sites let the server reach OSV.dev only, and a firewall that drops the rest has each request
    // wait for its timeout, for thousands of files. So when as many in a row fail as are sent at once,
    // or the other side says that it's too much (429), the rest waits for the next report.
    let failedInARow = 0
    let refused = false
    // The CVEs without a file, and whether the address has any. A few never have one, 12 of the 2,716 of an
    // Ubuntu kernel. But a hundred and not one file means that they aren't there, so the rest isn't asked for.
    const without: string[] = []
    let found = false
    const keep = async (now: UbuntuRow[]) => {
      await this.db
        .insert(t)
        .values(now)
        .onConflictDoUpdate({ target: [t.cve, t.release, t.package], set: { status: sql`excluded.status`, etag: sql`excluded.etag`, fetchedAt: sql`excluded.fetched_at` } })
      for (const r of now) rows.set(ubuntuKey(r.cve, r), r)
    }
    const progress = { done: 0, total: cves.length }
    this.ubuntuProgress = progress
    await pool(cves, AT_ONCE, async (cve) => {
      if (refused || failedInARow >= AT_ONCE || (!found && without.length >= 100) || over()) return
      const want = [...wanted.get(cve)!]
      const have = want.map(([k]) => rows.get(k))
      // "unchanged" only helps when that file's status is known for every release and package wanted now
      const etag = have.every((r) => r?.etag && r.etag === have[0]!.etag) ? have[0]!.etag : null
      let now: UbuntuRow[] = []
      try {
        const got = await ubuntu.file(cve, etag)
        failedInARow = 0
        if (got) {
          found = true
          const fetchedAt = new Date(this.now())
          now = want.map(([, of], i) => (got === 'unchanged' ? { ...have[i]!, fetchedAt } : { cve, ...of, status: ubuntuStatus(got.file, of.release, of.package), etag: got.etag, fetchedAt }))
        } else without.push(cve)
      } catch (e) {
        failedInARow++
        // it came, but something in it isn't as it should be
        const why = e instanceof UbuntuVexError ? e.message : `${ubuntu.host} sent a file about ${cve} that the server can't read`
        // what ended it says more than one that failed before
        if (e instanceof UbuntuVexError && e.refused) [refused, error] = [true, why]
        else error ??= why
      }
      if (now.length) await keep(now)
      progress.done++
      // a file is over a megabyte to parse
      await yieldToLoop()
    })
    // Ubuntu has nothing about those, unless the address has none of the files: then it's a wrong one, or
    // they moved, and that says nothing about a CVE
    if (found) {
      const fetchedAt = new Date(this.now())
      const none = without.flatMap((cve) => [...wanted.get(cve)!.values()].map((of) => ({ cve, ...of, status: 'unknown', etag: null, fetchedAt })))
      for (const c of chunks(none, 200)) {
        await keep(c)
        await yieldToLoop()
      }
    } else if (without.length) error ??= `no file found at ${ubuntu.host}`
    return error
  }
}

const SCANS_TTL_MS = 10_000
/** longer than a lookup of Ubuntu's statuses takes: the first one is about 150 MB for a kernel, which needs 170 kbit/s to be done by then */
const LOOKUP_MS = 2 * 3600_000

/**
 * The report as saved in the database: each vulnerability's details once, findings refer to them. One
 * minion at a time becomes text, as the rows of all their findings take more memory than the report.
 */
export function packReport(report: VulnReport): string {
  const vulns: Record<string, VulnInfo> = {}
  const row = (f: Finding) => {
    vulns[f.vuln.id] = f.vuln
    const { vuln: { id }, package: name, version, binaries, fixed, kernel, ubuntu, ubuntuAsOf } = f
    if (ubuntuAsOf) return [id, name, version, binaries, fixed, kernel, ubuntu, +ubuntuAsOf]
    return ubuntu ? [id, name, version, binaries, fixed, kernel, ubuntu] : [id, name, version, binaries, fixed, kernel]
  }
  let text = '{"minions":['
  for (const [n, { findings, ...m }] of report.minions.entries()) text += (n ? ',' : '') + JSON.stringify({ ...m, findings: findings.map(row) })
  const { builtAt, error, unchecked, ubuntu } = report
  return `${text}],${JSON.stringify({ builtAt, error, unchecked, ubuntu, vulns }).slice(1)}`
}

/** The saved report; without `statuses` it leaves out Ubuntu's, which the instance that saved it looked up. */
export function unpackReport(data: string, statuses = true): VulnReport {
  // what was saved before kernels were told apart has nothing about them, nor before there were statuses about those
  type Kernels = Partial<Pick<MinionVulns, 'kernel' | 'kernelInstalled' | 'kernelChecked'>>
  type PackedFinding = [id: string, pkg: string, version: string, binaries: string[], fixed: string | null, kernel?: KernelUse | null, ubuntu?: UbuntuStatus, ubuntuAsOf?: number]
  type PackedMinion = Omit<MinionVulns, 'findings' | 'scannedAt' | keyof Kernels> & Kernels & { scannedAt: string; findings: PackedFinding[] }
  type Packed = { builtAt: string; error: string | null; unchecked: number; ubuntu?: UbuntuLookup | null; vulns: Record<string, VulnInfo>; minions: PackedMinion[] }
  const p = JSON.parse(data) as Packed
  return {
    builtAt: new Date(p.builtAt),
    error: p.error,
    unchecked: p.unchecked,
    ubuntu: (statuses && p.ubuntu) || null,
    minions: p.minions.map((m) => ({
      ...m,
      kernel: m.kernel ?? null,
      kernelInstalled: m.kernelInstalled ?? null,
      kernelChecked: m.kernelChecked ?? null,
      scannedAt: new Date(m.scannedAt),
      findings: m.findings
        .filter(([id]) => p.vulns[id])
        .map(([id, pkg, version, binaries, fixed, kernel = null, ubuntu, asOf]) => ({ vuln: p.vulns[id], package: pkg, version, binaries, fixed, kernel, ubuntu: (statuses && ubuntu) || null, ubuntuAsOf: statuses && asOf ? new Date(asOf) : null })),
    })),
  }
}

/**
 * A minion's vulnerabilities by severity, how many have a fix to install, and how many are only in
 * kernels that aren't running; the rest have no fix yet.
 */
export function severityCounts(findings: Finding[]) {
  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>
  const seen = new Set<string>()
  // in any of the packages it's in, as the list of vulnerabilities counts it
  const fixable = new Set<string>()
  const elsewhere = new Set<string>()
  for (const f of findings) {
    if (actionable(f)) fixable.add(f.vuln.id)
    if (f.kernel !== 'not-running') elsewhere.add(f.vuln.id)
    if (seen.has(f.vuln.id)) continue
    seen.add(f.vuln.id)
    counts[f.vuln.severity]++
  }
  return { ...counts, fixable: fixable.size, inactive: seen.size - elsewhere.size }
}

/**
 * The distinct CVEs on these minions, and the findings. A finding is one vulnerability in one package
 * version on one minion, a row of the CSV export, so two installed kernels or two minions repeat a CVE.
 * An advisory can cover several CVEs; a record that names none counts as one, by its own id.
 */
export function findingTotals(minions: Pick<MinionVulns, 'findings'>[]) {
  const cves = new Set<string>()
  let findings = 0
  for (const m of minions) {
    findings += m.findings.length
    for (const { vuln } of m.findings) for (const id of vuln.cves.length ? vuln.cves : [vuln.id]) cves.add(id)
  }
  return { cves: cves.size, findings }
}

/** What a scheduled scan found on the minions that answered it: its notification and summary. */
export interface VulnScanSummary {
  scanned: number
  notCovered: number
  /** minions with a critical or high vulnerability */
  affected: number
  critical: number
  high: number
  /** critical and high vulnerabilities with a fixed version to install */
  fixable: number
  /** critical and high ones only in kernels that aren't running, which are in none of the above */
  inactive?: number
  noreturn: number
}

export function vulnScanSummary(report: VulnReport, jid: string, expected: number): VulnScanSummary {
  const mine = report.minions.filter((m) => m.jid === jid)
  const serious = new Map<string, { severity: Severity; fixable: boolean }>()
  const inactive = new Set<string>()
  let affected = 0
  for (const m of mine) {
    let hit = false
    for (const f of m.findings) {
      if (f.vuln.severity !== 'critical' && f.vuln.severity !== 'high') continue
      if (f.kernel === 'not-running') {
        inactive.add(f.vuln.id)
        continue
      }
      hit = true
      const prev = serious.get(f.vuln.id)
      serious.set(f.vuln.id, { severity: f.vuln.severity, fixable: !!prev?.fixable || actionable(f) })
    }
    if (hit) affected++
  }
  const all = [...serious.values()]
  return {
    scanned: mine.filter((m) => !m.error).length,
    notCovered: mine.filter((m) => m.error).length,
    affected,
    critical: all.filter((v) => v.severity === 'critical').length,
    high: all.filter((v) => v.severity === 'high').length,
    fixable: all.filter((v) => v.fixable).length,
    inactive: [...inactive].filter((id) => !serious.has(id)).length,
    noreturn: Math.max(0, expected - mine.length),
  }
}
