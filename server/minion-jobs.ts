import { and, desc, eq, inArray, isNotNull, lt, or, sql } from 'drizzle-orm'
import type { Db, Schema } from './db'
import { complianceStatus } from './summaries'
import { knownError, type KnownErrorId } from '../src/lib/known-errors'

/** LIKE pattern for a JSON-encoded minion id inside the job's minion list, with wildcards escaped. */
const minionNeedle = (id: string) => `%${JSON.stringify(id).replace(/[\\%_]/g, (c) => `\\${c}`)}%`

/**
 * Recorded jobs that targeted one minion or got a return from it, newest first, with that
 * minion's own result. `before` pages by start time (ms).
 */
export async function minionJobs(db: Db, schema: Schema, id: string, opts: { before?: number | null; limit?: number } = {}) {
  const t = schema.job
  const r = schema.jobReturn
  const rows = await db
    .select({
      jid: t.jid,
      fun: t.fun,
      args: t.args,
      target: t.target,
      targetType: t.targetType,
      saltUser: t.saltUser,
      shakerUser: t.shakerUser,
      dryRun: t.dryRun,
      startedAt: t.startedAt,
      returnedAt: r.returnedAt,
      retcode: r.retcode,
      success: r.success,
      summary: r.summary,
    })
    .from(t)
    .leftJoin(r, and(eq(r.jid, t.jid), eq(r.minion, id)))
    .where(
      and(
        opts.before ? lt(t.startedAt, new Date(opts.before)) : undefined,
        or(isNotNull(r.minion), sql`${t.minions} like ${minionNeedle(id)} escape '\\'`),
      ),
    )
    .orderBy(desc(t.startedAt))
    .limit(opts.limit ?? 50)
  // why it failed, when it's a known error such as an interrupted dpkg
  const failed = rows.filter((x) => x.returnedAt && ((x.retcode ?? 0) !== 0 || x.success === false)).map((x) => x.jid)
  const known = new Map<string, KnownErrorId>()
  if (failed.length) {
    const rets = await db
      .select({ jid: r.jid, ret: r.ret })
      .from(r)
      .where(and(eq(r.minion, id), inArray(r.jid, failed)))
    for (const x of rets) {
      const e = x.ret ? knownError(x.ret) : null
      if (e) known.set(x.jid, e.id)
    }
  }
  return rows.map((x) => ({ ...x, known: known.get(x.jid) ?? null }))
}

export interface MinionCompliance {
  status: 'ok' | 'drift' | 'error'
  jid: string
  checkedAt: Date
}

/**
 * Each minion's result in the latest compliance check (a dry-run highstate) it returned from,
 * looking back over the most recent `checks` checks. Minions that never returned are left out.
 */
export async function latestCompliance(db: Db, schema: Schema, checks = 50) {
  const t = schema.job
  const r = schema.jobReturn
  const jobs = await db
    .select({ jid: t.jid, startedAt: t.startedAt })
    .from(t)
    .where(and(eq(t.dryRun, true), or(eq(t.fun, 'state.apply'), eq(t.fun, 'state.highstate'))))
    .orderBy(desc(t.startedAt))
    .limit(checks)
  if (!jobs.length) return {}
  const startedAt = new Map(jobs.map((j) => [j.jid, j.startedAt]))
  const rets = await db.select({ jid: r.jid, minion: r.minion, summary: r.summary }).from(r).where(inArray(r.jid, [...startedAt.keys()]))
  const out: Record<string, MinionCompliance> = {}
  for (const x of rets) {
    const at = startedAt.get(x.jid)!
    if (out[x.minion] && out[x.minion].checkedAt >= at) continue
    out[x.minion] = { status: complianceStatus(x.summary), jid: x.jid, checkedAt: at }
  }
  return out
}

export interface MinionUpdates {
  /** packages with an upgrade available */
  packages: number
  jid: string
  checkedAt: Date
}

/**
 * Each minion's pending upgrades from the latest patch scan (`pkg.list_upgrades`) it answered,
 * looking back over the most recent `scans` scans. Failed scans don't count, so an older good one
 * still shows; minions never scanned are left out.
 */
export async function latestUpdates(db: Db, schema: Schema, scans = 20) {
  const t = schema.job
  const r = schema.jobReturn
  const jobs = await db.select({ jid: t.jid, startedAt: t.startedAt }).from(t).where(eq(t.fun, 'pkg.list_upgrades')).orderBy(desc(t.startedAt)).limit(scans)
  if (!jobs.length) return {}
  const startedAt = new Map(jobs.map((j) => [j.jid, j.startedAt]))
  const rets = await db.select({ jid: r.jid, minion: r.minion, ret: r.ret, retcode: r.retcode }).from(r).where(inArray(r.jid, [...startedAt.keys()]))
  const out: Record<string, MinionUpdates> = {}
  for (const x of rets) {
    const at = startedAt.get(x.jid)!
    if (out[x.minion] && out[x.minion].checkedAt >= at) continue
    const ups = x.ret && !x.retcode ? (JSON.parse(x.ret) as unknown) : null
    // a scan that failed returns an error string instead of {package: version}
    if (!ups || typeof ups !== 'object' || Array.isArray(ups)) continue
    out[x.minion] = { packages: Object.keys(ups).length, jid: x.jid, checkedAt: at }
  }
  return out
}
