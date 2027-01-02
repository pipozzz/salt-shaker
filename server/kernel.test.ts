import { describe, expect, it } from 'vitest'
import { kernelsOf, runningKernel } from './kernel'
import { parseInventory } from './vulns'

/** What the inventory script printed: `os`, then what `uname -r` said, then "source version binary" lines. */
const scan = (os: string, uname: string | null, lines: string[]) =>
  [`os\t${os}`, ...(uname === null ? [] : [`kernel\t${uname}`]), ...lines.map((l) => `pkg\t${l.split(' ').join('\t')}`), ''].join('\n')

/** What each package version of a kernel is, as `name version`; null when the inventory doesn't tell. */
function classes(os: string, uname: string | null, lines: string[]) {
  const inv = parseInventory(scan(os, uname, lines))!
  const kernels = kernelsOf(inv)
  if (!kernels) return null
  const all = Object.fromEntries(inv.packages.flatMap((p) => (kernels.of(p) ? [[`${p.name} ${p.version}`, kernels.of(p)]] : [])))
  // the packages that OSV.dev is asked about for the running kernel
  expect(kernels.running.map((p) => `${p.name} ${p.version}`)).toEqual(Object.keys(all).filter((k) => all[k] === 'running'))
  return all
}

/** the host's kernel, as a container sees it */
const CONTAINER = '6.10.14-linuxkit'

describe('the running kernel on Ubuntu', () => {
  const OS = 'ubuntu\t26.04\t26.04 LTS (Resolute Raccoon)'
  // the current kernel's libc headers, an older kernel, and a newer one from the hardware enablement stack
  const RESOLUTE = [
    'util-linux 2.41.3-3ubuntu2.2 mount',
    'linux-base 4.15ubuntu5 linux-base',
    'linux-firmware 20260319.git217ca6e4-0ubuntu1 linux-firmware',
    'linux-hwe-7.3 7.3.0-23.23~26.04.1 linux-headers-7.3.0-23-generic',
    'linux-hwe-7.3 7.3.0-23.23~26.04.1 linux-hwe-7.3-headers-7.3.0-23',
    'linux-signed 7.0.0-48.48 linux-image-7.0.0-48-generic',
    'linux-signed-hwe-7.3 7.3.0-23.23~26.04.1 linux-image-7.3.0-23-generic',
    'linux 7.0.0-56.56 linux-libc-dev',
    'linux-main-signed 7.0.0-48.48 linux-main-modules-zfs-7.0.0-48-generic',
    'linux-main-signed-hwe-7.3 7.3.0-23.23~26.04.1 linux-main-modules-zfs-7.3.0-23-generic',
    'linux 7.0.0-48.48 linux-modules-7.0.0-48-generic',
    'linux-hwe-7.3 7.3.0-23.23~26.04.1 linux-modules-7.3.0-23-generic',
  ]

  it('is the one whose image or modules are for uname -r', () => {
    expect(classes(OS, '7.3.0-23-generic', RESOLUTE)).toEqual({
      'linux-hwe-7.3 7.3.0-23.23~26.04.1': 'running',
      'linux-signed-hwe-7.3 7.3.0-23.23~26.04.1': 'running',
      'linux 7.0.0-48.48': 'other',
      'linux-signed 7.0.0-48.48': 'other',
      'linux 7.0.0-56.56': 'not-a-kernel',
    })
  })

  it('is the old one until the minion reboots', () => {
    expect(classes(OS, '7.0.0-48-generic', RESOLUTE)).toEqual({
      'linux-hwe-7.3 7.3.0-23.23~26.04.1': 'other',
      'linux-signed-hwe-7.3 7.3.0-23.23~26.04.1': 'other',
      'linux 7.0.0-48.48': 'running',
      'linux-signed 7.0.0-48.48': 'running',
      'linux 7.0.0-56.56': 'not-a-kernel',
    })
  })

  it('is none of them in a container', () => {
    expect(classes(OS, CONTAINER, RESOLUTE)).toEqual({
      'linux-hwe-7.3 7.3.0-23.23~26.04.1': 'other',
      'linux-signed-hwe-7.3 7.3.0-23.23~26.04.1': 'other',
      'linux 7.0.0-48.48': 'other',
      'linux-signed 7.0.0-48.48': 'other',
      'linux 7.0.0-56.56': 'not-a-kernel',
    })
  })

  it('tells two versions of the same source apart', () => {
    const noble = [
      'linux-hwe-7.0 7.0.0-56.56~24.04.1 linux-headers-7.0.0-56-generic',
      'linux-hwe-7.0 7.0.0-56.56~24.04.1 linux-hwe-7.0-headers-7.0.0-56',
      'linux-signed-hwe-7.0 7.0.0-43.43~24.04.1 linux-image-7.0.0-43-generic',
      'linux-signed-hwe-7.0 7.0.0-56.56~24.04.1 linux-image-7.0.0-56-generic',
      'linux 6.8.0-163.163 linux-libc-dev',
      'linux-main-signed-hwe-7.0 7.0.0-43.43~24.04.1 linux-main-modules-zfs-7.0.0-43-generic',
      'linux-hwe-7.0 7.0.0-43.43~24.04.1 linux-modules-7.0.0-43-generic',
      'linux-hwe-7.0 7.0.0-56.56~24.04.1 linux-modules-7.0.0-56-generic',
    ]
    const hwe = (uname: string) => {
      const c = classes('ubuntu\t24.04\t24.04.3 LTS (Noble Numbat)', uname, noble)!
      return [c['linux-hwe-7.0 7.0.0-43.43~24.04.1'], c['linux-hwe-7.0 7.0.0-56.56~24.04.1'], c['linux 6.8.0-163.163']]
    }
    expect(hwe('7.0.0-56-generic')).toEqual(['other', 'running', 'not-a-kernel'])
    expect(hwe('7.0.0-43-generic')).toEqual(['running', 'other', 'not-a-kernel'])
    expect(hwe(CONTAINER)).toEqual(['other', 'other', 'not-a-kernel'])
    // the start of a release isn't the release
    expect(hwe('7.0.0-5-generic')).toEqual(['other', 'other', 'not-a-kernel'])
  })

  it('reads every kind of image, and the headers and tools of a flavour', () => {
    const images = ['linux-image-', 'linux-image-unsigned-', 'linux-image-uc-', 'linux-image-fb-', 'linux-modules-', 'linux-modules-extra-']
    for (const prefix of images) expect(classes(OS, '7.0.0-1016-gcp-64k', [`linux-gcp 7.0.0-1016.18 ${prefix}7.0.0-1016-gcp-64k`]), prefix).toEqual({ 'linux-gcp 7.0.0-1016.18': 'running' })
    const parts = ['linux-headers-7.0.0-38-realtime', 'linux-realtime-headers-7.0.0-38', 'linux-tools-7.0.0-38-realtime', 'linux-realtime-tools-7.0.0-38']
    for (const part of parts) expect(classes(OS, '7.0.0-48-generic', [`linux-realtime 7.0.0-38.38.1 ${part}`]), part).toEqual({ 'linux-realtime 7.0.0-38.38.1': 'not-a-kernel' })
  })

  it('has no class for what only goes with a kernel', () => {
    const others = [
      'linux-meta 7.0.0-56.56 linux-image-generic',
      'linux-meta-nvidia-bos 7.0.0-2027.28 linux-tools-nvidia-bos-7.0',
      'linux-restricted-modules 7.0.0-48.48+1 linux-modules-nvidia-535-7.0.0-48-generic',
      'linux-restricted-signatures 7.0.0-48.48+1 linux-modules-nvidia-580-server-open-7.0.0-48-generic',
      'linux-main-signed 7.0.0-48.48 linux-main-modules-zfs-7.0.0-48-generic',
      'linux-firmware 20260319.git217ca6e4-0ubuntu1 linux-firmware',
      'linux-base 4.15ubuntu5 linux-base',
      'linux-atm 1:2.5.1-5.1 libatm1t64',
      'util-linux 2.41.3-3ubuntu2.2 util-linux',
      'cross-toolchain-base 77ubuntu1 linux-libc-dev-arm64-cross',
    ]
    // and they don't stand in for the kernel either
    expect(classes(OS, '7.0.0-48-generic', others)).toEqual({})
  })
})

describe('the running kernel on Debian', () => {
  const TRIXIE = 'debian\t13\t13 (trixie)'
  const BOOKWORM = 'debian\t12\t12 (bookworm)'

  // the signed images have a source of their own, which OSV has no records for
  it('counts a signed image for the linux version it was built from', () => {
    const lines = [
      'linux-base 4.12.1 linux-base',
      'linux 6.12.124-1 linux-headers-6.12.124+deb13-common-rt',
      'linux 6.12.124-1 linux-headers-6.12.124+deb13-rt-arm64',
      'linux-signed-arm64 6.12.124+1 linux-image-6.12.124+deb13-arm64',
      'linux-signed-arm64 6.12.124+1 linux-image-6.12.124+deb13-rt-arm64',
      'linux 6.12.124-1 linux-kbuild-6.12.124+deb13',
      'linux 6.12.124-1 linux-libc-dev',
      'util-linux 2.41.5-0+deb13u1 mount',
    ]
    // either flavour of the version
    for (const uname of ['6.12.124+deb13-arm64', '6.12.124+deb13-rt-arm64'])
      expect(classes(TRIXIE, uname, lines), uname).toEqual({ 'linux 6.12.124-1': 'running', 'linux-signed-arm64 6.12.124+1': 'running' })
    expect(classes(TRIXIE, CONTAINER, lines)).toEqual({ 'linux 6.12.124-1': 'other', 'linux-signed-arm64 6.12.124+1': 'other' })
    // the image of another version says nothing about these headers
    const older = lines.map((l) => l.replace(/^linux-signed-arm64 6.12.124\+1 (.*)6\.12\.124/, 'linux-signed-arm64 6.12.123+1 $16.12.123'))
    expect(classes(TRIXIE, '6.12.123+deb13-arm64', older)).toEqual({ 'linux 6.12.124-1': 'not-a-kernel', 'linux-signed-arm64 6.12.123+1': 'running' })
  })

  it('tells an old kernel from the running one', () => {
    const lines = [
      'linux 6.1.196-1 linux-headers-6.1.0-60-amd64',
      'linux-signed-amd64 6.1.196+1 linux-image-6.1.0-60-amd64',
      'linux 6.1.197-1 linux-libc-dev',
      'linux-signed-amd64 6.1.197+1 linux-image-6.1.0-61-amd64',
      // the metapackage
      'linux-signed-amd64 6.1.197+1 linux-image-amd64',
    ]
    const linux = (uname: string) => {
      const c = classes(BOOKWORM, uname, lines)!
      return [c['linux 6.1.196-1'], c['linux 6.1.197-1']]
    }
    expect(linux('6.1.0-61-amd64')).toEqual(['other', 'running'])
    expect(linux('6.1.0-60-amd64')).toEqual(['running', 'other'])
    expect(linux(CONTAINER)).toEqual(['other', 'other'])
  })

  it('reads unsigned, cloud and real-time images, and no debug symbols', () => {
    for (const rel of ['6.1.0-61-amd64', '6.1.0-61-cloud-amd64', '6.1.0-61-rt-amd64']) {
      expect(classes(BOOKWORM, rel, [`linux 6.1.197-1 linux-image-${rel}-unsigned`]), rel).toEqual({ 'linux 6.1.197-1': 'running' })
      expect(classes(BOOKWORM, rel, [`linux 6.1.197-1 linux-image-${rel}-dbg`]), rel).toEqual({ 'linux 6.1.197-1': 'not-a-kernel' })
    }
    expect(classes(BOOKWORM, '6.1.0-61-cloud-amd64', ['linux 6.1.197-1 linux-image-6.1.0-61-amd64-unsigned'])).toEqual({ 'linux 6.1.197-1': 'other' })
  })

  it('reads backports, and a newer kernel under its own source name', () => {
    expect(classes(BOOKWORM, '6.12.9+bpo-amd64', ['linux 6.12.9-1~bpo12+1 linux-headers-6.12.9+bpo-amd64', 'linux-signed-amd64 6.12.9+1~bpo12+1 linux-image-6.12.9+bpo-amd64'])).toMatchObject({ 'linux 6.12.9-1~bpo12+1': 'running' })
    expect(classes('debian\t11\t11 (bullseye)', '6.1.0-0.deb11.35-amd64', ['linux-6.1 6.1.137-1~deb11u1 linux-headers-6.1.0-0.deb11.35-amd64', 'linux-signed-6.1-amd64 6.1.137+1~deb11u1 linux-image-6.1.0-0.deb11.35-amd64'])).toMatchObject({
      'linux-6.1 6.1.137-1~deb11u1': 'running',
    })
  })
})

describe('the running kernel on AlmaLinux and Rocky Linux', () => {
  const EL9 = 'almalinux\t9.9\t9.9 (Chartreuse Bobcat)'
  const [OLD, NEW] = ['5.14.0-741.37.1.el9_9', '5.14.0-741.38.1.el9_9']
  const pkg = (name: string, version: string) => `${name} ${version} ${name}`
  const HOST = [
    pkg('kernel-modules-core', OLD),
    pkg('kernel-core', OLD),
    pkg('kernel-modules-core', NEW),
    pkg('kernel-core', NEW),
    pkg('kernel-modules', NEW),
    pkg('kernel', NEW),
    pkg('kernel-tools-libs', NEW),
    pkg('kernel-tools', NEW),
    pkg('kernel-headers', NEW),
    pkg('perf', NEW),
    pkg('bpftool', '7.5.0-805.el9'),
  ]
  const PARTS = { [`kernel-tools-libs ${NEW}`]: 'not-a-kernel', [`kernel-tools ${NEW}`]: 'not-a-kernel', [`kernel-headers ${NEW}`]: 'not-a-kernel', [`perf ${NEW}`]: 'not-a-kernel', 'bpftool 7.5.0-805.el9': 'not-a-kernel' }
  const host = (old: string, current: string) => ({
    ...PARTS,
    ...Object.fromEntries(['kernel-modules-core', 'kernel-core'].map((n) => [`${n} ${OLD}`, old])),
    ...Object.fromEntries(['kernel-modules-core', 'kernel-core', 'kernel-modules', 'kernel'].map((n) => [`${n} ${NEW}`, current])),
  })

  it('goes by the version and release', () => {
    expect(classes(EL9, `${NEW}.aarch64`, HOST)).toEqual(host('other', 'running'))
    expect(classes('rocky\t9.9\t9.9 (Blue Onyx)', `${OLD}.x86_64`, HOST)).toEqual(host('running', 'other'))
    expect(classes(EL9, CONTAINER, HOST)).toEqual(host('other', 'other'))
  })

  it('takes every flavour of the running version for it, as they are built from one source', () => {
    const lines = ['kernel', 'kernel-core', 'kernel-64k-core', 'kernel-debug-modules-extra', 'kernel-64k-debug-core', 'kernel-rt', 'kernel-rt-64k-debug-core'].map((n) => pkg(n, NEW))
    for (const uname of [`${NEW}.x86_64`, `${NEW}.aarch64+64k`, `${NEW}.x86_64+debug`, `${NEW}.aarch64+64k-debug`, `${NEW}.x86_64+rt`])
      expect(classes(EL9, uname, [...lines, pkg('kernel', OLD)]), uname).toEqual({
        ...Object.fromEntries(lines.map((l) => [l.split(' ').slice(0, 2).join(' '), 'running'])),
        [`kernel ${OLD}`]: 'other',
      })
  })

  it("knows EL8's real-time kernel, which has a version of its own", () => {
    const rt = '4.18.0-553.rt7.342.el8_10'
    const lines = [pkg('kernel', '4.18.0-553.el8_10'), pkg('kernel-rt', rt), pkg('kernel-rt-debug-core', rt)]
    const c = (uname: string) => Object.values(classes('almalinux\t8.10\t8.10 (Cerulean Leopard)', uname, lines)!)
    expect(c(`${rt}.x86_64`)).toEqual(['other', 'running', 'running'])
    expect(c(`${rt}.x86_64+debug`)).toEqual(['other', 'running', 'running'])
    expect(c('4.18.0-553.el8_10.x86_64')).toEqual(['running', 'other', 'other'])
  })

  it('has headers, tools and documentation as no kernel, and no class for build macros', () => {
    const parts = ['kernel-devel', 'kernel-devel-matched', 'kernel-64k-devel', 'kernel-debug-devel-matched', 'kernel-tools-libs-devel', 'kernel-doc', 'kernel-abi-stablelists', 'python3-perf']
    for (const n of parts) expect(classes(EL9, `${NEW}.aarch64`, [pkg(n, NEW)]), n).toEqual({ [`${n} ${NEW}`]: 'not-a-kernel' })
    for (const n of ['kernel-srpm-macros', 'kernel-rpm-macros', 'kernelshark', 'glibc']) expect(classes(EL9, `${NEW}.aarch64`, [pkg(n, NEW)]), n).toEqual({})
  })
})

describe('without a class', () => {
  const lines = ['linux 7.0.0-48.48 linux-modules-7.0.0-48-generic', 'linux 7.0.0-56.56 linux-libc-dev']

  it('leaves everything as it was for a scan from before it printed the running kernel', () => {
    expect(classes('ubuntu\t26.04\t26.04 LTS', null, lines)).toBeNull()
    // or when uname failed
    expect(classes('ubuntu\t26.04\t26.04 LTS', '', lines)).toBeNull()
  })

  it('says nothing about Alpine and systems it does not read', () => {
    expect(classes('alpine\t3.22.1\t', '6.12.40-0-lts', ['linux-lts 6.12.40-r0 linux-lts'])).toBeNull()
    expect(classes('arch\t\t', '6.16.1-arch1-1', ['linux 6.16.1.arch1-1 linux'])).toBeNull()
  })
})

describe('runningKernel', () => {
  const pkg = (name: string, version: string) => ({ name, version, binaries: [] })
  /** `answers`: the ids listed for the packages that are running, by name; undefined when it wasn't asked. */
  const about = (eco: string, running: ReturnType<typeof pkg>[], answers: Record<string, string[] | undefined>, newestFix?: string) =>
    runningKernel(eco, running, (p) => answers[p.name] && new Set(answers[p.name]), () => newestFix)
  const flaw = (eco: string, fixed: Record<string, string> = {}, id = 'X') => ({ id, fixed: Object.fromEntries(Object.entries(fixed).map(([name, v]) => [`${eco}|${name}`, v])) })
  const [NOBLE, DEBIAN, ALMA] = ['Ubuntu:24.04:LTS', 'Debian:12', 'AlmaLinux:9']

  it('settles what OSV.dev lists for the running version, and what that version has the fix of', () => {
    const k = about(NOBLE, [pkg('linux-signed', '6.8.0-60.60'), pkg('linux', '6.8.0-60.60')], { linux: ['LISTED'], 'linux-signed': [] })
    expect(k.checked).toBe(true)
    expect(k.settles(flaw(NOBLE, {}, 'LISTED'))).toBe(true)
    expect([k.settles(flaw(NOBLE, { linux: '6.8.0-59.59' })), k.settles(flaw(NOBLE, { linux: '6.8.0-60.60' }))]).toEqual([true, true])
    // fixed later but not listed: the answer may be from before
    expect(k.settles(flaw(NOBLE, { linux: '6.8.0-61.61' }))).toBe(false)
    // nothing says that it's fixed, here
    expect(k.settles(flaw(NOBLE))).toBe(false)
    expect(k.settles(flaw(NOBLE, { 'linux-hwe-7.0': '6.8.0-1.1' }))).toBe(false)
    expect(k.settles(flaw('Ubuntu:22.04:LTS', { linux: '6.8.0-1.1' }))).toBe(false)
  })

  it('settles nothing without an answer, or for a version of another series', () => {
    const fixed = (eco: string, version: string, answer?: string[]) => {
      const k = about(eco, [pkg('linux', version)], { linux: answer })
      return [k.checked, k.settles(flaw(eco, { linux: '6.1.0-1' })), k.settles(flaw(eco, {}, 'LISTED'))]
    }
    expect(fixed(DEBIAN, '6.1.197-1', ['LISTED'])).toEqual([true, true, true])
    expect(fixed(DEBIAN, '6.1.197-1')).toEqual([false, false, false])
    expect(fixed(DEBIAN, '6.12.9-1~bpo12+1', ['LISTED'])).toEqual([false, false, false])
    expect(fixed(NOBLE, '6.16.0-061600.202507272138', ['LISTED'])).toEqual([false, false, false])
    // not the same as ~bpo: how Ubuntu and Debian number a kernel built for an older release
    expect(fixed(NOBLE, '7.0.0-56.56~24.04.1', ['LISTED'])).toEqual([true, true, true])
    expect(fixed(DEBIAN, '6.1.137-1~deb11u1', ['LISTED'])).toEqual([true, true, true])
    // a container
    expect(about(DEBIAN, [], {}).checked).toBe(false)
  })

  it('takes a version later than the series of the newest fix for another series', () => {
    const fixed = (version: string, newestFix?: string) => {
      const k = about(DEBIAN, [pkg('linux', version)], { linux: ['LISTED'] }, newestFix)
      return [k.checked, k.settles(flaw(DEBIAN, { linux: '6.1.0-1' })), k.settles(flaw(DEBIAN, {}, 'LISTED'))]
    }
    for (const version of ['6.1.197-1', '6.1.230-1', '5.10.1-1']) expect(fixed(version, '6.1.197-1')[0], version).toBe(true)
    for (const version of ['6.2.0-1', '6.12.9-1', '7.0.1-1']) expect(fixed(version, '6.1.197-1'), version).toEqual([false, false, false])
    // as one that nothing is fixed in yet has nothing to compare with
    expect(fixed('6.12.9-1')).toEqual([true, true, true])
    // an epoch isn't part of it, and minor versions are numbers
    expect(about(ALMA, [pkg('kernel', '5.14.0-570.22.1.el9_6')], { kernel: [] }, '0:5.14.0-611.5.1.el9_7').checked).toBe(true)
    expect(fixed('6.9.1-1', '6.12.1-1')[0]).toBe(true)
  })

  it('takes an empty answer for a kernel that OSV.dev does not know, except for the package all advisories name', () => {
    expect(about(NOBLE, [pkg('linux-hwe-7.3', '7.3.0-23.23~26.04.1')], { 'linux-hwe-7.3': [] }).checked).toBe(false)
    const el = (...names: string[]) => about(ALMA, names.map((n) => pkg(n, '5.14.0-570.22.1.el9_6')), Object.fromEntries(names.map((n) => [n, []]))).checked
    expect([el('kernel-core', 'kernel'), el('kernel-rt'), el('kernel-core'), el('kernel-64k', 'kernel-64k-core')]).toEqual([true, true, false, false])
    expect(about(ALMA, [pkg('kernel-64k-core', '5.14.0-570.22.1.el9_6')], { 'kernel-64k-core': ['LISTED'] }).checked).toBe(true)
  })

  // what may never happen, whatever is installed, whichever packages an advisory names and however old an answer is
  it('never takes away the count of a vulnerability that the running version has or may have', () => {
    let seed = 7
    const below = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return Math.floor((seed / 2147483648) * n)
    }
    const SYSTEMS = [
      { eco: ALMA, os: 'almalinux\t9.6\t9.6', names: ['kernel', 'kernel-core', 'kernel-64k', 'kernel-64k-core', 'kernel-rt'], version: (v: number) => `5.14.0-${v}.el9`, uname: (v: number) => `5.14.0-${v}.el9.x86_64${['', '+64k', '+rt'][below(3)]}`, binary: (name: string) => name },
      { eco: NOBLE, os: 'ubuntu\t24.04\t24.04.3 LTS', names: ['linux', 'linux-signed', 'linux-nvidia'], version: (v: number) => `6.8.0-${v}.${v}`, uname: (v: number) => `6.8.0-${v}-generic`, binary: (_: string, v: number) => `linux-modules-6.8.0-${v}-generic` },
    ]
    const seen = { lost: 0, kept: 0, silenced: 0 }
    for (let i = 0; i < 4000; i++) {
      const { eco, os, names, version, uname, binary } = SYSTEMS[i % 2]
      const installed = [1, 2, 3, 4].flatMap((v) => names.filter(() => below(3) === 0).map((name) => ({ name, v })))
      const runs = 1 + below(4)
      // which packages an advisory names, and the version they're fixed in
      const flaws = [0, 1, 2].map((id) => ({ id: `F${id}`, names: names.filter(() => below(2)), fixed: 2 + below(4) }))
      // each version's answer is of its own age: it may lack a flaw that came out since, or not be there yet
      const answers = new Map(installed.map(({ name, v }) => [`${name} ${version(v)}`, below(6) ? new Set(flaws.filter((f) => f.names.includes(name) && v < f.fixed && below(4)).map((f) => f.id)) : undefined]))
      const inv = parseInventory(scan(os, uname(runs), installed.map(({ name, v }) => `${name} ${version(v)} ${binary(name, v)}`)))!
      const kernels = kernelsOf(inv)!
      const running = runningKernel(eco, kernels.running, (p) => answers.get(`${p.name} ${p.version}`), () => version(5))
      for (const f of flaws) {
        const found = inv.packages.filter((p) => answers.get(`${p.name} ${p.version}`)?.has(f.id))
        if (!found.length) continue
        const settled = running.settles(flaw(eco, Object.fromEntries(f.names.map((n) => [n, version(f.fixed)])), f.id))
        if (found.some((p) => kernels.of(p) === 'running' || !settled)) seen.kept++
        else if (runs < f.fixed) seen.lost++
        else seen.silenced++
      }
    }
    expect(seen.lost).toBe(0)
    // and it still tells old kernels apart
    expect(seen.silenced).toBeGreaterThan(500)
    expect(seen.kept).toBeGreaterThan(500)
  })
})
