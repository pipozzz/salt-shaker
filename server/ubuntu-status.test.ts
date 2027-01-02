import { readFileSync } from 'node:fs'
import { inspect } from 'node:util'
import { describe, expect, it } from 'vitest'
import { codenameOf, cveOf, parseUbuntuVexUrl, UBUNTU_VEX_URL, ubuntuStatus, UbuntuVexClient, type VexFile } from './ubuntu-status'

const real = (cve: string) => JSON.parse(readFileSync(new URL(`./fixtures/ubuntu-vex/${cve}.json`, import.meta.url), 'utf8')) as VexFile

describe('ubuntuStatus', () => {
  const [ignored, kernel, openssl] = ['CVE-2012-4542', 'CVE-2026-161745', 'CVE-2026-95690'].map(real)
  const LINUX = 'pkg:deb/ubuntu/linux@7.0.0-56.56?arch=source&distro=resolute'
  const file = (statement: object, id = LINUX) => ({ statements: [{ products: [{ '@id': id }], ...statement }] }) as VexFile

  it("reads each of Canonical's wordings", () => {
    expect(ubuntuStatus(ignored, 'resolute', 'linux')).toBe('ignored')
    expect(ubuntuStatus(kernel, 'resolute', 'linux')).toBe('pending')
    expect(ubuntuStatus(kernel, 'jammy', 'linux')).toBe('needed')
    expect(ubuntuStatus(openssl, 'resolute', 'openssl')).toBe('deferred')
    expect(ubuntuStatus(openssl, 'noble', 'edk2')).toBe('needs-triage')
    expect(ubuntuStatus(openssl, 'noble', 'nodejs')).toBe('not_affected')
  })

  it('goes by the source package and the release itself, not by a binary one or a service for it', () => {
    // one CVE, three statuses on one release
    expect(['linux-hwe-6.8', 'linux-hwe-6.5', 'linux-aws'].map((p) => ubuntuStatus(kernel, 'jammy', p))).toEqual(['pending', 'ignored', 'needed'])
    // a binary package of amd64
    expect(ubuntuStatus(openssl, 'jammy', 'libssl3')).toBe('unknown')
    // not in the file, or not for that release
    expect(ubuntuStatus(kernel, 'resolute', 'openssl')).toBe('unknown')
    expect(ubuntuStatus(kernel, 'questing', 'linux')).toBe('unknown')
    expect(ubuntuStatus(kernel, 'resolute', 'linu')).toBe('unknown')
  })

  it('says what is only there under Ubuntu Pro, and when it has no fix there either', () => {
    // esm-apps/jammy, esm-infra/focal
    expect(ubuntuStatus(openssl, 'jammy', 'nodejs')).toBe('pro')
    expect(ubuntuStatus(kernel, 'focal', 'linux-aws-5.15')).toBe('pro')
    const under = (distro: string, status: string, action_statement = '') => ubuntuStatus(file({ status, action_statement }, `pkg:deb/ubuntu/vlc@3.0.20-3build6?arch=source&distro=${distro}`), 'noble', 'vlc')
    expect(under('esm-apps/noble', 'affected', 'the Ubuntu Security Team has decided to not fix it. ')).toBe('ignored')
    expect(under('esm-apps/noble', 'affected', 'it is being actively worked on. ')).toBe('pro')
    expect(under('esm-apps/noble', 'fixed')).toBe('pro')
    // for another release, or another kind of build
    for (const distro of ['esm-apps/jammy', 'fips-updates/noble', 'realtime/noble']) expect(under(distro, 'fixed'), distro).toBe('unknown')
    // the release's own status goes first, wherever it is in the file
    const both = { statements: [...file({ status: 'fixed' }, 'pkg:deb/ubuntu/vlc@1?arch=source&distro=esm-apps/noble').statements, ...file({ status: 'under_investigation' }, 'pkg:deb/ubuntu/vlc@1?arch=source&distro=noble').statements] }
    expect(ubuntuStatus(both, 'noble', 'vlc')).toBe('needs-triage')
  })

  it("doesn't take a package that isn't in the release for one that isn't affected", () => {
    // linux-lowlatency is not_affected on trusty, because it "does not exist in the archive"
    expect(ubuntuStatus(kernel, 'trusty', 'linux-lowlatency')).toBe('unknown')
    expect(ubuntuStatus(ignored, 'xenial', 'linux-azure-edge')).toBe('unknown')
  })

  it('falls back to the plain VEX status when the wording is another one', () => {
    const of = (status: string, text?: string) => ubuntuStatus(file({ status, action_statement: text, status_notes: text, impact_statement: text }), 'resolute', 'linux')
    expect(of('affected', 'This package will be looked after by the Ubuntu Security Team.')).toBe('affected')
    expect(of('affected')).toBe('affected')
    expect(of('not_affected', 'Nothing to see here')).toBe('not_affected')
    expect(of('fixed', 'This package (for the given release) was vulnerable, but an update has been uploaded and published.')).toBe('fixed')
    expect(of('under_investigation', 'Still reading.')).toBe('needs-triage')
    // one that VEX doesn't have
    expect(of('resolved', 'currently deferred')).toBe('unknown')
  })

  it("isn't misled by what people wrote after the sentence", () => {
    const notes = 'CVE Notes / justification: upstream decided to not fix it, and it is being actively worked on; currently deferred. This is vulnerable to the CVE and needs fixing'
    const of = (status: string, field: string, text: string) => ubuntuStatus(file({ status, [field]: `${text}${notes}` }), 'resolute', 'linux')
    expect(of('affected', 'action_statement', 'This package (for the given release) is vulnerable to the CVE and needs fixing. ')).toBe('needed')
    expect(of('affected', 'action_statement', 'This package (for the given release) is vulnerable to the CVE, needs fixing, and it is being actively worked on. ')).toBe('pending')
    expect(of('affected', 'action_statement', '')).toBe('affected')
    expect(of('under_investigation', 'status_notes', '')).toBe('needs-triage')
    expect(of('not_affected', 'impact_statement', '')).toBe('not_affected')
    // in another field than the one with the sentence
    expect(of('affected', 'status_notes', 'decided to not fix it')).toBe('affected')
  })

  it('reads encoded names and versions', () => {
    const status = { status: 'affected', action_statement: 'This package (for the given release) is vulnerable to the CVE and needs fixing.' }
    expect(ubuntuStatus(file(status, 'pkg:deb/ubuntu/gtk%2B3.0@3.24.52-1%7Eubuntu1?arch=source&distro=resolute'), 'resolute', 'gtk+3.0')).toBe('needed')
    expect(ubuntuStatus(file(status, 'pkg:deb/ubuntu/gtk+3.0@3.24.52-1?distro=resolute&arch=source'), 'resolute', 'gtk+3.0')).toBe('needed')
    expect(ubuntuStatus(file(status, 'pkg:deb/ubuntu/100%@1?arch=source&distro=resolute'), 'resolute', 'gtk+3.0')).toBe('unknown')
  })
})

describe('codenameOf', () => {
  it('takes the codename from the version in /etc/os-release', () => {
    expect(codenameOf('24.04.1 LTS (Noble Numbat)')).toBe('noble')
    expect(codenameOf('26.04 LTS (Resolute Raccoon)')).toBe('resolute')
    expect(codenameOf('24.10 (Oracular Oriole)')).toBe('oracular')
    expect(codenameOf('14.04.6 LTS, Trusty Tahr')).toBe('trusty')
    expect(codenameOf('26.04 LTS')).toBeNull()
    expect(codenameOf('')).toBeNull()
  })
})

describe('cveOf', () => {
  it('is the only CVE of a record, or the one in its id', () => {
    expect(cveOf({ id: 'UBUNTU-CVE-2026-1', cves: ['CVE-2026-1'] })).toBe('CVE-2026-1')
    expect(cveOf({ id: 'UBUNTU-CVE-2026-1', cves: ['CVE-2026-2', 'CVE-2026-1'] })).toBe('CVE-2026-1')
    expect(cveOf({ id: 'UBUNTU-X', cves: ['CVE-2026-2', 'CVE-2026-1'] })).toBeNull()
    expect(cveOf({ id: 'UBUNTU-X', cves: [] })).toBeNull()
  })
})

describe('parseUbuntuVexUrl', () => {
  it("is Canonical's address unless set, or off", () => {
    expect(parseUbuntuVexUrl(undefined)).toBe(UBUNTU_VEX_URL)
    // a compose file passing on an unset variable
    expect(parseUbuntuVexUrl('')).toBe(UBUNTU_VEX_URL)
    expect(parseUbuntuVexUrl(' https://mirror.test/vex/cve// ')).toBe('https://mirror.test/vex/cve')
    expect(parseUbuntuVexUrl('off')).toBeNull()
    expect(parseUbuntuVexUrl(' OFF ')).toBeNull()
    expect(parseUbuntuVexUrl('http://10.0.0.5:8081/vex')).toBe('http://10.0.0.5:8081/vex')
  })

  it("refuses what can't be one, and one with a password, without repeating it", () => {
    for (const value of ['https://mirror:s3cret@vex.test/vex/cve', 'https://s3cret@vex.test', 'ftp://vex.test/s3cret', 'file:///s3cret', 'vex.test/s3cret', 'https://s3cret:x', 'of s3cret']) {
      let said = ''
      try {
        parseUbuntuVexUrl(value)
      } catch (e) {
        // all of it, as a server that doesn't start logs it
        said = inspect(e)
      }
      expect(said, value).toContain('UBUNTU_VEX_URL must be an http or https address without a user name or password, or off')
      expect(said.split('\n')[0], value).not.toContain('s3cret')
      expect(said, value).not.toContain('input')
    }
  })
})

describe('UbuntuVexClient', () => {
  const asked: { url: string; etag: string | null }[] = []
  const client = (answer: () => Response | Promise<Response>) =>
    new UbuntuVexClient('https://vex.test/vex/cve', async (url, init) => {
      asked.push({ url, etag: new Headers(init?.headers).get('if-none-match') })
      return answer()
    })

  it('asks for the file of a CVE by its year, and says nothing else', async () => {
    asked.length = 0
    const got = await client(() => Response.json(real('CVE-2012-4542'), { headers: { etag: 'W/"1"' } })).file('CVE-2012-4542')
    expect(got).toMatchObject({ etag: 'W/"1"', file: { statements: [{ status: 'affected' }, { status: 'not_affected' }] } })
    expect(await client(() => new Response(null, { status: 304 })).file('CVE-2026-161745', 'W/"1"')).toBe('unchanged')
    expect(asked).toEqual([
      { url: 'https://vex.test/vex/cve/2012/CVE-2012-4542.json', etag: null },
      { url: 'https://vex.test/vex/cve/2026/CVE-2026-161745.json', etag: 'W/"1"' },
    ])
  })

  it('tells a CVE without a file from a server that fails or refuses', async () => {
    const of = (answer: () => Response | Promise<Response>) => client(answer).file('CVE-2026-1')
    expect(await of(() => new Response('404: Not Found', { status: 404 }))).toBeNull()
    await expect(of(() => new Response('', { status: 503 }))).rejects.toMatchObject({ message: 'vex.test answered 503', refused: false })
    await expect(of(() => new Response('', { status: 429 }))).rejects.toMatchObject({ message: 'vex.test answered 429', refused: true })
    await expect(of(() => new Response('', { status: 403 }))).rejects.toMatchObject({ message: 'vex.test answered 403', refused: false })
    // a proxy's own page, or something else that isn't one of these files
    await expect(of(() => new Response('<html>Blocked'))).rejects.toMatchObject({ message: "vex.test sent something that isn't a VEX file", refused: false })
    await expect(of(() => Response.json({ message: 'moved' }))).rejects.toThrow("isn't a VEX file")
    // cut off while it was read
    const cut = () => new Response(new ReadableStream({ start: (c) => c.error(new Error('The operation was aborted due to timeout')) }))
    await expect(of(cut)).rejects.toThrow('aborted due to timeout')
    // fetch itself only says that it failed
    const offline = () => Promise.reject(new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND vex.test') }))
    await expect(of(offline)).rejects.toThrow('getaddrinfo ENOTFOUND vex.test')
  })

  it('never repeats the address in an error, as it is shown to everyone', async () => {
    const quoting = 'Failed to parse URL from https://mirror:s3cret@vex.test/vex/cve'
    const answers = [
      () => Promise.reject(new TypeError(quoting)),
      () => Promise.reject(new TypeError('fetch failed', { cause: new Error(quoting) })),
      // a redirect that goes wrong while the body is read
      () => new Response(new ReadableStream({ start: (c) => c.error(new Error(quoting)) })),
      () => new Response(new ReadableStream({ start: (c) => c.error(new Error(quoting)) }), { status: 404 }),
    ]
    for (const answer of answers) await expect(client(answer).file('CVE-2026-1')).rejects.toMatchObject({ message: "vex.test couldn't be read", refused: false })
    // fetch's own, which refuses this one before it connects
    await expect(new UbuntuVexClient('https://mirror:s3cret@vex.invalid/vex/cve').file('CVE-2026-1')).rejects.toMatchObject({ message: "vex.invalid couldn't be read" })
  })
})
