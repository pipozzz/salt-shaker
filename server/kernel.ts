import { compareVersions } from '../src/lib/pkgversion'
import type { Inventory, Package, VulnInfo } from './vulns'

/*
 * Tells the running kernel from the others that are installed, and from the packages that only come
 * from a kernel's source, by comparing the packages' names and versions with `uname -r`; and whether
 * OSV.dev tells if the running one has a vulnerability that another one has. Alpine isn't read: OSV has
 * no records for its current kernels.
 */

/** A package from a kernel's source: whether there is a kernel in it, and whether that's the running one. */
interface Reading {
  kernel: boolean
  running: boolean
}

/** Null for a package that isn't from a kernel's source. */
type Reader = (p: Package, uname: string) => Reading | null

// Debian and Ubuntu list source packages, so it's the names of the installed ones that tell. An image
// or its modules carry the release that uname -r prints: linux-modules-7.0.0-48-generic. Not read:
// metapackages (linux-image-generic) and modules from other sources (linux-modules-nvidia-535-7.0.0-…)
const DEB_KERNEL = /^linux-(?:image(?:-(?:unsigned|uc|fb))?|modules(?:-extra)?)-(\d.*?)(?:-unsigned)?$/
const DEB_DEBUG = /-dbg(?:sym)?$/
/** what else tells that a source is a kernel's: linux-hwe-7.3-headers-7.3.0-23, linux-tools-7.0.0-48, … */
const DEB_PART = /^linux-(?:(?:.+-)?(?:headers|tools)-\d.*|kbuild-\d.*|libc-dev)$/

const deb: Reader = (p, uname) => {
  const releases = p.binaries.flatMap((b) => (DEB_DEBUG.test(b) ? [] : (DEB_KERNEL.exec(b)?.[1] ?? [])))
  const source = p.name === 'linux' || (p.name.startsWith('linux-') && p.binaries.some((b) => DEB_PART.test(b)))
  return releases.length || source ? { kernel: releases.length > 0, running: releases.includes(uname) } : null
}

/**
 * Debian's signed images have a source of their own: linux-signed-amd64 6.1.197+1 was built from
 * linux 6.1.197-1, and linux-signed-6.1-amd64 from linux-6.1. The key of that package, which may
 * itself be there with its headers only.
 */
function signedFrom(p: Package): string | null {
  const m = /^linux-signed(-\d[\d.]*)?-[a-z0-9]+$/.exec(p.name)
  return m && key({ name: `linux${m[1] ?? ''}`, version: p.version.replace('+', '-') })
}

// RPM systems list the packages themselves. uname -r is the version and release, the architecture, and
// the flavour unless it's the plain kernel: 5.14.0-741.38.1.el9_9.aarch64+64k. The flavour isn't
// compared: all of a version are built from one source, and advisories often only name `kernel`. The
// real-time kernel of EL8 has a version of its own
const FLAVOUR = '64k-debug|64k|debug|rt(?:-64k)?(?:-debug)?'
const RPM_KERNEL = new RegExp(`^kernel(?:-(?:${FLAVOUR}))?(?:-core|-modules(?:-core|-extra)?)?$`)
const RPM_PART = new RegExp(`^(?:kernel-(?:(?:${FLAVOUR})-)?(?:headers|devel|tools|doc|abi-stablelists)(?:-.+)?|perf|python3-perf|bpftool)$`)

const rpm: Reader = (p, uname) => {
  if (!RPM_KERNEL.test(p.name)) return RPM_PART.test(p.name) ? { kernel: false, running: false } : null
  const release = /^(.+)\.[^.+]+(?:\+.+)?$/.exec(uname)?.[1]
  return { kernel: true, running: release === p.version.replace(/^\d+:/, '') }
}

const READERS: Record<string, Reader> = { debian: deb, ubuntu: deb, almalinux: rpm, rocky: rpm }

const key = (p: Pick<Package, 'name' | 'version'>) => `${p.name}\0${p.version}`

export interface Kernels {
  /** what a package of the inventory is: the running kernel, another one, or only from a kernel's source; null for the rest */
  of: (p: Pick<Package, 'name' | 'version'>) => 'running' | 'other' | 'not-a-kernel' | null
  /** the packages that provide the running kernel; none in a container */
  running: Package[]
}

/** Sorts out the kernels of one inventory. Null when it doesn't tell, as in a scan from before it printed the running one. */
export function kernelsOf({ os, kernel, packages }: Inventory): Kernels | null {
  const read = READERS[os.id]
  if (!kernel || !read) return null
  const readings = new Map<string, Reading>()
  for (const p of packages) {
    const r = read(p, kernel)
    if (r) readings.set(key(p), r)
  }
  if (os.id === 'debian') {
    for (const p of packages) {
      const from = signedFrom(p)
      const [signed, source] = [readings.get(key(p)), from ? readings.get(from) : undefined]
      if (!from || !signed || !source) continue
      readings.set(from, { kernel: source.kernel || signed.kernel, running: source.running || signed.running })
    }
  }
  return {
    running: packages.filter((p) => readings.get(key(p))?.running),
    of: (p) => {
      const r = readings.get(key(p))
      return r ? (r.running ? 'running' : r.kernel ? 'other' : 'not-a-kernel') : null
    },
  }
}

/** Debian's backports (6.12.9-1~bpo12+1) and Ubuntu's mainline builds (6.16.0-061600.202507272138) */
const BUILT_APART = /~bpo\d|\.\d{12}$/

/** 6.12 of 6.12.124-1, as numbers */
const series = (version: string) => version.replace(/^\d+:/, '').split('.').slice(0, 2).map(Number)

/**
 * Whether a version is from another series than the one the distribution fixes under that name, also
 * when nothing in it says so: Debian testing's 6.17.8-1 where the newest fix is in 6.12.124-1. It's
 * later than those fixes without having them, so what OSV.dev answers about it says little.
 */
function otherSeries(version: string, newestFix: string | undefined): boolean {
  if (BUILT_APART.test(version)) return true
  if (!newestFix) return false
  const [[major, minor], [fixedMajor, fixedMinor]] = [series(version), series(newestFix)]
  return major > fixedMajor || (major === fixedMajor && minor > fixedMinor)
}

export interface RunningKernel {
  /** whether OSV.dev knows the running kernel, so that its own vulnerabilities are among the findings */
  checked: boolean
  /** whether it's known if the running kernel has a vulnerability: it has, or its version has the fix */
  settles: (v: Pick<VulnInfo, 'id' | 'fixed'>) => boolean
}

/**
 * What OSV.dev tells about the running kernel. `answer` has the vulnerabilities it listed for a
 * package version, and nothing when it wasn't asked yet; `newestFix` the latest version of a package
 * that any vulnerability is fixed in. A vulnerability that it doesn't list for the
 * running kernel may still be there: it doesn't know every package (linux-signed-amd64,
 * linux-hwe-7.3) and some only in part (linux-nvidia-6.14), many advisories only name `kernel`, and
 * the answer may be from before the vulnerability was known. So only the version with the fix counts.
 */
export function runningKernel(ecosystem: string, running: Package[], answer: (p: Package) => ReadonlySet<string> | undefined, newestFix: (name: string) => string | undefined): RunningKernel {
  const witnesses = running.flatMap((p) => {
    const ids = otherSeries(p.version, newestFix(p.name)) ? undefined : answer(p)
    return ids ? [{ ...p, ids }] : []
  })
  // thousands of vulnerabilities share a few fixed versions
  const compared = new Map<string, boolean>()
  const reached = (version: string, fixed: string) => {
    const k = `${version} ${fixed}`
    const known = compared.get(k) ?? compareVersions(ecosystem, version, fixed) >= 0
    compared.set(k, known)
    return known
  }
  return {
    // every current kernel of Debian and Ubuntu has vulnerabilities without a fix, so none means that
    // OSV.dev doesn't know it. A patched one of AlmaLinux or Rocky can have none: it's checked when the
    // package that all advisories name is there
    checked: witnesses.some(({ name, ids }) => ids.size > 0 || name === 'kernel' || name === 'kernel-rt'),
    settles: (v) =>
      witnesses.some(({ name, version, ids }) => {
        const fixed = v.fixed[`${ecosystem}|${name}`]
        return ids.has(v.id) || (!!fixed && reached(version, fixed))
      }),
  }
}
