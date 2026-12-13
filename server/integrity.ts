import { and, eq, inArray } from 'drizzle-orm'
import { INTEGRITY_CHECKS, integrityCheck, readIntegrity, type IntegrityItem } from '../src/lib/integrity'
import type { Db, Schema } from './db'
import type { Message } from './summaries'

/*
 * Keeps what the integrity check finds (see src/lib/integrity.ts). A minion's first successful
 * check is its baseline; from then on a drift item it didn't have is new, and so is an indicator
 * from the start. New items wait for an admin to accept them, and stay after they're gone.
 */

type Return = { minion: string; ret: string | null }

export interface IntegrityFinding extends IntegrityItem {
  minion: string
}

export interface IntegrityRunSummary {
  /** minions whose check ran */
  checked: number
  /** of them, those checked for the first time: their baseline */
  baselined: number
  /** new findings, all of them */
  found: number
  /** of them, how many are high severity */
  high: number
  /** minions with a new finding */
  findingMinions: number
  missing: number
  failed: number
  noreturn: number
  /** a few of the findings, e.g. "web-02: New authorized SSH key: tmpadmin ssh-rsa …" */
  examples: string[]
}

function readReturn(ret: string | null) {
  let value: unknown = null
  try {
    value = ret ? JSON.parse(ret) : null
  } catch {
    value = ret
  }
  if (value && typeof value === 'object' && (value as { _truncated?: boolean })._truncated) return { error: 'The answer is too large to keep (over 512 KB)' }
  return readIntegrity(value)
}

const EXAMPLES = 10

/** Records one run's returns; what's new comes back for the notification. */
export async function recordIntegrity(db: Db, schema: Schema, returns: Return[], jid: string, expected: number, now = new Date()): Promise<IntegrityRunSummary & { findings: IntegrityFinding[] }> {
  const t = schema.integrityItem
  const m = schema.integrityMinion
  const findings: IntegrityFinding[] = []
  let checked = 0
  let baselined = 0
  let missing = 0
  let failed = 0
  for (const r of returns) {
    const res = readReturn(r.ret)
    const [state] = await db.select().from(m).where(eq(m.minion, r.minion)).limit(1)
    if ('error' in res) {
      if ('missing' in res && res.missing) missing++
      else failed++
      if (state) await db.update(m).set({ checkedAt: now, jid, error: res.error }).where(eq(m.minion, r.minion))
      else await db.insert(m).values({ minion: r.minion, checkedAt: now, jid, error: res.error, baselineAt: null })
      continue
    }
    checked++
    const first = !state?.baselineAt
    if (first) baselined++
    const existing = await db.select().from(t).where(eq(t.minion, r.minion))
    const byKey = new Map(existing.map((row) => [`${row.check}\n${row.item}`, row]))
    const present = new Set<string>()
    const seen: number[] = []
    const inserts: Array<typeof t.$inferInsert> = []
    for (const it of res.items) {
      const check = integrityCheck(it.check)!
      const key = `${it.check}\n${it.item}`
      present.add(key)
      const row = byKey.get(key)
      if (row) {
        if (row.detail !== it.detail || row.goneAt) await db.update(t).set({ lastSeen: now, detail: it.detail, goneAt: null }).where(eq(t.id, row.id))
        else seen.push(row.id)
        continue
      }
      const isNew = !(first && check.kind === 'drift')
      inserts.push({ minion: r.minion, check: it.check, item: it.item, detail: it.detail, state: isNew ? 'new' : 'baseline', firstSeen: now, lastSeen: now, jid })
      if (isNew) findings.push({ minion: r.minion, ...it })
    }
    for (let i = 0; i < inserts.length; i += 200) await db.insert(t).values(inserts.slice(i, i + 200))
    for (let i = 0; i < seen.length; i += 500) await db.update(t).set({ lastSeen: now }).where(inArray(t.id, seen.slice(i, i + 500)))
    // what's no longer there: a new finding stays as evidence; the baseline forgets it (unless sticky)
    const gone = existing.filter((row) => !present.has(`${row.check}\n${row.item}`))
    const forget = gone.filter((row) => row.state !== 'new' && !integrityCheck(row.check)?.sticky).map((row) => row.id)
    const mark = gone.filter((row) => row.state === 'new' && !row.goneAt).map((row) => row.id)
    if (forget.length) await db.delete(t).where(inArray(t.id, forget))
    if (mark.length) await db.update(t).set({ goneAt: now }).where(inArray(t.id, mark))
    const values = { checkedAt: now, jid, error: null, baselineAt: state?.baselineAt ?? now }
    if (state) await db.update(m).set(values).where(eq(m.minion, r.minion))
    else await db.insert(m).values({ minion: r.minion, ...values })
  }
  const order = new Map(INTEGRITY_CHECKS.map((c, i) => [c.id, i]))
  findings.sort((a, b) => a.minion.localeCompare(b.minion) || order.get(a.check)! - order.get(b.check)!)
  return {
    checked,
    baselined,
    found: findings.length,
    high: findings.filter((f) => integrityCheck(f.check)?.severity === 'high').length,
    findingMinions: new Set(findings.map((f) => f.minion)).size,
    missing,
    failed,
    noreturn: Math.max(0, expected - returns.length),
    examples: findings.slice(0, EXAMPLES).map((f) => `${f.minion}: ${integrityCheck(f.check)!.title}: ${f.item}`),
    findings,
  }
}

const minions = (n: number) => `${n} ${n === 1 ? 'minion' : 'minions'}`

export function integrityMessage(name: string, target: string, s: IntegrityRunSummary): Message {
  const title = s.found
    ? `Integrity check "${name}": ${s.found} new ${s.found === 1 ? 'finding' : 'findings'} on ${minions(s.findingMinions)}`
    : `Integrity check "${name}": nothing new on ${minions(s.checked)}`
  const more = s.found - s.examples.length
  return {
    title,
    lines: [
      `Target: ${target}`,
      ...s.examples,
      ...(more > 0 ? [`… and ${more} more`] : []),
      ...(s.baselined ? [`Baseline taken on ${minions(s.baselined)}`] : []),
      ...(s.missing ? [`osquery is not installed on ${minions(s.missing)}`] : []),
      ...(s.failed ? [`The check failed on ${minions(s.failed)}`] : []),
      ...(s.noreturn ? [`${minions(s.noreturn)} did not return`] : []),
    ],
    severity: s.high ? 'error' : s.found || s.failed ? 'warning' : 'info',
    path: '/integrity',
  }
}

/** Marks findings as fine: by id, or all of a minion's. Returns how many. */
export async function acceptFindings(db: Db, schema: Schema, by: string, sel: { ids?: number[]; minion?: string }, now = new Date()) {
  const t = schema.integrityItem
  const where = sel.ids?.length ? and(eq(t.state, 'new'), inArray(t.id, sel.ids)) : sel.minion ? and(eq(t.state, 'new'), eq(t.minion, sel.minion)) : null
  if (!where) return []
  const rows = await db.update(t).set({ state: 'accepted', acceptedBy: by, acceptedAt: now }).where(where).returning({ id: t.id, minion: t.minion, check: t.check, item: t.item, goneAt: t.goneAt })
  // something that's gone and accepted has nothing more to say
  const gone = rows.filter((r) => r.goneAt).map((r) => r.id)
  if (gone.length) await db.delete(t).where(inArray(t.id, gone))
  return rows
}

/** Forgets a minion's baseline and findings: its next check takes a new baseline. */
export async function resetBaseline(db: Db, schema: Schema, minion: string) {
  await db.delete(schema.integrityItem).where(eq(schema.integrityItem.minion, minion))
  await db.delete(schema.integrityMinion).where(eq(schema.integrityMinion.minion, minion))
}
