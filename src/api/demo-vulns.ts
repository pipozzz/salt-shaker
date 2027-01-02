import type { FindingRow } from '../lib/export'
import { actionable, kernelOfAll, type KernelUse } from '../lib/kernel'
import { ubuntuOfAll, type UbuntuStatus } from '../lib/ubuntu'
import { recordDemoAudit } from './demo-audit'
import type { FindingTotals, InstalledPackage, MinionPackages, PackageSearch, Severity, SeverityCounts, Vuln, VulnAccepted, VulnAcceptance, VulnAffected, VulnDay, VulnFinding, VulnFixes, VulnMinion, VulnStatus, VulnSummary } from './server'

/*
 * The demo's vulnerability report. The real one is built by the server from package inventories
 * and OSV.dev; here it's a fixed, made-up set (DEMO-… ids) over the demo minions.
 */

/** `kernel`: whether it's the kernel the minion runs; only for packages from a kernel's source */
type Hit = [minion: string, version: string, fixed: string | null, binaries: string[], kernel?: KernelUse]
interface DemoVuln extends Vuln {
  package: string
  hits: Hit[]
  /** what Ubuntu says about the package in a release that has no fix */
  ubuntu?: Record<string, UbuntuStatus>
}

const ubuntu24 = (v: string) => `${v}ubuntu0.24.04.1`
const noble = (abi: number) => [`linux-modules-6.8.0-${abi}-generic`, `linux-headers-6.8.0-${abi}-generic`]
const DEMO: DemoVuln[] = [
  {
    id: 'DEMO-2026-0101',
    cves: [],
    severity: 'critical',
    score: 9.8,
    summary: 'A crafted TLS handshake can overflow a heap buffer in the certificate parser and run code in the server process.',
    package: 'openssl',
    hits: [
      ['web-01', '3.0.13-0ubuntu3.4', '3.0.13-0ubuntu3.5', ['libssl3t64', 'openssl']],
      ['web-02', '3.0.13-0ubuntu3.4', '3.0.13-0ubuntu3.5', ['libssl3t64', 'openssl']],
      ['db-01', '3.0.15-1~deb12u1', '3.0.16-1~deb12u1', ['libssl3', 'openssl']],
    ],
  },
  {
    id: 'DEMO-2026-0144',
    cves: [],
    severity: 'high',
    score: 8.1,
    summary: 'Request smuggling through malformed chunked encoding when nginx proxies to an HTTP/1.1 upstream.',
    package: 'nginx',
    hits: [
      ['web-01', '1.24.0-2ubuntu7', '1.24.0-2ubuntu7.1', ['nginx', 'nginx-common']],
      ['web-02', '1.24.0-2ubuntu7.1', null, ['nginx', 'nginx-common']],
    ],
    ubuntu: { 'ubuntu 24.04': 'needs-triage' },
  },
  {
    id: 'DEMO-2026-0187',
    cves: [],
    severity: 'high',
    score: 7.8,
    summary: 'A local user can gain root through a race in the sudoedit temporary file handling.',
    package: 'sudo',
    hits: [
      ['web-01', ubuntu24('1.9.15p5-3'), ubuntu24('1.9.15p5-3.1'), ['sudo']],
      ['web-02', ubuntu24('1.9.15p5-3'), ubuntu24('1.9.15p5-3.1'), ['sudo']],
      ['worker-01', '1.9.9-1ubuntu2.4', '1.9.9-1ubuntu2.5', ['sudo']],
      ['mon-01', '1.9.5p2-10.el9_3', '1.9.5p2-10.el9_5', ['sudo']],
    ],
  },
  {
    // in the kernel web-01 upgraded from, and fixed in the one it runs
    id: 'DEMO-2026-0198',
    cves: [],
    severity: 'high',
    score: 7.0,
    summary: 'A local user can read kernel memory through a missing bounds check in the io_uring ring setup.',
    package: 'linux',
    hits: [['web-01', '6.8.0-45.45', '6.8.0-48.48', noble(45), 'not-running']],
  },
  {
    id: 'DEMO-2026-0211',
    cves: [],
    severity: 'high',
    score: 7.8,
    summary: 'A local user can gain root through an out-of-bounds write in the kernel’s network packet scheduler.',
    package: 'linux',
    hits: [
      ['web-01', '6.8.0-45.45', null, noble(45), 'not-running'],
      ['web-01', '6.8.0-48.48', null, noble(48), 'running'],
      ['web-02', '6.8.0-48.48', null, noble(48), 'running'],
      // it runs a kernel from another source; from this one it only has the libc headers
      ['worker-01', '5.15.0-126.136', null, ['linux-libc-dev'], 'not-a-kernel'],
    ],
    ubuntu: { 'ubuntu 24.04': 'pending', 'ubuntu 22.04': 'pending' },
  },
  {
    id: 'DEMO-2026-0219',
    cves: [],
    severity: 'medium',
    score: 5.5,
    summary: 'A local user can crash the kernel through a use-after-free in the netfilter connection tracker.',
    package: 'kernel',
    hits: [['mon-01', '5.14.0-503.11.1.el9_5', '5.14.0-503.15.1.el9_5', ['kernel', 'kernel-core'], 'running']],
  },
  {
    id: 'DEMO-2026-0203',
    cves: [],
    severity: 'medium',
    score: 6.5,
    summary: 'A malicious server can make libcurl leak credentials to another host after a redirect.',
    package: 'curl',
    hits: [
      ['db-01', '7.88.1-10+deb12u8', '7.88.1-10+deb12u9', ['curl', 'libcurl4']],
      ['cache-01', '7.88.1-10+deb12u8', '7.88.1-10+deb12u9', ['curl', 'libcurl4']],
      ['worker-01', '7.81.0-1ubuntu1.18', null, ['curl', 'libcurl4']],
    ],
    ubuntu: { 'ubuntu 22.04': 'needed' },
  },
  {
    id: 'DEMO-2026-0230',
    cves: [],
    severity: 'medium',
    score: 5.3,
    summary: 'Authenticated users can read other roles’ statistics through an unchecked view in PostgreSQL.',
    package: 'postgresql-15',
    hits: [['db-01', '15.8-0+deb12u1', '15.10-0+deb12u1', ['postgresql-15', 'postgresql-client-15']]],
  },
  {
    id: 'DEMO-2025-0912',
    cves: [],
    severity: 'low',
    score: 3.3,
    summary: 'tar can follow a symlink outside the target directory when extracting with --keep-directory-symlink.',
    package: 'tar',
    hits: ['web-01', 'web-02', 'db-01', 'cache-01', 'worker-01'].map((m): Hit => [m, '1.35+dfsg-3', null, ['tar']]),
    ubuntu: { 'ubuntu 24.04': 'deferred', 'ubuntu 22.04': 'ignored' },
  },
  {
    id: 'DEMO-2025-0977',
    cves: [],
    severity: 'unknown',
    score: null,
    summary: 'Not yet rated: a crafted regular expression can make grep use excessive memory.',
    package: 'grep',
    hits: [['mon-01', '3.6-5.el9', null, ['grep']]],
  },
]

/**
 * `kernel`: what uname -r said; the Debian ones are like a scan from before it was asked. `unchecked`:
 * the package that provides it is one OSV.dev has no records for
 */
const SCANNED: Record<string, { os: string; ecosystem: string; packages: number; hoursAgo: number; kernel?: string; unchecked?: true }> = {
  'web-01': { os: 'ubuntu 24.04', ecosystem: 'Ubuntu:24.04:LTS', packages: 612, hoursAgo: 3, kernel: '6.8.0-48-generic' },
  'web-02': { os: 'ubuntu 24.04', ecosystem: 'Ubuntu:24.04:LTS', packages: 609, hoursAgo: 3, kernel: '6.8.0-48-generic' },
  'db-01': { os: 'debian 12', ecosystem: 'Debian:12', packages: 488, hoursAgo: 3 },
  'cache-01': { os: 'debian 12', ecosystem: 'Debian:12', packages: 402, hoursAgo: 51 },
  'mon-01': { os: 'rocky 9.4', ecosystem: 'Rocky Linux:9', packages: 431, hoursAgo: 3, kernel: '5.14.0-503.11.1.el9_5.x86_64' },
  'worker-01': { os: 'ubuntu 22.04', ecosystem: 'Ubuntu:22.04:LTS', packages: 655, hoursAgo: 3, kernel: '6.8.0-48-generic', unchecked: true },
}

// what provides a kernel without a vulnerability above: signed images, whose source OSV.dev has no
// records for, and worker-01's kernel
const KERNELS: Array<[minion: string, name: string, version: string, binaries: string[], kernel: KernelUse]> = [
  ['web-01', 'linux-signed', '6.8.0-45.45', ['linux-image-6.8.0-45-generic'], 'not-running'],
  ['web-01', 'linux-signed', '6.8.0-48.48', ['linux-image-6.8.0-48-generic'], 'running'],
  ['web-02', 'linux-signed', '6.8.0-48.48', ['linux-image-6.8.0-48-generic'], 'running'],
  ['worker-01', 'linux-hwe-6.8', '6.8.0-48.48~22.04.1', ['linux-modules-6.8.0-48-generic'], 'running'],
]

// packages every demo minion has, besides the vulnerable ones above: [name, Debian/Ubuntu version, RPM version]
const COMMON: Array<[string, string, string, string[]]> = [
  ['bash', '5.2.21-2ubuntu4', '5.1.8-9.el9', ['bash']],
  ['coreutils', '9.4-3ubuntu6', '8.32-35.el9', ['coreutils']],
  ['openssh', '1:9.6p1-3ubuntu13.5', '8.7p1-43.el9', ['openssh-client', 'openssh-server']],
  ['python3.12', '3.12.3-1ubuntu0.3', '3.9.19-8.el9', ['python3.12', 'libpython3.12-minimal']],
  ['systemd', '255.4-1ubuntu8.4', '252-46.el9', ['systemd', 'libsystemd0']],
  ['zlib', '1:1.3.dfsg-3.1ubuntu2.1', '1.2.11-40.el9', ['zlib1g']],
]

const LEVELS: Severity[] = ['critical', 'high', 'medium', 'low', 'unknown']
const RANK = Object.fromEntries(LEVELS.map((s, i) => [s, i])) as Record<Severity, number>
/** the server's default FIX_DEADLINE_DAYS */
const DEADLINES: Partial<Record<Severity, number>> = { critical: 7, high: 30 }
const DAY = 86400_000
// days since each fix came out, by `id|minion`: the openssl fix is overdue on the web servers and
// due soon on db-01, the sudo one overdue on mon-01; the rest came out two days ago
const FIX_SINCE: Record<string, number> = {
  'DEMO-2026-0101|web-01': 9,
  'DEMO-2026-0101|web-02': 9,
  'DEMO-2026-0101|db-01': 5,
  'DEMO-2026-0144|web-01': 12,
  'DEMO-2026-0187|web-01': 20,
  'DEMO-2026-0187|web-02': 20,
  'DEMO-2026-0187|worker-01': 20,
  'DEMO-2026-0187|mon-01': 33,
}
/** The fix deadline of a finding; none without a fix, in a kernel that isn't running, or once it's accepted. */
function dueAt(v: DemoVuln, [minion, , fixed, , kernel]: Hit): string | null {
  const days = DEADLINES[v.severity]
  if (!actionable({ fixed, kernel }) || !days || accepted.has(v.id)) return null
  return new Date(Date.now() - (FIX_SINCE[`${v.id}|${minion}`] ?? 2) * DAY + days * DAY).toISOString()
}
const fixable = ([, , fixed, , kernel]: Hit) => actionable({ fixed, kernel })
/** a minion can have a vulnerability more than once, in several of its kernels */
const minionsOf = (hits: Hit[]) => new Set(hits.map((h) => h[0])).size
const isOverdue = (at: string | null) => !!at && Date.parse(at) <= Date.now()
const isDueSoon = (at: string | null) => !!at && Date.parse(at) > Date.now() && Date.parse(at) - Date.now() <= 3 * DAY

const status = (): VulnStatus => ({ updating: false, progress: null, builtAt: new Date(Date.now() - 2 * 60_000).toISOString(), error: null, unchecked: 0, ubuntu: { lookingUp: false, progress: null, failed: 0, error: null }, deadlines: DEADLINES })
const fields = ({ id, cves, severity, score, summary }: Vuln): Vuln => ({ id, cves, severity, score, summary })

/** As the server counts them, from one entry per hit; the demo's entries name no CVE, so each counts by its own id. */
const totals = (hits: Vuln[]): FindingTotals => ({ cves: new Set(hits.flatMap((v) => (v.cves.length ? v.cves : [v.id]))).size, findings: hits.length })

function minionRow(minion: string): VulnMinion {
  const s = SCANNED[minion]
  const counts = Object.fromEntries([...LEVELS, 'fixable', 'inactive'].map((k) => [k, 0])) as SeverityCounts
  let overdue = 0
  let dueSoon = 0
  for (const v of visible()) {
    const hits = v.hits.filter((h) => h[0] === minion)
    if (!hits.length) continue
    counts[v.severity]++
    if (hits.some(fixable)) counts.fixable++
    if (hits.every((h) => h[4] === 'not-running')) counts.inactive++
    const due = hits.map((h) => dueAt(v, h)).find(Boolean) ?? null
    if (isOverdue(due)) overdue++
    if (isDueSoon(due)) dueSoon++
  }
  return { minion, jid: '20261109080000000000', scannedAt: new Date(Date.now() - s.hoursAgo * 3600_000).toISOString(), os: s.os, ecosystem: s.ecosystem, kernel: s.kernel ?? null, kernelInstalled: s.kernel ? true : null, kernelChecked: s.kernel ? !s.unchecked : null, packages: s.packages, error: null, counts, ...totals(visible().flatMap((v) => v.hits.filter((h) => h[0] === minion).map(() => v))), overdue, dueSoon }
}

/** Ubuntu's own status of a hit without a fix on one of its releases. */
const ubuntuStatus = (v: DemoVuln, [minion, , fixed]: Hit): UbuntuStatus | null => (!fixed && SCANNED[minion].os.startsWith('ubuntu') ? (v.ubuntu?.[SCANNED[minion].os] ?? 'unknown') : null)
/** What a hit says about the package on its minion. */
const finding = (v: DemoVuln, h: Hit) => ({ package: v.package, version: h[1], binaries: h[3], fixed: h[2], kernel: h[4] ?? null, ubuntu: ubuntuStatus(v, h), ubuntuAsOf: null, dueAt: dueAt(v, h) })

/** accepted in this browser session; the demo forgets them on reload */
const accepted = new Map<string, VulnAcceptance>()
const visible = () => DEMO.filter((v) => !accepted.has(v.id))

const delay = <T>(v: T) => new Promise<T>((r) => setTimeout(() => r(v), 150))

export const demoVulns = {
  report: () => {
    const list: VulnSummary[] = visible().map((v) => {
      const dues = v.hits.map((h) => dueAt(v, h)).filter((d): d is string => !!d)
      return { ...fields(v), packages: [v.package], kernel: kernelOfAll(v.hits.map((h) => h[4] ?? null)), minions: minionsOf(v.hits), fixable: minionsOf(v.hits.filter(fixable)), ubuntu: ubuntuOfAll(v.hits.map((h) => ({ ubuntu: ubuntuStatus(v, h), ubuntuAsOf: null }))).ubuntu, ubuntuAsOf: null, dueAt: dues.sort()[0] ?? null, overdue: dues.filter(isOverdue).length }
    })
    list.sort((a, b) => RANK[a.severity] - RANK[b.severity] || b.minions - a.minions)
    const acc: VulnAccepted[] = [...accepted].map(([id, a]) => {
      const v = DEMO.find((x) => x.id === id)!
      return { id, vuln: fields(v), packages: [v.package], minions: minionsOf(v.hits), ...a }
    })
    return delay({ ...status(), totals: totals(visible().flatMap((v) => v.hits.map(() => v))), minions: Object.keys(SCANNED).sort().map(minionRow), vulns: list, accepted: acc })
  },
  minions: () => delay({ ...status(), minions: Object.keys(SCANNED).sort().map(minionRow) }),
  minion: (id: string) => {
    if (!SCANNED[id]) return Promise.reject(new Error('This minion has no inventory yet'))
    const findings: VulnFinding[] = visible().flatMap((v) => v.hits.filter((h) => h[0] === id).map((h) => ({ ...fields(v), ...finding(v, h) })))
    return delay({ ...status(), minion: minionRow(id), findings })
  },
  /** every finding, for the CSV export */
  findings: (): FindingRow[] =>
    visible().flatMap((v) => v.hits.map((h) => ({ minion: h[0], os: SCANNED[h[0]].os, scannedAt: minionRow(h[0]).scannedAt, ...fields(v), ...finding(v, h) }))).sort(
      (a, b) => a.minion.localeCompare(b.minion) || RANK[a.severity] - RANK[b.severity],
    ),
  byId: (id: string) => {
    const v = DEMO.find((x) => x.id === id)
    if (!v) return Promise.reject(new Error('Not found on any minion'))
    const minions: VulnAffected[] = v.hits.map((h) => ({ minion: h[0], ...finding(v, h) }))
    return delay({ ...status(), vuln: fields(v), minions, acceptance: accepted.get(id) ?? null })
  },
  fixes: (_wait = 0) => {
    const out: VulnFixes = {}
    for (const v of visible()) {
      for (const [minion, , fixed, binaries, kernel] of v.hits) {
        if (!fixed || !actionable({ fixed, kernel })) continue
        const e = (out[minion] ??= { ecosystem: SCANNED[minion].ecosystem, packages: {} })
        for (const b of binaries) (e.packages[b] ??= []).push({ id: v.id, severity: v.severity, fixed })
      }
    }
    return delay({ ...status(), minions: out })
  },
  minionPackages: (id: string) => {
    const s = SCANNED[id]
    if (!s) return Promise.reject(new Error('This minion has no inventory yet'))
    const rpm = s.ecosystem.startsWith('Rocky')
    const rows = new Map<string, MinionPackages['packages'][number]>()
    for (const v of visible()) {
      for (const h of v.hits) {
        const [m, version, , binaries, kernel = null] = h
        if (m !== id) continue
        // a package can be installed in several versions, as kernels are
        const key = `${v.package}|${version}`
        const r = rows.get(key) ?? { name: v.package, version, binaries, kernel, vulns: 0, fixable: 0, worst: null }
        r.vulns++
        if (fixable(h)) r.fixable++
        if (!r.worst || RANK[v.severity] < RANK[r.worst]) r.worst = v.severity
        rows.set(key, r)
      }
    }
    for (const [m, name, version, binaries, kernel] of KERNELS) if (m === id) rows.set(`${name}|${version}`, { name, version, binaries, kernel, vulns: 0, fixable: 0, worst: null })
    for (const [name, deb, rpmVersion, binaries] of COMMON) rows.set(name, { name, version: rpm ? rpmVersion : deb, binaries: rpm ? [name] : binaries, kernel: null, vulns: 0, fixable: 0, worst: null })
    return delay<MinionPackages>({ updating: false, minion: id, os: s.os, kernelChecked: s.kernel ? !s.unchecked : null, scannedAt: minionRow(id).scannedAt, packages: [...rows.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)) })
  },
  packages: (q: string) => {
    const needle = q.toLowerCase()
    const groups = new Map<string, InstalledPackage>()
    const add = (minion: string, name: string, version: string, binaries: string[]) => {
      if (!name.toLowerCase().includes(needle) && !binaries.some((b) => b.toLowerCase().includes(needle))) return
      const s = SCANNED[minion]
      const g = groups.get(`${s.ecosystem}|${name}|${version}`) ?? { name, version, ecosystem: s.ecosystem, os: s.os, binaries, minions: [] }
      if (!g.minions.includes(minion)) g.minions.push(minion)
      groups.set(`${s.ecosystem}|${name}|${version}`, g)
    }
    for (const minion of Object.keys(SCANNED).sort()) {
      const rpm = SCANNED[minion].ecosystem.startsWith('Rocky')
      for (const v of DEMO) for (const [m, version, , binaries] of v.hits) if (m === minion) add(minion, v.package, version, binaries)
      for (const [m, name, version, binaries] of KERNELS) if (m === minion) add(minion, name, version, binaries)
      for (const [name, deb, rpmVersion, binaries] of COMMON) add(minion, name, rpm ? rpmVersion : deb, rpm ? [name] : binaries)
    }
    const list = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name) || (a.os ?? '').localeCompare(b.os ?? '') || b.version.localeCompare(a.version))
    return delay<PackageSearch>({ updating: false, total: list.length, minions: new Set(list.flatMap((g) => g.minions)).size, packages: list.slice(0, 200) })
  },
  trend: (days = 90) => delay({ days: demoTrendDays(days) }),
  // the demo's schedules import this module, so they're loaded when asked
  scheduled: async () => {
    const { demoAutomation } = await import('./demo-automation')
    const { schedules } = await demoAutomation.schedules()
    return { scheduled: schedules.some((s) => s.kind === 'vulns' && s.enabled) }
  },
  accept: (id: string, note: string, days: number | null) => {
    const at = new Date()
    const a = { note, acceptedBy: 'demo', acceptedAt: at.toISOString(), expiresAt: days ? new Date(+at + days * 86400_000).toISOString() : null }
    accepted.set(id, a)
    recordDemoAudit({ username: 'demo', role: 'operator', client: 'console', fun: 'vulns.accept', target: id, args: JSON.stringify({ note, days }), outcome: 'ok' })
    return delay({ accepted: { id, ...a } })
  },
  unaccept: (id: string) => {
    if (accepted.delete(id)) recordDemoAudit({ username: 'demo', role: 'operator', client: 'console', fun: 'vulns.unaccept', target: id, outcome: 'ok' })
    return delay({ ok: true as const })
  },
}

/** a made-up history ending in today's demo totals: a bad month, then patching catches up */
export function demoTrendDays(days = 90): VulnDay[] {
  const today = DEMO.reduce((t, v) => ({ ...t, [v.severity]: t[v.severity] + 1, fixable: t.fixable + (v.hits.some(fixable) ? 1 : 0) }), { critical: 0, high: 0, medium: 0, low: 0, unknown: 0, fixable: 0 } as Record<Severity | 'fixable', number>)
  const n = Math.min(days, 60)
  const out: VulnDay[] = []
  for (let i = n - 1; i >= 0; i--) {
    // a wave of advisories three to five weeks ago, fixed over the following days
    const wave = i > 35 ? 0 : i > 22 ? Math.round((35 - i) / 3) : Math.max(0, Math.round((i - 8) / 3))
    out.push({
      day: new Date(Date.now() - i * 86400_000).toISOString().slice(0, 10),
      critical: today.critical + (wave > 2 ? 1 : 0),
      high: today.high + Math.ceil(wave / 2),
      medium: today.medium + wave,
      low: today.low,
      unknown: today.unknown,
      fixable: today.fixable + Math.ceil(wave * 0.8),
      minions: 6,
      affected: 6,
    })
  }
  return out
}
