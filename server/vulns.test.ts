import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { release } from 'node:os'
import { afterEach, describe, expect, it } from 'vitest'
import { INVENTORY_KWARG, INVENTORY_SCRIPT } from '../src/lib/inventory'
import type { KernelUse } from '../src/lib/kernel'
import { vulnRoutes } from './routes/vulns'
import { deadlineMessages, vulnMessage } from './summaries'
import { openTestDatabase, testDialects } from './testdb'
import type { Env } from './types'
import { cvss3Score, ecosystemFor, findingTotals, OsvClient, parseFixDeadlines, parseInventory, severityCounts, VulnService, vulnInfo, vulnScanSummary, type FixDeadlines, type VulnReport } from './vulns'

const NOW = Date.UTC(2026, 10, 1, 11)

const inventory = (os: string, ...pkgs: string[]) => [`os\t${os}`, ...pkgs.map((p) => `pkg\t${p}`), ''].join('\n')

describe('parseInventory', () => {
  it('reads the OS and merges binary packages built from the same source', () => {
    const inv = parseInventory(inventory('debian\t12\t12 (bookworm)', 'openssl\t3.0.11-1~deb12u2\tlibssl3', 'openssl\t3.0.11-1~deb12u2\topenssl', 'bash\t5.2.15-2+b2\tbash'))
    expect(inv).toEqual({
      os: { id: 'debian', versionId: '12', version: '12 (bookworm)' },
      ecosystem: 'Debian:12',
      kernel: null,
      packages: [
        { name: 'openssl', version: '3.0.11-1~deb12u2', binaries: ['libssl3', 'openssl'] },
        { name: 'bash', version: '5.2.15-2+b2', binaries: ['bash'] },
      ],
    })
  })

  it('reads the running kernel, which scans from before do not have', () => {
    const kernel = (...lines: string[]) => parseInventory(['os\tdebian\t12\t12 (bookworm)', ...lines, 'pkg\tbash\t5.2.15-2+b2\tbash', ''].join('\n'))!.kernel
    expect(kernel('kernel\t6.1.0-61-amd64')).toBe('6.1.0-61-amd64')
    expect(kernel('kernel\t6.1.0-61-amd64\r')).toBe('6.1.0-61-amd64')
    expect(kernel()).toBeNull()
    // a minion without uname
    expect(kernel('kernel\t')).toBeNull()
  })

  it('understands what the script prints here', () => {
    expect(() => execFileSync('sh', ['-n'], { input: INVENTORY_SCRIPT })).not.toThrow()
    expect(parseInventory(execFileSync('sh', { input: INVENTORY_SCRIPT, encoding: 'utf8', maxBuffer: 64 << 20 }))?.kernel).toBe(release())
  })

  it('rejects anything that is not the script output', () => {
    expect(parseInventory("'cmd.run' is not available.")).toBeNull()
    expect(parseInventory({ error: true })).toBeNull()
  })
})

describe('ecosystemFor', () => {
  it('names the OSV ecosystem of supported releases', () => {
    expect(ecosystemFor('debian', '12')).toBe('Debian:12')
    expect(ecosystemFor('ubuntu', '24.04', '24.04.1 LTS (Noble Numbat)')).toBe('Ubuntu:24.04:LTS')
    expect(ecosystemFor('ubuntu', '24.10', '24.10 (Oracular Oriole)')).toBe('Ubuntu:24.10')
    expect(ecosystemFor('almalinux', '9.4')).toBe('AlmaLinux:9')
    expect(ecosystemFor('rocky', '9.3')).toBe('Rocky Linux:9')
    expect(ecosystemFor('alpine', '3.20.10')).toBe('Alpine:v3.20')
  })

  it('has nothing for other systems or rolling releases', () => {
    expect(ecosystemFor('debian', '')).toBeNull()
    expect(ecosystemFor('rhel', '9.4')).toBeNull()
    expect(ecosystemFor('arch', '')).toBeNull()
  })
})

describe('cvss3Score', () => {
  it('computes base scores', () => {
    expect(cvss3Score('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H')).toBe(9.8)
    expect(cvss3Score('CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:N/A:H')).toBe(5.9)
    expect(cvss3Score('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:C/C:H/I:H/A:H')).toBe(10)
    expect(cvss3Score('CVSS:3.1/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:H/A:H')).toBe(7.8)
    expect(cvss3Score('CVSS:3.0/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N')).toBe(6.1)
    expect(cvss3Score('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N')).toBe(0)
  })

  it('ignores other versions and broken vectors', () => {
    expect(cvss3Score('CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N')).toBeNull()
    expect(cvss3Score('CVSS:3.1/AV:X')).toBeNull()
  })
})

describe('parseFixDeadlines', () => {
  it('takes days by severity, critical 7 and high 30 unless set, or off', () => {
    expect(parseFixDeadlines(undefined)).toEqual({ critical: 7, high: 30 })
    expect(parseFixDeadlines(' Critical:3, high=14 ,medium:90')).toEqual({ critical: 3, high: 14, medium: 90 })
    expect(parseFixDeadlines('off')).toEqual({})
    expect(parseFixDeadlines('')).toEqual({})
    expect(() => parseFixDeadlines('critical:0')).toThrow(/FIX_DEADLINE_DAYS: "critical:0"/)
    expect(() => parseFixDeadlines('urgent:7')).toThrow(/isn't severity:days/)
    expect(() => parseFixDeadlines('7')).toThrow()
  })
})

describe('deadlineMessages', () => {
  it('says what is due soon and what is overdue, per vulnerability, earliest first', () => {
    const d = (vulnId: string, minion: string, day: number, severity = 'critical', pkg = 'openssl') => ({ vulnId, severity, package: pkg, minion, dueAt: new Date(Date.UTC(2026, 11, day)) })
    expect(deadlineMessages([d('CVE-1', 'web-02', 5), d('CVE-1', 'web-01', 4)], [])).toEqual([
      { title: 'Fix for CVE-1 is due within 3 days on 2 minions', lines: ['CVE-1 (critical, openssl) on web-01, web-02: due 2026-12-04', 'Upgrade the packages, or accept the risk to stop the clock.'], severity: 'warning', path: '/vulnerabilities?due=soon' },
    ])
    const [overdue] = deadlineMessages([], [d('CVE-2', 'db', 3, 'medium', 'curl'), d('CVE-1', 'web-01', 1, 'high', 'sudo')])
    expect(overdue).toEqual({
      title: '2 vulnerabilities past their fix deadline',
      lines: ['CVE-1 (high, sudo) on web-01: was due 2026-12-01', 'CVE-2 (medium, curl) on db: was due 2026-12-03'],
      severity: 'error',
      path: '/vulnerabilities?due=overdue',
    })
    expect(deadlineMessages([], [d('CVE-2', 'db', 3, 'medium')])[0].severity).toBe('warning')
    expect(deadlineMessages([], [])).toEqual([])
  })
})

describe('vulnInfo', () => {
  it("prefers the distribution's rating, then CVSS, and keeps fixed versions", () => {
    const ubuntu = vulnInfo({
      id: 'UBUNTU-CVE-2024-2511',
      details: 'Issue summary: Some non-default TLS server configurations can cause unbounded memory growth',
      upstream: ['CVE-2024-2511'],
      severity: [
        { type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:N/A:H' },
        { type: 'Ubuntu', score: 'low' },
      ],
      affected: [{ package: { name: 'openssl', ecosystem: 'Ubuntu:24.04:LTS' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '3.0.13-0ubuntu3.2' }] }] }],
    })
    expect(ubuntu).toEqual({
      id: 'UBUNTU-CVE-2024-2511',
      summary: 'Some non-default TLS server configurations can cause unbounded memory growth',
      cves: ['CVE-2024-2511'],
      severity: 'low',
      score: 5.9,
      fixed: { 'Ubuntu:24.04:LTS|openssl': '3.0.13-0ubuntu3.2' },
    })
    expect(vulnInfo({ id: 'ALSA-2024:6783', summary: 'Important: openssl security update', upstream: ['CVE-2024-6119'] }).severity).toBe('high')
    expect(vulnInfo({ id: 'DEBIAN-CVE-1', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }] }).severity).toBe('critical')
    expect(vulnInfo({ id: 'DEBIAN-CVE-2', affected: [{ ecosystem_specific: { urgency: 'unimportant' } }] }).severity).toBe('low')
    // Debian's urgency wins over the CVSS score; "not yet assigned" doesn't count
    const disputed = { type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }
    expect(vulnInfo({ id: 'DEBIAN-CVE-3', severity: [disputed], affected: [{ ecosystem_specific: { urgency: 'unimportant' } }] })).toMatchObject({ severity: 'low', score: 9.8 })
    expect(vulnInfo({ id: 'DEBIAN-CVE-4', severity: [disputed], affected: [{ ecosystem_specific: { urgency: 'not yet assigned' } }] }).severity).toBe('critical')
    expect(vulnInfo({ id: 'X-1' }).severity).toBe('unknown')
  })

  it('takes the CVE from the id when the record names none', () => {
    const cves = (r: Partial<Parameters<typeof vulnInfo>[0]>) => vulnInfo({ id: 'UBUNTU-CVE-2024-2511', ...r }).cves
    expect(cves({})).toEqual(['CVE-2024-2511'])
    expect(cves({ id: 'DEBIAN-CVE-2024-1' })).toEqual(['CVE-2024-1'])
    expect(cves({ id: 'CVE-2024-2511' })).toEqual(['CVE-2024-2511'])
    // only then: what the record says comes first
    expect(cves({ upstream: ['CVE-2024-9999'] })).toEqual(['CVE-2024-9999'])
    expect(cves({ aliases: ['CVE-2024-9998', 'GHSA-aaaa-bbbb-cccc'] })).toEqual(['CVE-2024-9998'])
    // an advisory's own number isn't a CVE
    expect(cves({ id: 'ALSA-2024:6783' })).toEqual([])
    expect(cves({ id: 'DEBIAN-CVE-X' })).toEqual([])
  })
})

describe('severityCounts', () => {
  const vuln = { id: 'CVE-1', summary: '', cves: [], severity: 'high' as const, score: null, fixed: {} }
  const inPackage = (name: string, fixed: string | null, kernel: KernelUse | null = null) => ({ vuln, package: name, version: '1', binaries: [name], fixed, kernel })

  it('counts a vulnerability once, with a fix when any of the packages it is in has one', () => {
    expect(severityCounts([inPackage('binutils', null), inPackage('gdb', '2')])).toMatchObject({ high: 1, fixable: 1 })
    expect(severityCounts([inPackage('gdb', '2'), inPackage('binutils', null)])).toMatchObject({ high: 1, fixable: 1 })
  })

  it('counts the ones that are only in kernels that are not running apart', () => {
    const counts = (...findings: ReturnType<typeof inPackage>[]) => {
      const { high, fixable, inactive } = severityCounts(findings)
      return { high, fixable, inactive }
    }
    expect(counts(inPackage('linux', '2', 'not-running'), inPackage('linux-hwe-7.3', null, 'not-running'))).toEqual({ high: 1, fixable: 0, inactive: 1 })
    // in the running one too: with a fix, and without
    expect(counts(inPackage('linux', '2', 'not-running'), inPackage('linux', '2', 'running'))).toEqual({ high: 1, fixable: 1, inactive: 0 })
    expect(counts(inPackage('linux', '2', 'not-running'), inPackage('linux-hwe-7.3', null, 'running'))).toEqual({ high: 1, fixable: 0, inactive: 0 })
    // headers and libc headers are upgraded like any package, and where nothing tells which kernel runs, all count
    expect(counts(inPackage('linux', '2', 'not-a-kernel'))).toEqual({ high: 1, fixable: 1, inactive: 0 })
    expect(counts(inPackage('linux', '2', 'unmatched'))).toEqual({ high: 1, fixable: 1, inactive: 0 })
  })
})

describe('vulnScanSummary', () => {
  const report = (...kernels: (KernelUse | null)[]) => ({
    builtAt: new Date(NOW),
    error: null,
    unchecked: 0,
    minions: kernels.map((kernel, i) => ({
      minion: `web-${i}`, jid: '1', scannedAt: new Date(NOW), os: 'ubuntu 26.04', ecosystem: 'Ubuntu:26.04:LTS', kernel: null, kernelInstalled: null, kernelChecked: null, packages: 1, error: null,
      findings: [{ vuln: { id: 'CVE-1', summary: '', cves: [], severity: 'critical' as const, score: null, fixed: {} }, package: 'linux', version: '1', binaries: [], fixed: '2', kernel }],
    })),
  })

  it('counts the ones only on kernels that are not running apart', () => {
    expect(vulnScanSummary(report('not-running'), '1', 1)).toEqual({ scanned: 1, notCovered: 0, affected: 0, critical: 0, high: 0, fixable: 0, inactive: 1, noreturn: 0 })
    // one that is also where it counts is counted there, and only on the minion that has it there
    for (const kernels of [['not-running', 'running'], ['running', 'not-running'], ['unmatched', 'not-running'], [null, 'not-running']] as const)
      expect(vulnScanSummary(report(...kernels), '1', 2), String(kernels)).toMatchObject({ affected: 1, critical: 1, fixable: 1, inactive: 0 })
  })

  it('names them in the message, which goes by the others', () => {
    const message = (found: object) => vulnMessage('nightly', '*', { scanned: 2, notCovered: 0, affected: 0, critical: 0, high: 0, fixable: 0, noreturn: 0, ...found }, null)
    expect(message({ inactive: 1 })).toMatchObject({ severity: 'info', title: 'Vulnerabilities "nightly": nothing critical or high on 2 minions, 1 only on a kernel not running' })
    expect(message({ affected: 1, high: 2, fixable: 1, inactive: 3 })).toMatchObject({ severity: 'warning', title: 'Vulnerabilities "nightly": 2 high on 1 minion, 1 with a fix, 3 more only on a kernel not running' })
    expect(message({ affected: 1, high: 2, fixable: 1, inactive: 0 }).title).toBe('Vulnerabilities "nightly": 2 high on 1 minion, 1 with a fix')
    expect(message({}).title).toBe('Vulnerabilities "nightly": nothing critical or high on 2 minions')
  })
})

describe('findingTotals', () => {
  const finding = (id: string, cves: string[], version = '1') => ({ vuln: { id, summary: '', cves, severity: 'high' as const, score: null, fixed: {} }, package: 'openssl', version, binaries: [], fixed: null, kernel: null })

  it('counts each CVE once and every finding', () => {
    // two versions on one minion, one of them on another too
    const minions = [{ findings: [finding('U-1', ['CVE-1']), finding('U-1', ['CVE-1'], '2')] }, { findings: [finding('U-1', ['CVE-1'])] }]
    expect(findingTotals(minions)).toEqual({ cves: 1, findings: 3 })
    expect(findingTotals([])).toEqual({ cves: 0, findings: 0 })
  })

  it('counts every CVE of an advisory, and one that names none by its own id', () => {
    expect(findingTotals([{ findings: [finding('ALSA-1', ['CVE-1', 'CVE-2']), finding('ALSA-2', ['CVE-2', 'CVE-3'])] }])).toEqual({ cves: 3, findings: 2 })
    expect(findingTotals([{ findings: [finding('ALSA-3', []), finding('ALSA-3', [], '2'), finding('ALSA-4', [])] }])).toEqual({ cves: 2, findings: 3 })
  })
})

/**
 * A fake OSV.dev: which vulnerabilities affect which `name@version`, and the records. The packages in
 * `pages` are answered a page at a time; the token for page 1 of `linux@7.0` is `linux@7.0#1`.
 */
function fakeOsv(affects: Record<string, string[]>, records: Record<string, object>, pages: Record<string, string[][]> = {}) {
  const calls = { batch: 0, packages: 0, vulns: [] as string[] }
  /** each request's path, and for a batch what it asked: `name@version`, or the page token */
  const requests: { path: string; asked?: string[] }[] = []
  const fetchFn = async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname
    if (path === '/v1/querybatch') {
      calls.batch++
      const { queries } = JSON.parse(String(init!.body)) as { queries: { package: { name: string }; version: string; page_token?: string }[] }
      calls.packages += queries.length
      const asked = queries.map((q) => ({ key: `${q.package.name}@${q.version}`, token: q.page_token }))
      requests.push({ path, asked: asked.map((a) => a.token ?? a.key) })
      // a token only goes with the query it was given for
      if (asked.some((a) => a.token && !a.token.startsWith(`${a.key}#`))) return new Response('Invalid page token', { status: 400 })
      const results = asked.map(({ key, token }) => {
        const all = pages[key] ?? [affects[key] ?? []]
        const page = Number(token?.split('#')[1] ?? 0)
        const vulns = all[page].map((id) => ({ id, modified: '2026-01-01T00:00:00Z' }))
        return { ...(vulns.length ? { vulns } : {}), ...(page + 1 < all.length ? { next_page_token: `${key}#${page + 1}` } : {}) }
      })
      return Response.json({ results })
    }
    requests.push({ path })
    const id = decodeURIComponent(url.split('/v1/vulns/')[1])
    calls.vulns.push(id)
    return records[id] ? Response.json(records[id]) : new Response('not found', { status: 404 })
  }
  return { client: new OsvClient('https://osv.test', fetchFn), calls, requests, fetchFn }
}

/**
 * A fully updated Ubuntu 26.04 host: an older kernel is still installed next to the current one, most
 * of its CVEs are in both and none has a fix yet but one, which the current kernel fixed, and openssl
 * is the one package to upgrade. `uname` is the running kernel: the current one by default, null for
 * a scan from before it was printed. `affects` and `records` go to fakeOsv().
 */
function patchedUbuntu(uname: string | null = '7.0.0-56-generic') {
  const ratings = ['critical', 'high', 'medium', 'medium', 'low', 'negligible']
  const kernel = Array.from({ length: 60 }, (_, i) => ({ id: `UBUNTU-CVE-2026-${40001 + i}`, rating: ratings[i % ratings.length] }))
  const openssl = 'UBUNTU-CVE-2026-50001'
  const fixedKernel = 'UBUNTU-CVE-2026-30001'
  const record = (id: string, rating: string, details: string, affected: [ecosystem: string, name: string, fixed?: string][]) => ({
    id,
    upstream: [id.replace('UBUNTU-', '')],
    details,
    severity: [{ type: 'Ubuntu', score: rating }],
    affected: affected.map(([ecosystem, name, fixed]) => ({ package: { name, ecosystem }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, ...(fixed ? [{ fixed }] : [])] }] })),
  })
  const ids = kernel.map((k) => k.id)
  return {
    inventory: inventory(
      `ubuntu\t26.04\t26.04 LTS (Resolute Raccoon)${uname === null ? '' : `\nkernel\t${uname}`}`,
      'linux\t7.0.0-48.48\tlinux-modules-7.0.0-48-generic',
      'linux\t7.0.0-48.48\tlinux-headers-7.0.0-48-generic',
      'linux\t7.0.0-56.56\tlinux-modules-7.0.0-56-generic',
      'linux\t7.0.0-56.56\tlinux-headers-7.0.0-56-generic',
      'linux\t7.0.0-56.56\tlinux-libc-dev',
      'openssl\t3.5.5-1ubuntu3\tlibssl3t64',
      'bash\t5.3-2ubuntu1\tbash',
    ),
    /** the kernel CVEs without a fix: all of them in -48, the first 48 in -56 too, and nothing tells about the rest there */
    unfixed: ids,
    /** the critical one that's only in -48, and fixed in -56 */
    fixedKernel,
    /** the one with a fix on 26.04, and none on 24.04 */
    fixable: openssl,
    affects: { 'linux@7.0.0-48.48': [...ids, fixedKernel], 'linux@7.0.0-56.56': ids.slice(0, 48), 'openssl@3.5.5-1ubuntu3': [openssl] } as Record<string, string[]>,
    records: Object.fromEntries(
      [
        ...kernel.map((k) => record(k.id, k.rating, 'A flaw in the kernel', [['Ubuntu:26.04:LTS', 'linux']])),
        record(fixedKernel, 'critical', 'A flaw in the kernel', [['Ubuntu:26.04:LTS', 'linux', '7.0.0-56.56']]),
        record(openssl, 'high', 'A flaw in openssl', [['Ubuntu:26.04:LTS', 'openssl', '3.5.5-1ubuntu3.1'], ['Ubuntu:24.04:LTS', 'openssl']]),
      ].map((r) => [r.id, r]),
    ),
  }
}

/** A critical flaw in a kernel: the version it's fixed in by package, or null without a fix. */
const kernelFlaw = (id: string, ecosystem: string, fixed: Record<string, string | null>) => ({
  id,
  details: 'A flaw in the kernel',
  severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }],
  affected: Object.entries(fixed).map(([name, f]) => ({ package: { name, ecosystem }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, ...(f ? [{ fixed: f }] : [])] }] })),
})

describe('OsvClient', () => {
  const ask = (...keys: string[]) => keys.map((k) => ({ ecosystem: 'Ubuntu:26.04:LTS', name: k.split('@')[0], version: k.split('@')[1] }))
  const ids = (answers: { id: string }[][]) => answers.map((refs) => refs.map((r) => r.id))

  it('reads every page of a package from the batch endpoint, never from /v1/query', async () => {
    const osv = fakeOsv({}, {}, { 'linux@7.0': [['U-1', 'U-2'], ['U-3', 'U-4'], ['U-5']] })
    expect(await osv.client.query(ask('linux@7.0'))).toEqual([['U-1', 'U-2', 'U-3', 'U-4', 'U-5'].map((id) => ({ id, modified: '2026-01-01T00:00:00Z' }))])
    expect(osv.requests).toEqual([
      { path: '/v1/querybatch', asked: ['linux@7.0'] },
      { path: '/v1/querybatch', asked: ['linux@7.0#1'] },
      { path: '/v1/querybatch', asked: ['linux@7.0#2'] },
    ])
  })

  it('asks again only for the packages with more pages, and answers in the order asked', async () => {
    const osv = fakeOsv({ 'zlib@1.3': ['Z-1'] }, {}, { 'linux@7.0': [['U-1'], ['U-2']], 'linux@6.8': [['V-1'], ['V-2'], ['V-3']] })
    expect(ids(await osv.client.query(ask('linux@7.0', 'zlib@1.3', 'linux@6.8', 'bash@5.2')))).toEqual([['U-1', 'U-2'], ['Z-1'], ['V-1', 'V-2', 'V-3'], []])
    expect(osv.requests.map((r) => r.asked)).toEqual([['linux@7.0', 'zlib@1.3', 'linux@6.8', 'bash@5.2'], ['linux@7.0#1', 'linux@6.8#1'], ['linux@6.8#2']])
  })

  it('goes on after a page that has a token but no vulnerabilities', async () => {
    const osv = fakeOsv({}, {}, { 'linux@7.0': [[], ['U-1'], [], ['U-2']] })
    expect(ids(await osv.client.query(ask('linux@7.0')))).toEqual([['U-1', 'U-2']])
    expect(osv.requests.every((r) => r.path === '/v1/querybatch')).toBe(true)
  })

  it('keeps the order when there are more packages than fit one request', async () => {
    const osv = fakeOsv({ 'p999@1': ['P-999'] }, {}, { 'p0@1': [['P-0a'], ['P-0b']], 'p1000@1': [['P-1000a'], ['P-1000b']] })
    const answers = ids(await osv.client.query(ask(...Array.from({ length: 1001 }, (_, i) => `p${i}@1`))))
    expect(answers).toHaveLength(1001)
    expect([answers[0], answers[1], answers[999], answers[1000]]).toEqual([['P-0a', 'P-0b'], [], ['P-999'], ['P-1000a', 'P-1000b']])
    expect(osv.requests.map((r) => r.asked!.length)).toEqual([1000, 1, 1, 1])
  })

  it('fails when an answer is missing, on the first page or a later one, rather than taking it for no vulnerabilities', async () => {
    const answering = (...bodies: object[]) => new OsvClient('https://osv.test', async () => Response.json(bodies.shift()))
    await expect(answering({ results: [{}] }).query(ask('linux@7.0', 'bash@5.2'))).rejects.toThrow('OSV.dev answered for 1 of 2 packages')
    await expect(answering({ results: [{ vulns: [{ id: 'U-1', modified: '' }], next_page_token: 't' }] }, { results: [] }).query(ask('linux@7.0'))).rejects.toThrow('OSV.dev answered for 0 of 1 packages')
  })
})

describe.each(testDialects)('VulnService (%s)', (dialect) => {
  let close: (() => Promise<unknown>) | null = null
  afterEach(async () => {
    await close?.()
    close = null
  })

  async function setup() {
    const opened = await openTestDatabase(dialect)
    close = opened.close
    const { db, schema } = opened
    const at = (m: number) => new Date(Date.UTC(2026, 10, 1, 10, m))
    const scan = async (jid: string, minute: number, returns: Record<string, { ret: unknown; retcode?: number }>) => {
      const args = JSON.stringify([INVENTORY_SCRIPT, { __kwarg__: true, ...INVENTORY_KWARG }])
      await db.insert(schema.job).values({ jid, fun: 'cmd.run', args, target: '*', targetType: 'glob', minions: JSON.stringify(Object.keys(returns)), startedAt: at(minute) })
      await db.insert(schema.jobReturn).values(Object.entries(returns).map(([minion, r]) => ({ jid, minion, ret: JSON.stringify(r.ret), retcode: r.retcode ?? 0, success: !r.retcode, returnedAt: at(minute) })))
    }
    return { ...opened, scan }
  }

  const records = {
    'DEBIAN-CVE-2024-1': { id: 'DEBIAN-CVE-2024-1', upstream: ['CVE-2024-1'], details: 'Bad thing', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }], affected: [{ package: { name: 'openssl', ecosystem: 'Debian:12' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '3.0.15-1~deb12u1' }] }] }] },
    'DEBIAN-CVE-2024-2': { id: 'DEBIAN-CVE-2024-2', upstream: ['CVE-2024-2'], details: 'Unfixed thing', affected: [{ package: { name: 'bash', ecosystem: 'Debian:12' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }] }], ecosystem_specific: { urgency: 'unimportant' } }] },
  }
  const affects = { 'openssl@3.0.11-1~deb12u2': ['DEBIAN-CVE-2024-1', 'DSA-5000-1'], 'bash@5.2.15-2': ['DEBIAN-CVE-2024-2'] }

  it('says whether an enabled schedule keeps the inventories current', async () => {
    const { db, schema } = await setup()
    const svc = new VulnService(db, schema, fakeOsv({}, {}).client, { now: () => NOW })
    const app = new Hono<Env>()
    app.use('*', async (c, next) => {
      c.set('user', { id: 'ann', name: 'ann', username: 'ann', role: 'viewer' })
      await next()
    })
    app.route('/api', vulnRoutes({ vulns: svc }))
    const scheduled = async () => ((await (await app.request('/api/vulns/scheduled')).json()) as { scheduled: boolean }).scheduled

    expect(await scheduled()).toBe(false)
    const row = { kind: 'vulns', target: '*', targetType: 'glob', cron: '0 2 * * *', createdAt: new Date(NOW) }
    // a patch scan, or a vulnerability scan that's switched off, doesn't count
    await db.insert(schema.schedule).values([{ ...row, name: 'patches', kind: 'patches' }, { ...row, name: 'off', enabled: false }])
    expect(await scheduled()).toBe(false)
    await db.insert(schema.schedule).values({ ...row, name: 'nightly' })
    expect(await scheduled()).toBe(true)
  })

  it('matches the latest inventories against OSV.dev and caches the answers', async () => {
    const { db, schema, scan } = await setup()
    const osv = fakeOsv(affects, records)
    const debian = inventory('debian\t12\t12 (bookworm)', 'openssl\t3.0.11-1~deb12u2\tlibssl3', 'bash\t5.2.15-2\tbash', 'zlib\t1.2.13\tzlib1g')
    await scan('1', 0, { web: { ret: inventory('debian\t12\t12', 'openssl\t3.0.9-1\tlibssl3') }, win: { ret: "'/bin/sh' is not recognized", retcode: 1 } })
    await scan('2', 5, { web: { ret: debian }, db: { ret: debian }, arch: { ret: inventory('arch\t\t', 'glibc\t2.40\tglibc') } })
    let now = NOW
    const svc = new VulnService(db, schema, osv.client, { now: () => now })

    const { report, updating } = await svc.get()
    expect(updating).toBe(false)
    expect(report!.error).toBeNull()
    const by = Object.fromEntries(report!.minions.map((m) => [m.minion, m]))
    expect(Object.keys(by).sort()).toEqual(['arch', 'db', 'web', 'win'])
    // the newer inventory wins; DSA advisories repeat the per-CVE records and are left out
    expect(by.web.jid).toBe('2')
    expect(by.web.findings.map((f) => [f.vuln.id, f.package, f.binaries, f.fixed])).toEqual([
      ['DEBIAN-CVE-2024-1', 'openssl', ['libssl3'], '3.0.15-1~deb12u1'],
      ['DEBIAN-CVE-2024-2', 'bash', ['bash'], null],
    ])
    expect(severityCounts(by.web.findings)).toEqual({ critical: 1, high: 0, medium: 0, low: 1, unknown: 0, fixable: 1, inactive: 0 })
    expect(by.win.error).toBe("'/bin/sh' is not recognized")
    expect(by.arch.error).toBe('OSV.dev has no vulnerability data for arch')
    // three package versions in the fleet, asked once; each record fetched once
    expect(osv.calls).toEqual({ batch: 1, packages: 3, vulns: ['DEBIAN-CVE-2024-1', 'DEBIAN-CVE-2024-2'] })

    // a new scan with the same packages: the cache answers
    await scan('3', 10, { web: { ret: debian } })
    const again = new VulnService(db, schema, osv.client, { now: () => now })
    expect((await again.get()).report!.minions.find((m) => m.minion === 'web')!.jid).toBe('3')
    expect(osv.calls.batch).toBe(1)

    // within the hour the report is reused; after the package TTL OSV is asked again, but
    // records that didn't change aren't fetched again
    now += 30 * 60_000
    await again.get()
    expect(osv.calls.batch).toBe(1)
    now += 13 * 3600_000
    await again.get()
    expect(osv.calls.batch).toBe(2)
    expect(osv.calls.vulns).toHaveLength(2)
  })

  it('reads the CVE of a record cached without one from its id, without fetching it again', async () => {
    const { db, schema, scan } = await setup()
    await scan('1', 0, { web: { ret: inventory('debian\t12\t12', 'openssl\t3.0.11-1~deb12u2\tlibssl3', 'bash\t5.2.15-2\tbash') } })
    const cached = { id: 'DEBIAN-CVE-2024-1', summary: 'Bad thing', cves: [], severity: 'critical', score: 9.8, fixed: {}, v: 1 }
    await db.insert(schema.osvVuln).values({ id: cached.id, modified: '2026-01-01T00:00:00Z', data: JSON.stringify(cached), fetchedAt: new Date(NOW) })
    const osv = fakeOsv(affects, records)
    const { report } = await new VulnService(db, schema, osv.client, { now: () => NOW }).get()
    expect(report!.minions[0].findings.map((f) => [f.vuln.id, f.vuln.cves])).toEqual([
      ['DEBIAN-CVE-2024-1', ['CVE-2024-1']],
      ['DEBIAN-CVE-2024-2', ['CVE-2024-2']],
    ])
    expect(osv.calls.vulns).toEqual(['DEBIAN-CVE-2024-2'])
  })

  it('starts the clock when a fix is out, stops it when the minion is upgraded, and announces deadlines once', async () => {
    const { db, schema, scan } = await setup()
    const vulnerable = inventory('debian\t12\t12', 'openssl\t3.0.11-1~deb12u2\tlibssl3', 'bash\t5.2.15-2\tbash')
    const upgraded = inventory('debian\t12\t12', 'openssl\t3.0.15-1~deb12u1\tlibssl3', 'bash\t5.2.15-2\tbash')
    await scan('1', 0, { web: { ret: vulnerable }, db: { ret: vulnerable } })
    const DAY = 86400_000
    let now = NOW
    const svc = new VulnService(db, schema, fakeOsv(affects, records).client, { now: () => now, fixDeadlines: { critical: 7, low: 30 } })
    const app = new Hono<Env>()
    app.use('*', async (c, next) => {
      c.set('user', { id: 'ann', name: 'ann', username: 'ann', role: 'viewer' })
      await next()
    })
    app.route('/api', vulnRoutes({ vulns: svc }))
    const list = async () => ((await (await app.request('/api/vulns')).json()) as { deadlines: object; vulns: Array<{ id: string; dueAt: string | null; overdue: number }>; minions: Array<{ minion: string; overdue: number; dueSoon: number }> })

    // the openssl fix is out on both minions: due in 7 days; bash has no fix, so no deadline
    await svc.get()
    const due = new Date(NOW + 7 * DAY).toISOString()
    let got = await list()
    expect(got.deadlines).toEqual({ critical: 7, low: 30 })
    expect(got.vulns.map((v) => [v.id, v.dueAt, v.overdue])).toEqual([
      ['DEBIAN-CVE-2024-1', due, 0],
      ['DEBIAN-CVE-2024-2', null, 0],
    ])
    expect(await svc.deadlineNotices()).toEqual({ soon: [], overdue: [] })

    // within 3 days of it: announced once, for both minions
    now = NOW + 5 * DAY
    const notice = (minion: string) => ({ vulnId: 'DEBIAN-CVE-2024-1', severity: 'critical', package: 'openssl', minion, dueAt: new Date(due) })
    expect(await svc.deadlineNotices()).toEqual({ soon: [notice('db'), notice('web')], overdue: [] })
    expect(await svc.deadlineNotices()).toEqual({ soon: [], overdue: [] })
    expect((await list()).minions.map((m) => [m.minion, m.overdue, m.dueSoon])).toEqual([
      ['db', 0, 1],
      ['web', 0, 1],
    ])

    // web is upgraded, db's next scan fails: web's clock stops, db's keeps running
    await scan('2', 5, { web: { ret: upgraded }, db: { ret: 'boom', retcode: 1 } })
    // the build a page started before this scan finishes first; the next one has the new scan
    now += 60_000
    await svc.get()
    await svc.get()
    expect((await db.select().from(schema.vulnFix)).map((r) => [r.vulnId, r.minion])).toEqual([['DEBIAN-CVE-2024-1', 'db']])

    // past due: announced once, for db only, and counted
    now = NOW + 8 * DAY
    expect(await svc.deadlineNotices()).toEqual({ soon: [], overdue: [notice('db')] })
    expect(await svc.deadlineNotices()).toEqual({ soon: [], overdue: [] })
    expect(await svc.overdueCount()).toBe(1)
    got = await list()
    expect(got.vulns[0]).toMatchObject({ id: 'DEBIAN-CVE-2024-1', dueAt: due, overdue: 1 })
    expect(got.minions.map((m) => [m.minion, m.overdue])).toEqual([
      ['db', 1],
      ['web', 0],
    ])
    const csv = async (q: string) => (await (await app.request(`/api/vulns/export${q}`)).text()).trim().split('\r\n').slice(1).map((l) => l.split(',').slice(0, 1).concat(l.split(',')[10]).join(' '))
    expect(await csv('?due=overdue')).toEqual([`db ${due.slice(0, 10)}`])
    expect(await csv('?due=soon')).toEqual([])

    // an accepted vulnerability has no deadline while it's accepted
    await svc.accept({ vulnId: 'DEBIAN-CVE-2024-1', note: 'firewalled', acceptedBy: 'ops', acceptedAt: new Date(now), expiresAt: null })
    expect(await svc.overdueCount()).toBe(0)
    expect((await list()).vulns.map((v) => v.dueAt)).toEqual([null])

    // and with deadlines off there are none
    const off = new VulnService(db, schema, fakeOsv(affects, records).client, { now: () => now })
    expect(await off.overdueCount()).toBeNull()
    expect(await off.deadlineNotices()).toEqual({ soon: [], overdue: [] })
  })

  it('stops the clock of a kernel once a newer one runs, not when it is only installed', async () => {
    const { db, schema, scan } = await setup()
    const DAY = 86400_000
    const host = (uname: string, ...kernels: string[]) => ({ web: { ret: inventory(`ubuntu\t26.04\t26.04 LTS (Resolute Raccoon)\nkernel\t${uname}`, ...kernels.map((abi) => `linux\t7.0.0-${abi}.${abi}\tlinux-modules-7.0.0-${abi}-generic`)) } })
    // the newer one has a minor one without a fix
    const osv = fakeOsv({ 'linux@7.0.0-48.48': ['UBUNTU-CVE-2026-30001'], 'linux@7.0.0-56.56': ['UBUNTU-CVE-2026-40005'] }, patchedUbuntu().records)
    let now = NOW
    let reachable = true
    const client = new OsvClient('https://osv.test', (url, init) => (reachable ? osv.fetchFn(url, init) : Promise.reject(new Error('offline'))))
    const svc = new VulnService(db, schema, client, { now: () => now, fixDeadlines: { critical: 7 } })
    const clocks = async () => (await db.select().from(schema.vulnFix)).map((r) => [r.vulnId, r.minion, +r.since - NOW])
    /** the report after one more scan */
    const rescan = async (jid: string, minute: number, returns: ReturnType<typeof host>) => {
      await scan(jid, minute, returns)
      now += 60_000
      await svc.get()
      return (await svc.get()).report!
    }

    const first = await rescan('1', 0, host('7.0.0-48-generic', '48'))
    expect(await clocks()).toEqual([['UBUNTU-CVE-2026-30001', 'web', 60_000]])
    expect([...(await svc.dueDates(first)).values()]).toEqual([new Date(NOW + 60_000 + 7 * DAY)])

    // upgraded, but not rebooted: the old kernel still runs, so the clock does too
    const upgraded = await rescan('2', 5, host('7.0.0-48-generic', '48', '56'))
    expect(await clocks()).toEqual([['UBUNTU-CVE-2026-30001', 'web', 60_000]])
    expect((await svc.dueDates(upgraded)).size).toBe(1)
    now = NOW + 5 * DAY
    expect((await svc.deadlineNotices()).soon).toMatchObject([{ vulnId: 'UBUNTU-CVE-2026-30001', minion: 'web' }])
    now = NOW + 8 * DAY
    expect(await svc.overdueCount()).toBe(1)
    const fixableToday = async () => (await svc.trend(0)).map((d) => [d.critical, d.fixable])
    expect(await fixableToday()).toEqual([[1, 1]])

    // rebooted: the old one is still installed and listed, without a deadline. A report that misses
    // answers from OSV.dev stops no clock, but this one is no longer announced or counted
    await svc.get() // the rebuild that the count started, so the cached answers are from before the next line
    now += 12 * 3600_000 + 60_000
    reachable = false
    const rebooted = await rescan('3', 10, host('7.0.0-56-generic', '48', '56'))
    expect(rebooted.error).toContain('offline')
    expect(rebooted.minions[0].findings).toMatchObject([{ version: '7.0.0-48.48', fixed: '7.0.0-56.56', kernel: 'not-running' }, { version: '7.0.0-56.56', fixed: null, kernel: 'running' }])
    expect(await clocks()).toHaveLength(1)
    expect((await svc.dueDates(rebooted)).size).toBe(0)
    expect(await svc.overdueCount()).toBe(0)
    expect(await svc.deadlineNotices()).toEqual({ soon: [], overdue: [] })
    reachable = true
    await rescan('4', 15, host('7.0.0-56-generic', '48', '56'))
    expect(await clocks()).toEqual([])
    expect(await fixableToday()).toEqual([[1, 0]])

    // it starts again when the old one is booted again
    await rescan('5', 20, host('7.0.0-48-generic', '48', '56'))
    expect(await clocks()).toHaveLength(1)
  })

  it('keeps the clock of the only kernel OSV.dev knows, when it does not know the running one', async () => {
    const { db, schema, scan } = await setup()
    const DAY = 86400_000
    const id = 'DEBIAN-CVE-2026-60001'
    const unfixed = 'DEBIAN-CVE-2026-60002'
    const record = (id: string, fixed?: string) => ({ id, details: 'A flaw in the kernel', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }], affected: [{ package: { name: 'linux', ecosystem: 'Debian:12' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, ...(fixed ? [{ fixed }] : [])] }] }] })
    // it has nothing about linux-signed-amd64
    const osv = fakeOsv({ 'linux@6.1.196-1': [id, unfixed], 'linux@6.1.197-1': [id, unfixed] }, { [id]: record(id, '6.1.198-1'), [unfixed]: record(unfixed) })
    const host = (uname: string, ...lines: string[]) => ({ web: { ret: inventory(`debian\t12\t12 (bookworm)\nkernel\t${uname}`, ...lines) } })
    const [OLD, NEW] = ['linux-signed-amd64\t6.1.196+1\tlinux-image-6.1.0-60-amd64', 'linux-signed-amd64\t6.1.197+1\tlinux-image-6.1.0-61-amd64']
    let now = NOW
    const svc = new VulnService(db, schema, osv.client, { now: () => now, fixDeadlines: { critical: 7 } })
    const rescan = async (jid: string, minute: number, returns: ReturnType<typeof host>) => {
      await scan(jid, minute, returns)
      now += 60_000
      await svc.get()
      return (await svc.get()).report!
    }
    const clocks = async () => (await db.select().from(schema.vulnFix)).map((r) => [r.vulnId, +r.since - NOW])
    const labels = async (of = svc) => Object.fromEntries((await of.minionPackages('web'))!.packages.map((p) => [`${p.name} ${p.version}`, p.kernel]))

    const first = await rescan('1', 0, host('6.1.0-60-amd64', OLD, 'linux\t6.1.196-1\tlinux-libc-dev'))
    expect(first.minions[0]).toMatchObject({ kernelInstalled: true, kernelChecked: true })
    expect(await clocks()).toEqual([[id, 60_000]])

    // upgraded, not rebooted: the libc headers went on to the new version, and nothing OSV.dev knows is left of the old one
    const upgraded = await rescan('2', 5, host('6.1.0-60-amd64', OLD, NEW, 'linux\t6.1.197-1\tlinux-libc-dev'))
    expect(upgraded.minions[0]).toMatchObject({ kernel: '6.1.0-60-amd64', kernelInstalled: true, kernelChecked: false, findings: [{ kernel: 'unmatched' }, { kernel: 'unmatched' }] })
    expect(severityCounts(upgraded.minions[0].findings)).toMatchObject({ critical: 2, fixable: 1, inactive: 0 })
    expect(vulnScanSummary(upgraded, '2', 1)).toMatchObject({ critical: 2, fixable: 1, inactive: 0 })
    expect(await clocks()).toEqual([[id, 60_000]])
    now = NOW + 8 * DAY
    expect((await svc.deadlineNotices()).overdue).toMatchObject([{ vulnId: id, minion: 'web' }])
    const unchecked = { 'linux 6.1.197-1': 'unmatched', 'linux-signed-amd64 6.1.196+1': 'running', 'linux-signed-amd64 6.1.197+1': 'unmatched' }
    expect(await labels()).toEqual(unchecked)
    // the same from the saved report
    expect(await labels(new VulnService(db, schema, fakeOsv({}, {}).client, { now: () => now, builds: false }))).toEqual(unchecked)

    const rebooted = await rescan('3', 10, host('6.1.0-61-amd64', OLD, NEW, 'linux\t6.1.197-1\tlinux-libc-dev'))
    expect(rebooted.minions[0]).toMatchObject({ kernelChecked: true, findings: [{ kernel: 'running' }, { kernel: 'running' }] })
    const checked = { 'linux 6.1.197-1': 'running', 'linux-signed-amd64 6.1.196+1': 'not-running', 'linux-signed-amd64 6.1.197+1': 'running' }
    expect(await labels()).toEqual(checked)
    // it stays checked when all its risks are accepted
    for (const vulnId of [id, unfixed]) await svc.accept({ vulnId, note: 'isolated', acceptedBy: 'ops', acceptedAt: new Date(now), expiresAt: null })
    expect((await svc.get()).report!.minions[0]).toMatchObject({ kernelChecked: true, findings: [] })
    expect(await labels()).toEqual(checked)
  })

  it('has a kernel that is not running count, unless OSV.dev settles the vulnerability for the running one', async () => {
    const { db, schema, scan } = await setup()
    const [NOBLE, TRIXIE, EL] = ['Ubuntu:24.04:LTS', 'Debian:13', 'Rocky Linux:9']
    const [A, B, C] = ['5.14.0-570.12.1.el9_6', '5.14.0-570.22.1.el9_6', '5.14.0-570.30.1.el9_6']
    const flaws = [
      kernelFlaw('FIXED', NOBLE, { linux: '6.8.0-163.163', 'linux-hwe-7.0': '7.0.0-43.43~24.04.1' }),
      kernelFlaw('OPEN', NOBLE, { linux: '6.8.0-163.163', 'linux-hwe-7.0': null, 'linux-nvidia-6.14': null }),
      // not a word about other sources
      kernelFlaw('GA', NOBLE, { linux: '6.8.0-163.163' }),
      kernelFlaw('DEB-FIXED', TRIXIE, { linux: '6.12.100-1' }),
      kernelFlaw('DEB-OPEN', TRIXIE, { linux: null }),
      // most of Rocky's advisories only name the metapackage
      kernelFlaw('EL-1', EL, { kernel: B }),
      kernelFlaw('EL-2', EL, { kernel: C }),
      kernelFlaw('EL-3', EL, { kernel: B, 'kernel-64k-core': B }),
    ]
    const osv = fakeOsv(
      {
        'linux@6.8.0-100.100': ['FIXED', 'OPEN', 'GA'],
        'linux@6.8.0-162.162': ['FIXED', 'OPEN', 'GA'],
        'linux-hwe-7.0@7.0.0-56.56~24.04.1': ['OPEN'],
        'linux-nvidia-6.14@6.14.0-1015.15': ['OPEN'],
        // listed, but the record can't be had
        'linux-gcp@6.8.0-1020.22': ['GONE'],
        // versions of other series, taken for later than every fix of this one
        'linux@6.16.0-061600.202507272138': ['OPEN'],
        'linux@6.12.90-1': ['DEB-FIXED', 'DEB-OPEN'],
        'linux@6.12.124-1': ['DEB-OPEN'],
        'linux@6.17.8-1~bpo13+1': ['DEB-OPEN'],
        'linux@6.17.8-1': ['DEB-OPEN'],
        'linux@6.8.12-060812.202405300740': ['OPEN'],
        'linux@6.17.0-061700rc3.202508241638': ['OPEN'],
        'linux@7.0.0-56.56': ['OPEN'],
        [`kernel@${A}`]: ['EL-1', 'EL-2', 'EL-3'],
        [`kernel@${B}`]: ['EL-2'],
      },
      Object.fromEntries(flaws.map((f) => [f.id, f])),
    )
    const host = (os: string, uname: string, ...lines: string[]) => ({ ret: inventory(`${os}\nkernel\t${uname}`, ...lines.map((l) => l.split(' ').join('\t'))) })
    const ubuntu = (uname: string, ...lines: string[]) => host('ubuntu\t24.04\t24.04.3 LTS (Noble Numbat)', uname, 'linux 6.8.0-100.100 linux-modules-6.8.0-100-generic', ...lines)
    const debian = (uname: string, ...lines: string[]) => host('debian\t13\t13 (trixie)', uname, 'linux 6.12.90-1 linux-headers-6.12.90+deb13-amd64', 'linux-signed-amd64 6.12.90+1 linux-image-6.12.90+deb13-amd64', ...lines)
    const rocky = (uname: string, ...lines: string[]) => host('rocky\t9.6\t9.6 (Blue Onyx)', uname, `kernel ${A} kernel`, `kernel-core ${A} kernel-core`, ...lines)
    await scan('1', 0, {
      hwe: ubuntu('7.0.0-56-generic', 'linux-hwe-7.0 7.0.0-56.56~24.04.1 linux-modules-7.0.0-56-generic'),
      // tracked in part: no word about a flaw isn't that it's fixed
      nvidia: ubuntu('6.14.0-1015-nvidia', 'linux-nvidia-6.14 6.14.0-1015.15 linux-modules-6.14.0-1015-nvidia'),
      mainline: ubuntu('6.16.0-061600-generic', 'linux 6.16.0-061600.202507272138 linux-modules-6.16.0-061600-generic'),
      gcp: ubuntu('6.8.0-1020-gcp', 'linux-gcp 6.8.0-1020.22 linux-modules-6.8.0-1020-gcp'),
      // the running one is older than the fix, so what is in both counts for it
      ga: ubuntu('6.8.0-162-generic', 'linux 6.8.0-162.162 linux-modules-6.8.0-162-generic'),
      debian: debian('6.12.124+deb13-amd64', 'linux 6.12.124-1 linux-headers-6.12.124+deb13-amd64', 'linux-signed-amd64 6.12.124+1 linux-image-6.12.124+deb13-amd64'),
      backport: debian('6.17.8+deb13-amd64', 'linux 6.17.8-1~bpo13+1 linux-headers-6.17.8+deb13-amd64', 'linux-signed-amd64 6.17.8+1~bpo13+1 linux-image-6.17.8+deb13-amd64'),
      // the same without a version that says so: from Debian testing, a mainline build of the same series,
      // a release candidate, and the kernel of a later Ubuntu
      testing: debian('6.17.8+deb14-amd64', 'linux 6.17.8-1 linux-headers-6.17.8+deb14-amd64', 'linux-signed-amd64 6.17.8+1 linux-image-6.17.8+deb14-amd64'),
      'mainline-same': ubuntu('6.8.12-060812-generic', 'linux 6.8.12-060812.202405300740 linux-modules-6.8.12-060812-generic'),
      'mainline-rc': ubuntu('6.17.0-061700rc3-generic', 'linux 6.17.0-061700rc3.202508241638 linux-modules-6.17.0-061700rc3-generic'),
      later: ubuntu('7.0.0-56-generic', 'linux 7.0.0-56.56 linux-modules-7.0.0-56-generic'),
      rocky: rocky(`${B}.x86_64`, `kernel ${B} kernel`, `kernel-core ${B} kernel-core`),
      // booted into the older one, whose metapackage is gone
      'rocky-core': host('rocky\t9.6\t9.6 (Blue Onyx)', `${A}.x86_64`, `kernel-core ${A} kernel-core`, `kernel ${B} kernel`, `kernel-core ${B} kernel-core`),
      'rocky-64k': rocky(`${B}.aarch64+64k`, `kernel-64k-core ${B} kernel-64k-core`),
      // no labels here, and nothing from OSV.dev about sid
      alpine: host('alpine\t3.22.1\t', '6.12.40-0-lts', 'linux-lts 6.12.40-r0 linux-lts'),
      sid: host('debian\t\t', '6.17.8+deb14-amd64', 'linux-signed-amd64 6.17.8+1 linux-image-6.17.8+deb14-amd64'),
    })
    const svc = new VulnService(db, schema, osv.client, { now: () => NOW })
    const report = (await svc.get()).report!
    const uses = (minion: string) => Object.fromEntries(report.minions.find((m) => m.minion === minion)!.findings.map((f) => [`${f.vuln.id} ${f.version}`, f.kernel]))
    const [GA, [HWE, NVIDIA]] = ['6.8.0-100.100', ['7.0.0-56.56~24.04.1', '6.14.0-1015.15']]
    expect(uses('hwe')).toEqual({ [`FIXED ${GA}`]: 'not-running', [`OPEN ${GA}`]: 'not-running', [`GA ${GA}`]: 'unmatched', [`OPEN ${HWE}`]: 'running' })
    expect(uses('nvidia')).toEqual({ [`FIXED ${GA}`]: 'unmatched', [`OPEN ${GA}`]: 'not-running', [`GA ${GA}`]: 'unmatched', [`OPEN ${NVIDIA}`]: 'running' })
    expect(uses('mainline')).toEqual({ [`FIXED ${GA}`]: 'unmatched', [`OPEN ${GA}`]: 'unmatched', [`GA ${GA}`]: 'unmatched', 'OPEN 6.16.0-061600.202507272138': 'running' })
    expect(uses('ga')).toEqual(Object.fromEntries(['FIXED', 'OPEN', 'GA'].flatMap((id) => [[`${id} ${GA}`, 'not-running'], [`${id} 6.8.0-162.162`, 'running']])))
    expect(uses('debian')).toEqual({ 'DEB-FIXED 6.12.90-1': 'not-running', 'DEB-OPEN 6.12.90-1': 'not-running', 'DEB-OPEN 6.12.124-1': 'running' })
    expect(uses('backport')).toEqual({ 'DEB-FIXED 6.12.90-1': 'unmatched', 'DEB-OPEN 6.12.90-1': 'unmatched', 'DEB-OPEN 6.17.8-1~bpo13+1': 'running' })
    expect(uses('testing')).toEqual({ 'DEB-FIXED 6.12.90-1': 'unmatched', 'DEB-OPEN 6.12.90-1': 'unmatched', 'DEB-OPEN 6.17.8-1': 'running' })
    for (const minion of ['mainline-same', 'mainline-rc', 'later']) expect(uses(minion), minion).toMatchObject({ [`FIXED ${GA}`]: 'unmatched', [`OPEN ${GA}`]: 'unmatched', [`GA ${GA}`]: 'unmatched' })
    expect(uses('rocky')).toEqual({ [`EL-1 ${A}`]: 'not-running', [`EL-2 ${A}`]: 'not-running', [`EL-3 ${A}`]: 'not-running', [`EL-2 ${B}`]: 'running' })
    expect(uses('rocky-core')).toEqual({ [`EL-2 ${B}`]: 'unmatched' })
    expect(uses('rocky-64k')).toEqual({ [`EL-1 ${A}`]: 'unmatched', [`EL-2 ${A}`]: 'unmatched', [`EL-3 ${A}`]: 'not-running' })
    expect(report.minions.filter((m) => m.kernelChecked === false).map((m) => m.minion).sort()).toEqual(['backport', 'gcp', 'later', 'mainline', 'mainline-rc', 'mainline-same', 'rocky-64k', 'rocky-core', 'testing'])
    for (const minion of ['alpine', 'sid']) expect(report.minions.find((m) => m.minion === minion), minion).toMatchObject({ kernel: expect.stringMatching(/^6\./), kernelInstalled: null, kernelChecked: null })
    // a package has one label: the vulnerability that counts decides
    const label = async (minion: string, version: string) => (await svc.minionPackages(minion))!.packages.find((p) => p.version === version)!.kernel
    const all = async () => [await label('hwe', GA), await label('ga', GA), await label('nvidia', GA), await label('rocky', A)]
    expect(await all()).toEqual(['unmatched', 'not-running', 'unmatched', 'not-running'])
    // also when its risk is accepted
    for (const vulnId of ['GA', 'FIXED']) await svc.accept({ vulnId, note: 'isolated', acceptedBy: 'ops', acceptedAt: new Date(NOW), expiresAt: null })
    expect((await svc.get()).report!.minions.find((m) => m.minion === 'hwe')!.findings.map((f) => f.vuln.id)).toEqual(['OPEN', 'OPEN'])
    expect(await all()).toEqual(['unmatched', 'not-running', 'unmatched', 'not-running'])
  })

  it('has the old kernel count after a reboot into one that OSV.dev was not asked about yet', async () => {
    const { db, schema, scan } = await setup()
    const [A, B, C] = ['5.14.0-570.12.1.el9_6', '5.14.0-570.22.1.el9_6', '5.14.0-570.30.1.el9_6']
    const flaws = { 'ALSA-1': kernelFlaw('ALSA-1', 'AlmaLinux:9', { kernel: B }), 'ALSA-2': kernelFlaw('ALSA-2', 'AlmaLinux:9', { kernel: C }) }
    const osv = fakeOsv({ [`kernel@${A}`]: ['ALSA-1', 'ALSA-2'], [`kernel@${B}`]: ['ALSA-2'] }, flaws)
    const down = new OsvClient('https://osv.test', async () => Promise.reject(new Error('offline')))
    const host = (running: string, ...versions: string[]) => ({ web: { ret: inventory(`almalinux\t9.6\t9.6 (Sage Margay)\nkernel\t${running}.x86_64`, ...versions.map((v) => `kernel\t${v}\tkernel`)) } })
    const report = async (client: OsvClient, now: number) => (await new VulnService(db, schema, client, { now: () => now }).get()).report!.minions[0]
    const uses = (m: VulnReport['minions'][number]) => m.findings.map((f) => `${f.vuln.id} ${f.version} ${f.kernel}`)
    await scan('1', 0, host(A, A))
    expect(uses(await report(osv.client, NOW))).toEqual([`ALSA-1 ${A} running`, `ALSA-2 ${A} running`])

    await scan('2', 5, host(B, A, B))
    const offline = await report(down, NOW)
    expect(offline).toMatchObject({ kernelInstalled: true, kernelChecked: false })
    expect(uses(offline)).toEqual([`ALSA-1 ${A} unmatched`, `ALSA-2 ${A} unmatched`])

    const back = await report(osv.client, NOW + 60_000)
    expect(back).toMatchObject({ kernelInstalled: true, kernelChecked: true })
    expect(uses(back)).toEqual([`ALSA-1 ${A} not-running`, `ALSA-2 ${A} not-running`, `ALSA-2 ${B} running`])
  })

  it('goes by the version with the fix when the answer about the running kernel is the older one', async () => {
    const { db, schema, scan } = await setup()
    const eco = 'Ubuntu:26.04:LTS'
    const flaws = { OLD: kernelFlaw('OLD', eco, { linux: '7.0.0-50.50' }), NEW: kernelFlaw('NEW', eco, { linux: '7.0.0-60.60' }) }
    const host = (abi: number, ...abis: number[]) => ({ web: { ret: inventory(`ubuntu\t26.04\t26.04 LTS\nkernel\t7.0.0-${abi}-generic`, ...abis.map((n) => `linux\t7.0.0-${n}.${n}\tlinux-modules-7.0.0-${n}-generic`)) } })
    const before = fakeOsv({ 'linux@7.0.0-48.48': ['OLD'] }, flaws)
    const after = fakeOsv({ 'linux@7.0.0-48.48': ['OLD', 'NEW'], 'linux@7.0.0-56.56': ['NEW'] }, flaws)
    const uses = async (osv: typeof before, hours: number) => {
      const svc = new VulnService(db, schema, osv.client, { now: () => NOW + hours * 3600_000 })
      return (await svc.get()).report!.minions[0].findings.map((f) => `${f.vuln.id} ${f.version} ${f.kernel}`)
    }
    await scan('1', 0, host(48, 48))
    await uses(before, 0)
    await scan('2', 5, host(56, 48, 56))
    expect(await uses(before, 8)).toEqual(['OLD 7.0.0-48.48 not-running'])
    // NEW came out since. Only the old kernel's answer is due to be asked again, so only that one has it
    expect(await uses(after, 13)).toEqual(['OLD 7.0.0-48.48 not-running', 'NEW 7.0.0-48.48 unmatched'])
    expect(await uses(after, 21)).toEqual(['OLD 7.0.0-48.48 not-running', 'NEW 7.0.0-48.48 not-running', 'NEW 7.0.0-56.56 running'])
  })

  it('loads a report saved before kernels were told apart, and counts it as it did then', async () => {
    const { db, schema, scan } = await setup()
    const host = patchedUbuntu()
    await scan('1', 0, { web: { ret: host.inventory } })
    await new VulnService(db, schema, fakeOsv(host.affects, host.records).client, { now: () => NOW }).get()
    /** what an instance that only reads the saved report shows */
    const reader = () => new VulnService(db, schema, fakeOsv({}, {}).client, { now: () => NOW + 11_000, builds: false })
    const shown = async () => (await reader().get()).report!.minions[0]
    const now = await shown()
    expect(now).toMatchObject({ minion: 'web', kernel: '7.0.0-56-generic', kernelInstalled: true, kernelChecked: true })
    expect([...new Set(now.findings.map((f) => f.kernel))]).toEqual(['not-running', 'unmatched', 'running', null])
    expect(severityCounts(now.findings)).toMatchObject({ fixable: 1, inactive: 1 })

    // the same report as the version before saved it
    const t = schema.vulnReport
    const [row] = await db.select().from(t).where(eq(t.id, 'current'))
    const saved = JSON.parse(row.data) as { minions: Array<{ kernel?: string; kernelInstalled?: boolean; kernelChecked?: boolean; findings: unknown[][] }> }
    for (const m of saved.minions) {
      delete m.kernel
      delete m.kernelInstalled
      delete m.kernelChecked
      for (const f of m.findings) expect(f.splice(5)).toHaveLength(1)
    }
    await db.update(t).set({ data: JSON.stringify(saved) }).where(eq(t.id, 'current'))

    const before = await shown()
    expect(before).toMatchObject({ minion: 'web', kernel: null, kernelInstalled: null, kernelChecked: null })
    expect(before.findings).toHaveLength(110)
    expect([...new Set(before.findings.map((f) => f.kernel))]).toEqual([null])
    expect(severityCounts(before.findings)).toMatchObject({ fixable: 2, inactive: 0 })
    // the inventory names the running kernel, but the packages have no other labels than the findings
    expect(new Set((await reader().minionPackages('web'))!.packages.map((p) => p.kernel))).toEqual(new Set([null]))
  })

  it('only shows what a worker built on an instance that does not build (ROLE=web)', async () => {
    const { db, schema, scan } = await setup()
    const osv = fakeOsv(affects, records)
    const debian = inventory('debian\t12\t12 (bookworm)', 'openssl\t3.0.11-1~deb12u2\tlibssl3', 'bash\t5.2.15-2\tbash')
    await scan('1', 0, { web: { ret: debian } })
    let now = NOW
    const web = new VulnService(db, schema, osv.client, { now: () => now, builds: false })
    const worker = new VulnService(db, schema, osv.client, { now: () => now })

    // inventories are there but nobody built a report yet: nothing to show, and OSV isn't asked
    expect(await web.get()).toMatchObject({ report: null, updating: true })
    expect(osv.calls.batch).toBe(0)

    await worker.get()
    now += 11_000
    const first = await web.get()
    expect(first.updating).toBe(false)
    expect(first.report!.minions.map((m) => [m.minion, m.jid, m.findings.length])).toEqual([['web', '1', 2]])
    // searching packages reads the inventories the saved report doesn't carry
    expect((await web.packages('openssl')).packages.map((p) => [p.name, p.minions])).toEqual([['openssl', ['web']]])

    // a newer scan: the old report stays up, marked as being updated, until the worker saved the next
    await scan('2', 5, { web: { ret: debian }, db: { ret: debian } })
    now += 11_000
    expect(await web.get()).toMatchObject({ updating: true, report: { minions: [{ minion: 'web', jid: '1' }] } })
    await worker.get()
    now += 11_000
    const next = await web.get()
    expect(next.updating).toBe(false)
    expect(next.report!.minions.map((m) => m.minion).sort()).toEqual(['db', 'web'])
    expect(osv.calls.batch).toBe(1)
    // the daily totals are the worker's to write
    expect(await db.select().from(schema.vulnDaily)).toHaveLength(1)
  })

  it('leaves out old inventories and minions whose key is gone', async () => {
    const { db, schema, scan } = await setup()
    const debian = inventory('debian\t12\t12', 'bash\t5.2.15-2\tbash')
    await scan('1', 0, { web: { ret: debian }, old: { ret: debian }, gone: { ret: debian } })
    await scan('2', 5, { web: { ret: "'/bin/sh' failed", retcode: 1 } })
    const osv = fakeOsv(affects, records)
    // a failed newer scan doesn't hide an older good inventory
    const recent = new VulnService(db, schema, osv.client, { now: () => NOW })
    const by = Object.fromEntries((await recent.get()).report!.minions.map((m) => [m.minion, m]))
    expect(by.web.jid).toBe('1')
    expect(by.web.error).toBeNull()

    // 31 days later only newer scans count (old was not scanned since), and gone's key was deleted
    await scan('3', 31 * 24 * 60, { web: { ret: debian }, gone: { ret: debian } })
    const svc = new VulnService(db, schema, osv.client, { now: () => NOW + 31 * 86400_000, minions: async () => ['web', 'old'] })
    const { report } = await svc.get()
    expect(report!.minions.map((m) => [m.minion, m.jid])).toEqual([['web', '3']])
  })

  it('keeps what it knows when OSV.dev is unreachable', async () => {
    const { db, schema, scan } = await setup()
    const debian = inventory('debian\t12\t12', 'openssl\t3.0.11-1~deb12u2\tlibssl3')
    await scan('1', 0, { web: { ret: debian } })
    const down = new OsvClient('https://osv.test', async () => {
      throw new Error('getaddrinfo ENOTFOUND osv.test')
    })
    const { report } = await new VulnService(db, schema, down, { now: () => NOW }).get()
    expect(report!.error).toMatch(/Couldn't ask OSV.dev about the packages: getaddrinfo ENOTFOUND/)
    expect(report!.unchecked).toBe(1)
    expect(report!.minions[0].findings).toEqual([])
  })

  it('reports that it is still working when building takes longer than the wait', async () => {
    const { db, schema, scan } = await setup()
    await scan('1', 0, { web: { ret: inventory('debian\t12\t12', 'openssl\t3.0.11-1~deb12u2\tlibssl3') } })
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const osv = fakeOsv(affects, records)
    const slow = new OsvClient('https://osv.test', async (url, init) => {
      await gate
      return osv.fetchFn(url, init)
    })
    const svc = new VulnService(db, schema, slow, { now: () => NOW })
    expect(await svc.get(10)).toMatchObject({ report: null, all: null, updating: true })
    release()
    const done = await svc.get()
    expect(done.updating).toBe(false)
    expect(done.report!.minions[0].findings.map((f) => f.vuln.id)).toEqual(['DEBIAN-CVE-2024-1'])
  })

  it('shows the saved report after a restart while it builds a new one', async () => {
    const { db, schema, scan } = await setup()
    await scan('1', 0, { web: { ret: inventory('debian\t12\t12', 'openssl\t3.0.11-1~deb12u2\tlibssl3') } })
    const first = (await new VulnService(db, schema, fakeOsv(affects, records).client, { now: () => NOW }).get()).report!

    // a new server whose build can't finish yet
    let release!: () => void
    const gate = new Promise<void>((r) => (release = r))
    const osv = fakeOsv(affects, records)
    const slow = new OsvClient('https://osv.test', async (url, init) => {
      await gate
      return osv.fetchFn(url, init)
    })
    const svc = new VulnService(db, schema, slow, { now: () => NOW + 13 * 3600_000 })
    const got = await svc.get(10)
    expect(got.updating).toBe(true)
    expect(got.report!.builtAt).toEqual(first.builtAt)
    expect(got.report!.minions.map((m) => [m.minion, m.scannedAt, m.findings.map((f) => [f.vuln.id, f.fixed])])).toEqual(
      first.minions.map((m) => [m.minion, m.scannedAt, m.findings.map((f) => [f.vuln.id, f.fixed])]),
    )
    // its packages are read on demand, the inventories aren't in the saved report
    expect((await svc.minionPackages('web'))!.packages.map((p) => [p.name, p.vulns])).toEqual([['openssl', 1]])
    // a page doesn't wait for the build when there is a report to show
    const t0 = Date.now()
    const shown = await svc.get(60_000, { stale: true })
    expect(Date.now() - t0).toBeLessThan(1000)
    expect(shown).toMatchObject({ updating: true, report: { builtAt: first.builtAt } })
    release()
    expect((await svc.get()).updating).toBe(false)
  })
})

describe.each(testDialects)('vulnerability API (%s)', (dialect) => {
  let close: (() => Promise<unknown>) | null = null
  afterEach(async () => {
    await close?.()
    close = null
  })

  /** The API after one scan that returned these inventories by minion, asked as a viewer who sees `visibleTo()`. */
  async function scanned(inventories: Record<string, string>, osv: ReturnType<typeof fakeOsv>, { visibleTo, fixDeadlines }: { visibleTo?: () => Promise<Set<string> | null>; fixDeadlines?: FixDeadlines } = {}) {
    const opened = await openTestDatabase(dialect)
    close = opened.close
    const { db, schema } = opened
    const at = new Date(NOW - 3600_000)
    await db.insert(schema.job).values({ jid: '1', fun: 'cmd.run', args: JSON.stringify([INVENTORY_SCRIPT, { __kwarg__: true, ...INVENTORY_KWARG }]), target: '*', targetType: 'glob', minions: '[]', startedAt: at })
    await db.insert(schema.jobReturn).values(Object.entries(inventories).map(([minion, ret]) => ({ jid: '1', minion, ret: JSON.stringify(ret), retcode: 0, success: true, returnedAt: at })))
    const app = new Hono<Env>()
    app.use('*', async (c, next) => {
      c.set('user', { id: 'ann', name: 'ann', username: 'ann', role: 'viewer' })
      await next()
    })
    app.route('/api', vulnRoutes({ vulns: new VulnService(db, schema, osv.client, { now: () => NOW, fixDeadlines }), visibleTo }))
    return (path: string) => app.request(`/api${path}`)
  }

  it('tells what a fully updated Ubuntu host can fix now from what has no fix yet, in the report and the export', async () => {
    const host = patchedUbuntu()
    // the same openssl vulnerability on an older release, which has no fix for it yet
    const old = inventory('ubuntu\t24.04\t24.04.3 LTS (Noble Numbat)', 'openssl\t3.0.13-0ubuntu3.6\tlibssl3t64')
    const get = await scanned({ 'web-01': host.inventory, 'old-01': old }, fakeOsv({ ...host.affects, 'openssl@3.0.13-0ubuntu3.6': [host.fixable] }, host.records))

    const { vulns, minions } = (await (await get('/vulns')).json()) as { vulns: { id: string; severity: string; packages: string[]; kernel: string | null; minions: number; fixable: number }[]; minions: { minion: string; counts: object }[] }
    // a fix on one of its two minions is a fix
    expect(vulns.filter((v) => v.fixable > 0)).toMatchObject([{ id: host.fixable, severity: 'high', packages: ['openssl'], kernel: null, minions: 2, fixable: 1 }])
    // the running kernel has the first 48 too, and nothing tells that it doesn't have the rest
    const unfixed = vulns.filter((v) => v.fixable === 0 && v.kernel !== 'not-running').sort((a, b) => a.id.localeCompare(b.id))
    expect(unfixed.map((v) => v.id)).toEqual(host.unfixed)
    expect(unfixed.map((v) => v.kernel)).toEqual(host.unfixed.map((_, i) => (i < 48 ? 'running' : 'unmatched')))
    expect(unfixed.filter((v) => v.severity === 'critical')).toHaveLength(10)
    expect(unfixed.filter((v) => v.severity === 'high')).toHaveLength(10)
    // the one that it has the fix of
    expect(vulns.filter((v) => v.kernel === 'not-running').map((v) => v.id)).toEqual([host.fixedKernel])
    expect(vulns).toHaveLength(1 + 60 + 1)
    // two kernel versions, each vulnerability counted once
    expect(minions.map((m) => [m.minion, m.counts])).toEqual([
      ['old-01', { critical: 0, high: 1, medium: 0, low: 0, unknown: 0, fixable: 0, inactive: 0 }],
      ['web-01', { critical: 11, high: 11, medium: 20, low: 20, unknown: 0, fixable: 1, inactive: 1 }],
    ])

    // the export has a row per minion and installed version, so there it's whether that minion has a fix
    const rows = async (query: string) => (await (await get(`/vulns/export${query}`)).text()).trim().split('\r\n').slice(1).map((l) => l.split(','))
    const installed = (list: string[][]) => [...new Set(list.map(([minion, , pkg, , version]) => `${minion} ${pkg} ${version}`))]
    const [fix, noFix, inKernel, all] = [await rows('?fix=1'), await rows('?fix=0'), await rows('?fix=inactive'), await rows('')]
    expect(fix.map((r) => [r[0], r[2], r[5], r[9]])).toEqual([['web-01', 'openssl', host.fixable, '3.5.5-1ubuntu3.1']])
    expect(installed(noFix).sort()).toEqual(['old-01 openssl 3.0.13-0ubuntu3.6', 'web-01 linux 7.0.0-48.48', 'web-01 linux 7.0.0-56.56'])
    expect(noFix.every((r) => r[9] === '')).toBe(true)
    expect(installed(inKernel)).toEqual(['web-01 linux 7.0.0-48.48'])
    // the version with the fix is there, it just isn't one to install
    expect(inKernel.filter((r) => r[9]).map((r) => [r[5], r[9]])).toEqual([[host.fixedKernel, '7.0.0-56.56']])
    expect([fix.length, noFix.length, inKernel.length, all.length]).toEqual([1, 1 + 12 + 48, 48 + 1, 111])
    // with the other filters, and anything else is no filter
    expect(await rows('?fix=0&severity=high&q=openssl')).toHaveLength(1)
    expect(await rows('?fix=inactive&severity=critical')).toHaveLength(9)
    expect(await rows('?fix=no')).toHaveLength(111)
    // the last column tells the kernels apart
    const column = (list: string[][]) => [...new Set(list.map((r) => `${r[2]} ${r[4]}: ${r[13]}`))].sort()
    expect(column(all)).toEqual(['linux 7.0.0-48.48: not running', 'linux 7.0.0-48.48: running kernel unchecked', 'linux 7.0.0-56.56: running', 'openssl 3.0.13-0ubuntu3.6: ', 'openssl 3.5.5-1ubuntu3: '])
  })

  type Row = { id: string; package: string; version: string; fixed: string | null; kernel: string | null; dueAt: string | null }
  const LIBC = 'linux\t7.0.0-44.44\tlinux-libc-dev'

  it('labels the kernel that runs and the others, and leaves the others out of what can be fixed', async () => {
    const host = patchedUbuntu()
    // old libc headers, on a minion whose kernel comes from another source
    const build = inventory('ubuntu\t26.04\t26.04 LTS\nkernel\t7.3.0-23-generic', 'linux-hwe-7.3\t7.3.0-23.23~26.04.1\tlinux-modules-7.3.0-23-generic', LIBC)
    const affects = { ...host.affects, 'linux@7.0.0-44.44': [host.fixedKernel], 'linux-hwe-7.3@7.3.0-23.23~26.04.1': [host.unfixed[0]] }
    const get = await scanned({ 'web-01': host.inventory, 'build-01': build }, fakeOsv(affects, host.records))
    const json = async <T>(path: string) => (await (await get(path)).json()) as T
    const of = (r: Row) => [r.version, r.fixed, r.kernel]

    const web = await json<{ minion: object; findings: Row[] }>('/vulns/minions/web-01')
    expect(web.minion).toMatchObject({ kernel: '7.0.0-56-generic', kernelInstalled: true, kernelChecked: true, counts: { fixable: 1, inactive: 1 } })
    // the same vulnerability in both kernels, and the one the running kernel has fixed
    expect(web.findings.filter((f) => f.id === host.unfixed[0]).map(of)).toEqual([['7.0.0-48.48', null, 'not-running'], ['7.0.0-56.56', null, 'running']])
    expect(web.findings.filter((f) => f.id === host.fixedKernel).map(of)).toEqual([['7.0.0-48.48', '7.0.0-56.56', 'not-running']])
    expect(web.findings.filter((f) => f.package === 'openssl').map(of)).toEqual([['3.5.5-1ubuntu3', '3.5.5-1ubuntu3.1', null]])

    // upgrading the headers fixes them, so that vulnerability can be fixed on one of its two minions
    const byId = await json<{ minions: (Row & { minion: string })[] }>(`/vulns/by-id/${host.fixedKernel}`)
    expect(byId.minions.map((m) => [m.minion, ...of(m)])).toEqual([
      ['build-01', '7.0.0-44.44', '7.0.0-56.56', 'not-a-kernel'],
      ['web-01', '7.0.0-48.48', '7.0.0-56.56', 'not-running'],
    ])
    const { vulns } = await json<{ vulns: { id: string; kernel: string | null; minions: number; fixable: number }[] }>('/vulns')
    const listed = (id: string) => vulns.filter((v) => v.id === id).map((v) => [v.kernel, v.minions, v.fixable])
    expect(listed(host.fixedKernel)).toEqual([['not-a-kernel', 2, 1]])
    expect(listed(host.unfixed[0])).toEqual([['running', 2, 0]])
    expect(listed(host.unfixed[59])).toEqual([['unmatched', 1, 0]])
    expect(listed(host.fixable)).toEqual([[null, 1, 1]])

    // the packages of a minion, for its page
    const { packages, kernelChecked } = await json<{ kernelChecked: boolean | null; packages: { name: string; version: string; kernel: string | null; vulns: number; fixable: number }[] }>('/vulns/minions/web-01/packages')
    expect(kernelChecked).toBe(true)
    expect(packages.map((p) => [p.name, p.version, p.kernel, p.vulns, p.fixable])).toEqual([
      ['bash', '5.3-2ubuntu1', null, 0, 0],
      ['linux', '7.0.0-48.48', 'unmatched', 61, 0],
      ['linux', '7.0.0-56.56', 'running', 48, 0],
      ['openssl', '3.5.5-1ubuntu3', null, 1, 1],
    ])

    // Patches isn't told about the old kernel's fix, and the daily totals count openssl and the headers
    const { minions } = await json<{ minions: Record<string, { packages: object }> }>('/vulns/fixes')
    expect(Object.keys(minions['web-01'].packages)).toEqual(['libssl3t64'])
    expect(Object.keys(minions['build-01'].packages)).toEqual(['linux-libc-dev'])
    expect((await json<{ days: object[] }>('/vulns/trend')).days).toMatchObject([{ critical: 11, high: 11, fixable: 2, affected: 2 }])
  })

  it('gives a fix deadline to the running kernel only, when an older one has the same vulnerability', async () => {
    const host = patchedUbuntu()
    const id = host.fixedKernel
    const kernels = inventory('ubuntu\t26.04\t26.04 LTS\nkernel\t7.0.0-48-generic', 'linux\t7.0.0-44.44\tlinux-modules-7.0.0-44-generic', 'linux\t7.0.0-48.48\tlinux-modules-7.0.0-48-generic')
    const get = await scanned({ 'web-01': kernels }, fakeOsv({ 'linux@7.0.0-44.44': [id], 'linux@7.0.0-48.48': [id] }, host.records), { fixDeadlines: { critical: 7 } })
    const json = async <T>(path: string) => (await (await get(path)).json()) as T
    const due = new Date(NOW + 7 * 86400_000).toISOString()
    const rows = (list: Row[]) => list.map((r) => [r.version, r.kernel, r.dueAt])
    const both = [['7.0.0-44.44', 'not-running', null], ['7.0.0-48.48', 'running', due]]

    const { vulns } = await json<{ vulns: object[] }>('/vulns')
    expect(vulns).toMatchObject([{ id, kernel: 'running', minions: 1, fixable: 1, dueAt: due }])
    expect(rows((await json<{ findings: Row[] }>('/vulns/minions/web-01')).findings)).toEqual(both)
    expect(rows((await json<{ minions: Row[] }>(`/vulns/by-id/${id}`)).minions)).toEqual(both)
    const exported = async (query: string) => (await (await get(`/vulns/export${query}`)).text()).trim().split('\r\n').slice(1).map((l) => l.split(',')).map((r) => [r[4], r[10], r[13]])
    expect(await exported('')).toEqual([['7.0.0-44.44', '', 'not running'], ['7.0.0-48.48', due.slice(0, 10), 'running']])
    expect(await exported('?due=any')).toEqual([['7.0.0-48.48', due.slice(0, 10), 'running']])
  })

  it('keeps counting the kernel it knows when OSV.dev has no records for the running one', async () => {
    // linux-hwe-7.3 on Ubuntu 26.04
    const host = patchedUbuntu('7.3.0-23-generic')
    const get = await scanned({ 'web-01': host.inventory.replace('\npkg', '\npkg\tlinux-hwe-7.3\t7.3.0-23.23~26.04.1\tlinux-modules-7.3.0-23-generic\npkg') }, fakeOsv(host.affects, host.records))
    const { minion, findings } = (await (await get('/vulns/minions/web-01')).json()) as { minion: object; findings: Row[] }
    expect(minion).toMatchObject({ kernel: '7.3.0-23-generic', kernelInstalled: true, kernelChecked: false, counts: { fixable: 2, inactive: 0 } })
    expect(new Set(findings.filter((f) => f.package === 'linux').map((f) => f.kernel))).toEqual(new Set(['unmatched']))
    expect((await (await get('/vulns/export?fix=1&q=linux')).text()).trim().split('\r\n').slice(1).map((l) => l.split(',').at(-1))).toEqual(['running kernel unchecked'])
    expect(await (await get('/vulns/fixes')).json()).toMatchObject({ minions: { 'web-01': { packages: { 'linux-modules-7.0.0-48-generic': [{ id: host.fixedKernel }] } } } })
  })

  it('counts every kernel as before when it cannot tell which one runs', async () => {
    // in a container uname -r is the host's kernel; old-01 was scanned before the script printed it
    const host = patchedUbuntu('6.10.14-linuxkit')
    const get = await scanned({ 'ci-01': host.inventory, 'old-01': patchedUbuntu(null).inventory }, fakeOsv(host.affects, host.records))
    const json = async <T>(path: string) => (await (await get(path)).json()) as T
    const minion = async (id: string) => {
      const { minion, findings } = await json<{ minion: { kernel: string | null; kernelInstalled: boolean | null; counts: { fixable: number; inactive: number } }; findings: Row[] }>(`/vulns/minions/${id}`)
      return [minion.kernel, minion.kernelInstalled, minion.counts.fixable, minion.counts.inactive, [...new Set(findings.filter((f) => f.package === 'linux').map((f) => f.kernel))]]
    }
    expect(await minion('ci-01')).toEqual(['6.10.14-linuxkit', false, 2, 0, ['unmatched']])
    expect(await minion('old-01')).toEqual([null, null, 2, 0, [null]])
    // openssl and the old kernel's, on both
    expect((await (await get('/vulns/export?fix=1')).text()).trim().split('\r\n').slice(1).map((l) => [l.split(',')[0], l.split(',')[2], l.split(',')[13]])).toEqual([
      ['ci-01', 'linux', 'running kernel unchecked'],
      ['ci-01', 'openssl', ''],
      ['old-01', 'linux', ''],
      ['old-01', 'openssl', ''],
    ])
    const { vulns } = await json<{ vulns: { id: string; kernel: string | null; fixable: number }[] }>('/vulns')
    // one of its two minions says nothing about kernels, so the list doesn't either
    expect(vulns.find((v) => v.id === host.fixedKernel)).toMatchObject({ kernel: null, fixable: 2 })
  })

  it('counts the distinct CVEs and the findings, in the whole report and on each minion', async () => {
    const host = patchedUbuntu()
    const alma = inventory('almalinux\t9.6\t9.6 (Sage Margay)', 'openssl\t3.2.2-6.el9\topenssl', 'glibc\t2.34-168.el9\tglibc')
    const records = {
      ...host.records,
      // one advisory for two CVEs, the first also in the Ubuntu kernels, and one that names none
      'ALSA-2026:1001': { id: 'ALSA-2026:1001', summary: 'Important: openssl security update', upstream: ['CVE-2026-40001', 'CVE-2026-70001'] },
      'ALSA-2026:1002': { id: 'ALSA-2026:1002', summary: 'Moderate: glibc bug fix update' },
    }
    let visible: Set<string> | null = null
    const osv = fakeOsv({ ...host.affects, 'openssl@3.2.2-6.el9': ['ALSA-2026:1001'], 'glibc@2.34-168.el9': ['ALSA-2026:1002'] }, records)
    const get = await scanned({ 'web-01': host.inventory, 'web-02': host.inventory, 'alma-01': alma }, osv, { visibleTo: async () => visible })
    type Counted = { minion: string; cves: number; findings: number }
    const report = async (query = '') => (await (await get(`/vulns${query}`)).json()) as { totals: object; minions: Counted[] }
    const rows = (list: Counted[]) => list.map((m) => [m.minion, m.cves, m.findings])
    const exported = async () => (await (await get('/vulns/export')).text()).trim().split('\r\n').length - 1

    // two kernel versions: 61 CVEs, 48 of them in both, and the one in openssl
    const perMinion = [
      ['alma-01', 3, 2],
      ['web-01', 62, 110],
      ['web-02', 62, 110],
    ]
    const all = await report()
    expect(all.totals).toEqual({ cves: 62 + 2, findings: 110 + 110 + 2 })
    expect(rows(all.minions)).toEqual(perMinion)
    // a finding is a row of the export
    expect(await exported()).toBe(222)
    expect(rows((await report('?only=minions')).minions)).toEqual(perMinion)
    const one = (await (await get('/vulns/minions/web-01')).json()) as { minion: Counted; findings: unknown[] }
    expect(rows([one.minion])).toEqual([['web-01', 62, 110]])
    expect(one.findings).toHaveLength(110)

    // someone who sees only some minions gets the numbers of those
    visible = new Set(['alma-01'])
    const scoped = await report()
    expect(scoped.totals).toEqual({ cves: 3, findings: 2 })
    expect(rows(scoped.minions)).toEqual([['alma-01', 3, 2]])
    expect(await exported()).toBe(2)
  })

  it('reports per minion and per vulnerability, to signed-in users with a role', async () => {
    const opened = await openTestDatabase(dialect)
    close = opened.close
    const { db, schema } = opened
    const args = JSON.stringify([INVENTORY_SCRIPT, { __kwarg__: true, ...INVENTORY_KWARG }])
    const at = new Date(NOW - 3600_000)
    await db.insert(schema.job).values({ jid: '1', fun: 'cmd.run', args, target: '*', targetType: 'glob', minions: '[]', startedAt: at })
    const debian = inventory('debian\t12\t12', 'openssl\t3.0.11-1~deb12u2\tlibssl3', 'bash\t5.2.15-2\tbash')
    await db.insert(schema.jobReturn).values([
      { jid: '1', minion: 'web', ret: JSON.stringify(debian), retcode: 0, success: true, returnedAt: at },
      { jid: '1', minion: 'db', ret: JSON.stringify(inventory('debian\t12\t12', 'bash\t5.2.15-2\tbash')), retcode: 0, success: true, returnedAt: at },
    ])
    const svc = new VulnService(db, schema, fakeOsv({ 'openssl@3.0.11-1~deb12u2': ['DEBIAN-CVE-2024-1'], 'bash@5.2.15-2': ['DEBIAN-CVE-2024-2'] }, {
      'DEBIAN-CVE-2024-1': { id: 'DEBIAN-CVE-2024-1', details: 'Bad thing', severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }], affected: [{ package: { name: 'openssl', ecosystem: 'Debian:12' }, ranges: [{ type: 'ECOSYSTEM', events: [{ introduced: '0' }, { fixed: '3.0.15-1~deb12u1' }] }] }] },
      'DEBIAN-CVE-2024-2': { id: 'DEBIAN-CVE-2024-2', details: 'Unfixed thing', affected: [{ ecosystem_specific: { urgency: 'unimportant' } }] },
    }).client, { now: () => NOW })
    const app = new Hono<Env>()
    app.use('*', async (c, next) => {
      const [name, role] = (c.req.header('x-user') ?? '').split(':')
      c.set('user', name ? { id: name, name, username: name, role } : null)
      await next()
    })
    const audited: Array<{ username: string; fun: string; target?: string | null; outcome: string; args?: string | null }> = []
    app.route('/api', vulnRoutes({ vulns: svc, audit: async (row) => audited.push(row) }))
    const get = async (path: string, user = 'ann:viewer') => {
      const res = await app.request(`/api${path}`, { headers: { 'x-user': user } })
      return { status: res.status, body: (await res.json()) as Record<string, unknown> }
    }

    expect((await get('/vulns', '')).status).toBe(401)
    expect((await get('/vulns/minions/web', 'bob:none')).status).toBe(403)

    const all = await get('/vulns')
    expect(all.status).toBe(200)
    expect(all.body.vulns).toEqual([
      { id: 'DEBIAN-CVE-2024-1', cves: ['CVE-2024-1'], severity: 'critical', score: 9.8, summary: 'Bad thing', packages: ['openssl'], kernel: null, minions: 1, fixable: 1, dueAt: null, overdue: 0 },
      { id: 'DEBIAN-CVE-2024-2', cves: ['CVE-2024-2'], severity: 'low', score: null, summary: 'Unfixed thing', packages: ['bash'], kernel: null, minions: 2, fixable: 0, dueAt: null, overdue: 0 },
    ])
    expect((all.body.minions as { minion: string; counts: object }[]).map((m) => [m.minion, m.counts])).toEqual([
      ['db', { critical: 0, high: 0, medium: 0, low: 1, unknown: 0, fixable: 0, inactive: 0 }],
      ['web', { critical: 1, high: 0, medium: 0, low: 1, unknown: 0, fixable: 1, inactive: 0 }],
    ])
    expect(all.body.totals).toEqual({ cves: 2, findings: 3 })
    expect((await get('/vulns?only=minions&wait=0')).body.vulns).toEqual([])

    // each day's totals are kept for the trend
    const today = new Date(NOW).toISOString().slice(0, 10)
    expect((await get('/vulns/trend')).body.days).toEqual([{ day: today, critical: 1, high: 0, medium: 0, low: 1, unknown: 0, fixable: 1, minions: 2, affected: 2 }])
    expect((await get('/vulns/trend', '')).status).toBe(401)

    // where a package is installed, by source or installed package name
    expect((await get('/vulns/packages?q=bash')).body).toEqual({
      updating: false,
      total: 1,
      minions: 2,
      packages: [{ name: 'bash', version: '5.2.15-2', ecosystem: 'Debian:12', os: 'debian 12', binaries: ['bash'], minions: ['db', 'web'] }],
    })
    expect((await get('/vulns/packages?q=LIBSSL')).body.packages).toMatchObject([{ name: 'openssl', binaries: ['libssl3'], minions: ['web'] }])
    expect((await get('/vulns/packages?q=a')).status).toBe(400)
    // everything installed on one minion, with its vulnerabilities
    expect((await get('/vulns/minions/web/packages')).body).toMatchObject({
      minion: 'web',
      os: 'debian 12',
      packages: [
        { name: 'bash', version: '5.2.15-2', binaries: ['bash'], vulns: 1, fixable: 0, worst: 'low' },
        { name: 'openssl', version: '3.0.11-1~deb12u2', binaries: ['libssl3'], vulns: 1, fixable: 1, worst: 'critical' },
      ],
    })
    expect((await get('/vulns/minions/nope/packages')).status).toBe(404)
    expect((await get('/vulns/packages?q=bash', '')).status).toBe(401)

    const web = await get('/vulns/minions/web')
    expect((web.body.findings as { id: string; fixed: string | null }[]).map((f) => [f.id, f.fixed])).toEqual([
      ['DEBIAN-CVE-2024-1', '3.0.15-1~deb12u1'],
      ['DEBIAN-CVE-2024-2', null],
    ])
    expect((await get('/vulns/minions/nope')).status).toBe(404)
    const byId = await get(`/vulns/by-id/${encodeURIComponent('DEBIAN-CVE-2024-2')}`)
    expect((byId.body.minions as { minion: string }[]).map((m) => m.minion)).toEqual(['db', 'web'])
    expect((await get('/vulns/by-id/X-1')).status).toBe(404)

    // the CSV export, with the page's filters
    const csv = await app.request('/api/vulns/export?severity=critical,low&fix=1', { headers: { 'x-user': 'ann:viewer' } })
    expect(csv.headers.get('content-type')).toBe('text/csv; charset=utf-8')
    expect(csv.headers.get('content-disposition')).toMatch(/^attachment; filename="vulnerabilities-\d{4}-\d{2}-\d{2}\.csv"$/)
    expect((await csv.text()).split('\r\n')).toEqual([
      'minion,os,package,installed_packages,installed_version,vulnerability,cves,severity,cvss,fixed_in,fix_due,summary,inventory_at,kernel',
      `web,debian 12,openssl,libssl3,3.0.11-1~deb12u2,DEBIAN-CVE-2024-1,CVE-2024-1,critical,9.8,3.0.15-1~deb12u1,,Bad thing,${at.toISOString()},`,
      '',
    ])
    const everything = await (await app.request('/api/vulns/export', { headers: { 'x-user': 'ann:viewer' } })).text()
    expect(everything.trim().split('\r\n').slice(1).map((l) => l.split(',').slice(0, 3).join(','))).toEqual(['db,debian 12,bash', 'web,debian 12,openssl', 'web,debian 12,bash'])
    expect((await app.request('/api/vulns/export')).status).toBe(401)

    // what a pending upgrade fixes, by installed (binary) package, for the Patches page
    expect((await get('/vulns/fixes')).body.minions).toEqual({ web: { ecosystem: 'Debian:12', packages: { libssl3: [{ id: 'DEBIAN-CVE-2024-1', severity: 'critical', fixed: '3.0.15-1~deb12u1' }] } } })
    expect((await get('/vulns/fixes', '')).status).toBe(401)

    // accepting the risk leaves a vulnerability out of the counts, the list and the fixes, not the details
    const post = (body: object, user: string) => app.request('/api/vulns/accepted', { method: 'POST', headers: { 'x-user': user, 'content-type': 'application/json' }, body: JSON.stringify(body) })
    expect((await post({ id: 'DEBIAN-CVE-2024-1', note: 'behind a firewall' }, 'ann:viewer')).status).toBe(403)
    expect((await post({ id: 'DEBIAN-CVE-2024-1' }, 'ops:operator')).status).toBe(400)
    expect((await post({ id: 'DEBIAN-CVE-2024-1', note: 'x', days: 0 }, 'ops:operator')).status).toBe(400)
    expect((await post({ id: 'DEBIAN-CVE-2024-1', note: 'behind a firewall', days: 30 }, 'ops:operator')).status).toBe(201)
    const after = await get('/vulns')
    expect((after.body.vulns as { id: string }[]).map((v) => v.id)).toEqual(['DEBIAN-CVE-2024-2'])
    expect(after.body.accepted).toMatchObject([{ id: 'DEBIAN-CVE-2024-1', vuln: { severity: 'critical' }, packages: ['openssl'], minions: 1, note: 'behind a firewall', acceptedBy: 'ops' }])
    expect((after.body.minions as { minion: string; counts: { critical: number } }[]).find((m) => m.minion === 'web')!).toMatchObject({ counts: { critical: 0 }, cves: 1, findings: 1 })
    expect(after.body.totals).toEqual({ cves: 1, findings: 2 })
    expect((await get('/vulns/fixes')).body.minions).toEqual({})
    // an accepted vulnerability leaves today's totals too
    expect((await get('/vulns/trend')).body.days).toMatchObject([{ day: today, critical: 0, low: 1, fixable: 0 }])
    expect((await get('/vulns/by-id/DEBIAN-CVE-2024-1')).body.acceptance).toMatchObject({ note: 'behind a firewall', acceptedBy: 'ops' })
    expect(vulnScanSummary((await svc.get()).report!, '1', 2).critical).toBe(0)
    const del = (id: string, user: string) => app.request(`/api/vulns/accepted/${id}`, { method: 'DELETE', headers: { 'x-user': user } })
    expect((await del('DEBIAN-CVE-2024-1', 'ann:viewer')).status).toBe(403)
    expect((await del('DEBIAN-CVE-2024-1', 'ops:operator')).status).toBe(200)
    expect((await del('DEBIAN-CVE-2024-1', 'ops:operator')).status).toBe(404)
    // the audit log has who accepted, why, who withdrew, and who wasn't allowed to
    expect(audited.map(({ username, fun, target, outcome, args }) => [username, fun, target, outcome, args ?? null])).toEqual([
      ['ann', 'vulns.accept', 'DEBIAN-CVE-2024-1', 'denied', null],
      ['ops', 'vulns.accept', 'DEBIAN-CVE-2024-1', 'ok', JSON.stringify({ note: 'behind a firewall', days: 30 })],
      ['ann', 'vulns.unaccept', 'DEBIAN-CVE-2024-1', 'denied', null],
      ['ops', 'vulns.unaccept', 'DEBIAN-CVE-2024-1', 'ok', null],
    ])
    // an expired acceptance no longer counts
    await db.insert(schema.vulnAcceptance).values({ vulnId: 'DEBIAN-CVE-2024-1', note: 'old', acceptedBy: 'ops', acceptedAt: new Date(NOW - 2 * 86400_000), expiresAt: new Date(NOW - 86400_000) })
    expect(((await get('/vulns')).body.vulns as unknown[]).length).toBe(2)
    await db.delete(schema.vulnAcceptance)

    // what a scheduled scan reports
    const { report } = await svc.get()
    const summary = vulnScanSummary(report!, '1', 3)
    expect(summary).toEqual({ scanned: 2, notCovered: 0, affected: 1, critical: 1, high: 0, fixable: 1, inactive: 0, noreturn: 1 })
    expect(vulnMessage('nightly', '*', summary, null)).toMatchObject({ title: 'Vulnerabilities "nightly": 1 critical on 1 minion, 1 with a fix', severity: 'error', lines: ['Target: *', '1 minion did not return'] })
    expect(vulnMessage('nightly', '*', { ...summary, critical: 0, affected: 0, fixable: 0 }, null).title).toBe('Vulnerabilities "nightly": nothing critical or high on 2 minions')
  })
})
