/*
 * What Ubuntu itself says about a vulnerability that has no fix yet. The server reads it from the
 * files that Canonical publishes with its security notices (server/ubuntu-status.ts). It explains a
 * finding and changes nothing else: no status makes one fixable, accepted or hidden.
 */

/**
 * Ubuntu's own word, or the plain status of its VEX file (`affected`, `not_affected`, `fixed`) when that
 * says no more. `pro` when it's only about Ubuntu Pro, whose updates not every system gets. `unknown` when it couldn't be read yet, or Ubuntu has nothing about the package in that release.
 */
export type UbuntuStatus = 'pending' | 'needed' | 'deferred' | 'ignored' | 'needs-triage' | 'affected' | 'not_affected' | 'fixed' | 'pro' | 'unknown'

/** What the page calls each, after "no fix yet", and what it says when pointed at. */
export const UBUNTU_LABEL: Record<UbuntuStatus | 'differs', { label: string; title: string }> = {
  pending: { label: 'fix on its way', title: "Ubuntu's status: pending. The package is vulnerable and a fix is being worked on." },
  needed: { label: 'needs fixing', title: "Ubuntu's status: needed. The package is vulnerable and needs a fix." },
  deferred: { label: 'deferred', title: "Ubuntu's status: deferred. The package is vulnerable and the fix is put off for now." },
  ignored: { label: "won't be fixed", title: "Ubuntu's status: ignored. The package is vulnerable and Ubuntu decided to not fix it in this release." },
  'needs-triage': { label: 'not assessed yet', title: "Ubuntu's status: needs triage. Ubuntu hasn't looked yet at whether the package is vulnerable." },
  affected: { label: 'affected', title: "Ubuntu's status: affected. The package is vulnerable, and Ubuntu doesn't say when a fix comes." },
  not_affected: { label: 'Ubuntu says not affected', title: "Ubuntu's status: not affected. OSV.dev lists the vulnerability for this version, so it still counts." },
  fixed: { label: 'Ubuntu says fixed', title: "Ubuntu's status: fixed. OSV.dev names no version with the fix yet, so it still counts as one without." },
  pro: { label: 'status only for Ubuntu Pro', title: "Ubuntu only has a status for this package in this release under Ubuntu Pro. The package may be vulnerable, and if there's a fix, it's only there." },
  unknown: { label: 'status unknown', title: "Ubuntu's status: unknown. It couldn't be read yet, or Ubuntu has none for this package in this release." },
  differs: { label: 'status differs', title: "Ubuntu's status differs between its packages or releases. Open it to see each." },
}

/**
 * One status for the findings of a vulnerability: theirs when all that have one share it, with the
 * oldest date of those that are out of date.
 */
export function ubuntuOfAll(findings: { ubuntu: UbuntuStatus | null; ubuntuAsOf: Date | null }[]): { ubuntu: UbuntuStatus | 'differs' | null; ubuntuAsOf: Date | null } {
  const all = new Set(findings.flatMap((f) => f.ubuntu ?? []))
  if (all.size > 1) return { ubuntu: 'differs', ubuntuAsOf: null }
  const old = findings.flatMap((f) => (f.ubuntuAsOf ? [+f.ubuntuAsOf] : []))
  return { ubuntu: [...all][0] ?? null, ubuntuAsOf: old.length ? new Date(Math.min(...old)) : null }
}
