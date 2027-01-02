/*
 * What the vulnerability report says about kernels. A minion often has several installed and runs
 * one; the server tells which is which (server/kernel.ts), and the page and the counts go by it.
 */

/**
 * What a package version from a kernel's source is on a minion: the kernel that's running, one that
 * isn't, or only headers, tools or libc headers. `unmatched` is for a vulnerability of another kernel
 * when nothing tells whether the running one has it too: no installed package provides that one, as in
 * a container, or OSV.dev doesn't settle it. It counts as if the kernel ran, as the only sign of it.
 */
export type KernelUse = 'running' | 'not-running' | 'not-a-kernel' | 'unmatched'

/** From a minion in the report: whether a package provides its running kernel, and whether that one is checked. */
export interface KernelState {
  kernelInstalled: boolean | null
  kernelChecked: boolean | null
}

/** Why a minion's running kernel can't have all its own vulnerabilities in the list; null when it can, or the scan doesn't tell. */
export function uncheckedKernel({ kernelInstalled, kernelChecked }: KernelState): string | null {
  if (kernelChecked !== false) return null
  // no records, a version of another series, or not asked yet
  if (kernelInstalled) return "OSV.dev can't tell which vulnerabilities the running kernel's package has, so not all of them are listed"
  return "no installed package provides the running kernel, so its vulnerabilities aren't listed"
}

interface Fixable {
  fixed: string | null
  kernel?: KernelUse | null
}

/**
 * Whether a finding is one to fix: there is a fixed version, and it isn't in a kernel that isn't
 * running. Everything that counts, tracks or offers fixes asks this.
 */
export const actionable = <T extends Fixable>(f: T): f is T & { fixed: string } => !!f.fixed && f.kernel !== 'not-running'

/**
 * The fix filter as it is in the address and the export: 1 with a fix available, inactive only on a
 * kernel that isn't running (with a fix or without), 0 no fix yet. Everything is in one of them.
 */
export const FIXES = ['1', '0', 'inactive'] as const
export type Fix = (typeof FIXES)[number]

/** What the page and the export call each class. */
export const KERNEL_LABEL: Record<KernelUse, { label: string; csv: string; title: string }> = {
  running: { label: 'running kernel', csv: 'running', title: 'The kernel the minion was running when it was scanned (uname -r)' },
  'not-running': { label: 'kernel not running', csv: 'not running', title: 'Installed, but the minion was running another kernel when it was scanned. Not counted as fixable unless the minion boots it.' },
  'not-a-kernel': { label: 'not a kernel', csv: 'not a kernel', title: "From a kernel's source, but only headers, tools or libc headers: nothing that runs as the kernel" },
  unmatched: { label: 'running kernel unchecked', csv: 'running kernel unchecked', title: 'Nothing tells whether the running kernel has the same vulnerability, so this one counts' },
}

/** The one a finding is in. */
export const findingFix = (f: Fixable): Fix => (f.kernel === 'not-running' ? 'inactive' : f.fixed ? '1' : '0')

/** The one a vulnerability is in, from all its findings: how many minions have a fix, and its class. */
export const vulnFix = (v: { fixable: number; kernel?: KernelUse | null }): Fix => (v.fixable > 0 ? '1' : v.kernel === 'not-running' ? 'inactive' : '0')

/**
 * One class for all the findings of a vulnerability: the one that matters most, `not-running` only
 * when every finding is. Null when one of them has no class, since then it isn't just about kernels.
 */
export function kernelOfAll(uses: Iterable<KernelUse | null>): KernelUse | null {
  const all = new Set(uses)
  if (all.has(null)) return null
  return (['running', 'unmatched', 'not-a-kernel', 'not-running'] as const).find((k) => all.has(k)) ?? null
}
