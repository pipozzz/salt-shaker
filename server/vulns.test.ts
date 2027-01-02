import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { INVENTORY_KWARG, INVENTORY_SCRIPT } from '../src/lib/inventory'
import { vulnRoutes } from './routes/vulns'
import { deadlineMessages, vulnMessage } from './summaries'
import { openTestDatabase, testDialects } from './testdb'
import type { Env } from './types'
import { cvss3Score, ecosystemFor, findingTotals, OsvClient, parseFixDeadlines, parseInventory, severityCounts, VulnService, vulnInfo, vulnScanSummary } from './vulns'

const inventory = (os: string, ...pkgs: string[]) => [`os\t${os}`, ...pkgs.map((p) => `pkg\t${p}`), ''].join('\n')

describe('parseInventory', () => {
  it('reads the OS and merges binary packages built from the same source', () => {
    const inv = parseInventory(inventory('debian\t12\t12 (bookworm)', 'openssl\t3.0.11-1~deb12u2\tlibssl3', 'openssl\t3.0.11-1~deb12u2\topenssl', 'bash\t5.2.15-2+b2\tbash'))
    expect(inv).toEqual({
      os: { id: 'debian', versionId: '12', version: '12 (bookworm)' },
      ecosystem: 'Debian:12',
      packages: [
        { name: 'openssl', version: '3.0.11-1~deb12u2', binaries: ['libssl3', 'openssl'] },
        { name: 'bash', version: '5.2.15-2+b2', binaries: ['bash'] },
      ],
    })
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
  it('counts a vulnerability once, with a fix when any of the packages it is in has one', () => {
    const vuln = { id: 'CVE-1', summary: '', cves: [], severity: 'high' as const, score: null, fixed: {} }
    const inPackage = (name: string, fixed: string | null) => ({ vuln, package: name, version: '1', binaries: [name], fixed })
    expect(severityCounts([inPackage('binutils', null), inPackage('gdb', '2')])).toMatchObject({ high: 1, fixable: 1 })
    expect(severityCounts([inPackage('gdb', '2'), inPackage('binutils', null)])).toMatchObject({ high: 1, fixable: 1 })
  })
})

describe('findingTotals', () => {
  const finding = (id: string, cves: string[], version = '1') => ({ vuln: { id, summary: '', cves, severity: 'high' as const, score: null, fixed: {} }, package: 'openssl', version, binaries: [], fixed: null })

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

const NOW = Date.UTC(2026, 10, 1, 11)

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
 * of its CVEs are in both and none has a fix yet, and openssl is the one package to upgrade.
 * `affects` and `records` go to fakeOsv().
 */
function patchedUbuntu() {
  const ratings = ['critical', 'high', 'medium', 'medium', 'low', 'negligible']
  const kernel = Array.from({ length: 60 }, (_, i) => ({ id: `UBUNTU-CVE-2026-${40001 + i}`, rating: ratings[i % ratings.length] }))
  const openssl = 'UBUNTU-CVE-2026-50001'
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
      'ubuntu\t26.04\t26.04 LTS (Resolute Raccoon)',
      'linux\t7.0.0-48.48\tlinux-modules-7.0.0-48-generic',
      'linux\t7.0.0-48.48\tlinux-headers-7.0.0-48-generic',
      'linux\t7.0.0-56.56\tlinux-modules-7.0.0-56-generic',
      'linux\t7.0.0-56.56\tlinux-headers-7.0.0-56-generic',
      'linux\t7.0.0-56.56\tlinux-libc-dev',
      'openssl\t3.5.5-1ubuntu3\tlibssl3t64',
      'bash\t5.3-2ubuntu1\tbash',
    ),
    /** the kernel CVEs without a fix: all of them in -48, the first 48 in -56 too */
    unfixed: ids,
    /** the one with a fix on 26.04, and none on 24.04 */
    fixable: openssl,
    affects: { 'linux@7.0.0-48.48': ids, 'linux@7.0.0-56.56': ids.slice(0, 48), 'openssl@3.5.5-1ubuntu3': [openssl] } as Record<string, string[]>,
    records: Object.fromEntries(
      [
        ...kernel.map((k) => record(k.id, k.rating, 'A flaw in the kernel', [['Ubuntu:26.04:LTS', 'linux']])),
        record(openssl, 'high', 'A flaw in openssl', [['Ubuntu:26.04:LTS', 'openssl', '3.5.5-1ubuntu3.1'], ['Ubuntu:24.04:LTS', 'openssl']]),
      ].map((r) => [r.id, r]),
    ),
  }
}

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
    expect(severityCounts(by.web.findings)).toEqual({ critical: 1, high: 0, medium: 0, low: 1, unknown: 0, fixable: 1 })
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
  async function scanned(inventories: Record<string, string>, osv: ReturnType<typeof fakeOsv>, visibleTo?: () => Promise<Set<string> | null>) {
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
    app.route('/api', vulnRoutes({ vulns: new VulnService(db, schema, osv.client, { now: () => NOW }), visibleTo }))
    return (path: string) => app.request(`/api${path}`)
  }

  it('tells what a fully updated Ubuntu host can fix now from what has no fix yet, in the report and the export', async () => {
    const host = patchedUbuntu()
    // the same openssl vulnerability on an older release, which has no fix for it yet
    const old = inventory('ubuntu\t24.04\t24.04.3 LTS (Noble Numbat)', 'openssl\t3.0.13-0ubuntu3.6\tlibssl3t64')
    const get = await scanned({ 'web-01': host.inventory, 'old-01': old }, fakeOsv({ ...host.affects, 'openssl@3.0.13-0ubuntu3.6': [host.fixable] }, host.records))

    const { vulns, minions } = (await (await get('/vulns')).json()) as { vulns: { id: string; severity: string; packages: string[]; minions: number; fixable: number }[]; minions: { minion: string; counts: object }[] }
    // a fix on one of its two minions is a fix
    expect(vulns.filter((v) => v.fixable > 0)).toMatchObject([{ id: host.fixable, severity: 'high', packages: ['openssl'], minions: 2, fixable: 1 }])
    const unfixed = vulns.filter((v) => v.fixable === 0)
    expect(unfixed.map((v) => v.id).sort()).toEqual(host.unfixed)
    expect(unfixed.filter((v) => v.severity === 'critical')).toHaveLength(10)
    expect(unfixed.filter((v) => v.severity === 'high')).toHaveLength(10)
    // two kernel versions, each vulnerability counted once
    expect(minions.map((m) => [m.minion, m.counts])).toEqual([
      ['old-01', { critical: 0, high: 1, medium: 0, low: 0, unknown: 0, fixable: 0 }],
      ['web-01', { critical: 10, high: 11, medium: 20, low: 20, unknown: 0, fixable: 1 }],
    ])

    // the export has a row per minion and installed version, so there it's whether that minion has a fix
    const rows = async (query: string) => (await (await get(`/vulns/export${query}`)).text()).trim().split('\r\n').slice(1).map((l) => l.split(','))
    const installed = (list: string[][]) => [...new Set(list.map(([minion, , pkg, , version]) => `${minion} ${pkg} ${version}`))]
    const [fix, noFix, all] = [await rows('?fix=1'), await rows('?fix=0'), await rows('')]
    expect(fix.map((r) => [r[0], r[2], r[5], r[9]])).toEqual([['web-01', 'openssl', host.fixable, '3.5.5-1ubuntu3.1']])
    expect(installed(noFix).sort()).toEqual(['old-01 openssl 3.0.13-0ubuntu3.6', 'web-01 linux 7.0.0-48.48', 'web-01 linux 7.0.0-56.56'])
    expect(noFix.every((r) => r[9] === '')).toBe(true)
    expect([fix.length, noFix.length, all.length]).toEqual([1, 1 + 60 + 48, 110])
    // with the other filters, and anything but 0 and 1 is no filter
    expect(await rows('?fix=0&severity=high&q=openssl')).toHaveLength(1)
    expect(await rows('?fix=no')).toHaveLength(110)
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
    const get = await scanned({ 'web-01': host.inventory, 'web-02': host.inventory, 'alma-01': alma }, osv, async () => visible)
    type Counted = { minion: string; cves: number; findings: number }
    const report = async (query = '') => (await (await get(`/vulns${query}`)).json()) as { totals: object; minions: Counted[] }
    const rows = (list: Counted[]) => list.map((m) => [m.minion, m.cves, m.findings])
    const exported = async () => (await (await get('/vulns/export')).text()).trim().split('\r\n').length - 1

    // two kernel versions: 60 CVEs, 48 of them in both, and the one in openssl
    const perMinion = [
      ['alma-01', 3, 2],
      ['web-01', 61, 109],
      ['web-02', 61, 109],
    ]
    const all = await report()
    expect(all.totals).toEqual({ cves: 61 + 2, findings: 109 + 109 + 2 })
    expect(rows(all.minions)).toEqual(perMinion)
    // a finding is a row of the export
    expect(await exported()).toBe(220)
    expect(rows((await report('?only=minions')).minions)).toEqual(perMinion)
    const one = (await (await get('/vulns/minions/web-01')).json()) as { minion: Counted; findings: unknown[] }
    expect(rows([one.minion])).toEqual([['web-01', 61, 109]])
    expect(one.findings).toHaveLength(109)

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
      { id: 'DEBIAN-CVE-2024-1', cves: ['CVE-2024-1'], severity: 'critical', score: 9.8, summary: 'Bad thing', packages: ['openssl'], minions: 1, fixable: 1, dueAt: null, overdue: 0 },
      { id: 'DEBIAN-CVE-2024-2', cves: ['CVE-2024-2'], severity: 'low', score: null, summary: 'Unfixed thing', packages: ['bash'], minions: 2, fixable: 0, dueAt: null, overdue: 0 },
    ])
    expect((all.body.minions as { minion: string; counts: object }[]).map((m) => [m.minion, m.counts])).toEqual([
      ['db', { critical: 0, high: 0, medium: 0, low: 1, unknown: 0, fixable: 0 }],
      ['web', { critical: 1, high: 0, medium: 0, low: 1, unknown: 0, fixable: 1 }],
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
      'minion,os,package,installed_packages,installed_version,vulnerability,cves,severity,cvss,fixed_in,fix_due,summary,inventory_at',
      `web,debian 12,openssl,libssl3,3.0.11-1~deb12u2,DEBIAN-CVE-2024-1,CVE-2024-1,critical,9.8,3.0.15-1~deb12u1,,Bad thing,${at.toISOString()}`,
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
    expect(summary).toEqual({ scanned: 2, notCovered: 0, affected: 1, critical: 1, high: 0, fixable: 1, noreturn: 1 })
    expect(vulnMessage('nightly', '*', summary, null)).toMatchObject({ title: 'Vulnerabilities "nightly": 1 critical on 1 minion, 1 with a fix', severity: 'error', lines: ['Target: *', '1 minion did not return'] })
    expect(vulnMessage('nightly', '*', { ...summary, critical: 0, affected: 0, fixable: 0 }, null).title).toBe('Vulnerabilities "nightly": nothing critical or high on 2 minions')
  })
})
