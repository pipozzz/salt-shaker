/*
 * Errors whose cause and fix are known, found in what a minion returned. Shared by the browser
 * (job results, changes) and the server (a minion's jobs).
 */

export type KnownErrorId = 'dpkg-interrupted' | 'dpkg-locked'

export interface KnownError {
  id: KnownErrorId
  /** what happened, in a few words */
  title: string
  /** why, and what to do */
  detail: string
  /** a command that fixes it, run from Run on the minions that have it */
  repair?: { label: string; fun: string; args: string; reason: string }
}

export const KNOWN_ERRORS: Record<KnownErrorId, KnownError> = {
  'dpkg-interrupted': {
    id: 'dpkg-interrupted',
    title: 'dpkg was interrupted',
    detail:
      "An earlier package install didn't finish, for example because the machine restarted, ran out of memory or the run was stopped. apt refuses to install anything until dpkg finishes configuring the packages it left half done.",
    repair: {
      label: 'Repair dpkg',
      fun: 'cmd.run',
      // keeps the config files already there rather than asking
      args: `'dpkg --force-confold --configure -a' env='{"DEBIAN_FRONTEND":"noninteractive"}'`,
      reason: 'Finish the package installs dpkg left half done (dpkg --configure -a)',
    },
  },
  'dpkg-locked': {
    id: 'dpkg-locked',
    title: 'dpkg is busy',
    detail: 'Another package manager held the dpkg lock, usually unattended-upgrades or a second apt run. Wait for it to finish, then try again.',
  },
}

const PATTERNS: Array<[KnownErrorId, RegExp]> = [
  ['dpkg-interrupted', /dpkg was interrupted, you must manually run '?(?:sudo )?dpkg --configure -a'?/i],
  ['dpkg-locked', /Could not get lock \/var\/lib\/dpkg\/lock|Unable to acquire the dpkg frontend lock|Waiting for cache lock/i],
]

// a return can be big: look at this much of its text at most
const MAX_TEXT = 200_000

/** The text in a return: strings, and the strings inside lists and objects (stderr, state comments). */
function texts(ret: unknown, out: string[] = [], budget = { left: MAX_TEXT }): string[] {
  if (budget.left <= 0) return out
  if (typeof ret === 'string') {
    out.push(ret.slice(0, budget.left))
    budget.left -= ret.length
  } else if (Array.isArray(ret)) for (const x of ret) texts(x, out, budget)
  else if (ret && typeof ret === 'object') for (const x of Object.values(ret)) texts(x, out, budget)
  return out
}

/** The known error in a minion's return, if there is one; the return can be the JSON the server stores. */
export function knownError(ret: unknown): KnownError | null {
  const all = texts(ret)
  for (const [id, re] of PATTERNS) if (all.some((t) => re.test(t))) return KNOWN_ERRORS[id]
  return null
}

/** Minions by the known error in their return, in the order of KNOWN_ERRORS. */
export function knownErrors(results: Record<string, unknown>, only?: (id: string) => boolean): Array<{ error: KnownError; minions: string[] }> {
  const by = new Map<KnownErrorId, string[]>()
  for (const id of Object.keys(results).sort()) {
    if (only && !only(id)) continue
    const e = knownError(results[id])
    if (e) by.set(e.id, [...(by.get(e.id) ?? []), id])
  }
  return (Object.keys(KNOWN_ERRORS) as KnownErrorId[]).flatMap((id) => (by.has(id) ? [{ error: KNOWN_ERRORS[id], minions: by.get(id)! }] : []))
}

/** Run, filled in with an error's repair on these minions. */
export function repairUrl(repair: NonNullable<KnownError['repair']>, minions: string[], reason = repair.reason) {
  return `/run?${new URLSearchParams({ tgt: minions.join(','), tgt_type: 'list', fun: repair.fun, args: repair.args, reason })}`
}
