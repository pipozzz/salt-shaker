import { randomBytes, timingSafeEqual } from 'node:crypto'
import { and, desc, eq, gte, inArray, lt, sql } from 'drizzle-orm'
import { atLeast, FALCO_PRIORITIES, falcoPriority, type FalcoPriority } from '../src/lib/integrity'
import type { Db, Schema } from './db'
import type { Message } from './summaries'

/*
 * Falco posts each alert, as JSON, to /api/ingest/falco/<token> (Falco can't send headers, so the
 * token is in the path). Alerts are kept, matched to the minion by hostname, and the urgent ones
 * notify, once per rule and minion every 15 minutes so a noisy rule doesn't flood the channels.
 */

const TOKEN_NAME = 'falco'
export const FALCO_HOLD_MS = 15 * 60_000
const MAX_FIELDS = 8_000

export const newIngestToken = () => `fal_${randomBytes(24).toString('base64url')}`

/** The token in Falco's URL; made on first use. */
export async function falcoToken(db: Db, schema: Schema, rotate = false) {
  const t = schema.ingestToken
  const [row] = await db.select().from(t).where(eq(t.name, TOKEN_NAME)).limit(1)
  if (row && !rotate) return row.token
  const token = newIngestToken()
  if (row) await db.update(t).set({ token, createdAt: new Date() }).where(eq(t.name, TOKEN_NAME))
  else await db.insert(t).values({ name: TOKEN_NAME, token, createdAt: new Date() })
  return token
}

/** Whether `given` is the token, without making one. */
export async function checkFalcoToken(db: Db, schema: Schema, given: string) {
  const t = schema.ingestToken
  const [row] = await db.select({ token: t.token }).from(t).where(eq(t.name, TOKEN_NAME)).limit(1)
  if (!row) return false
  const a = Buffer.from(given)
  const b = Buffer.from(row.token)
  return a.length === b.length && timingSafeEqual(a, b)
}

export const falcoUrl = (publicUrl: string, token: string) => `${publicUrl.replace(/\/$/, '')}/api/ingest/falco/${token}`

export interface FalcoAlert {
  at: Date
  hostname: string
  rule: string
  priority: FalcoPriority
  output: string
  fields: string | null
  tags: string | null
  source: string | null
}

const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '')

function capped(v: unknown) {
  if (v == null) return null
  const json = JSON.stringify(v)
  return json.length > MAX_FIELDS ? JSON.stringify({ _truncated: true }) : json
}

/** The alerts in a body Falco (or falcosidekick's webhook) posted: one object, an array, or one per line. */
export function readFalcoBody(body: string, now = new Date()): FalcoAlert[] {
  const text = body.trim()
  let items: unknown[] = []
  try {
    const parsed = JSON.parse(text) as unknown
    items = Array.isArray(parsed) ? parsed : [parsed]
  } catch {
    for (const line of text.split('\n')) {
      try {
        if (line.trim()) items.push(JSON.parse(line))
      } catch {
        // not JSON: skipped
      }
    }
  }
  const out: FalcoAlert[] = []
  for (const it of items.slice(0, 500)) {
    if (!it || typeof it !== 'object') continue
    const a = it as Record<string, unknown>
    const rule = str(a.rule, 300)
    const priority = falcoPriority(a.priority)
    if (!rule || !priority) continue
    const fields = a.output_fields && typeof a.output_fields === 'object' ? (a.output_fields as Record<string, unknown>) : null
    const at = typeof a.time === 'string' && !Number.isNaN(Date.parse(a.time)) ? new Date(a.time) : now
    out.push({
      // a time far off (a wrong clock) would hide the alert in the list; when it came in is better
      at: Math.abs(+at - +now) > 24 * 3600_000 ? now : at,
      hostname: str(a.hostname, 255) || str(fields?.['evt.hostname'], 255) || 'unknown',
      rule,
      priority,
      output: str(a.output, 4000) || rule,
      fields: capped(fields),
      tags: Array.isArray(a.tags) ? capped(a.tags.filter((x) => typeof x === 'string')) : null,
      source: str(a.source, 50) || null,
    })
  }
  return out
}

/** Which minion a Falco hostname is: its id, its host or fqdn grain, or the first label of its id. */
export async function minionResolver(db: Db, schema: Schema) {
  const rows = await db.select({ id: schema.minion.id, grains: schema.minion.grains }).from(schema.minion)
  const map = new Map<string, string>()
  const add = (k: unknown, id: string) => {
    if (typeof k === 'string' && k && !map.has(k.toLowerCase())) map.set(k.toLowerCase(), id)
  }
  for (const r of rows) add(r.id, r.id)
  for (const r of rows) {
    let g: Record<string, unknown> = {}
    try {
      g = r.grains ? (JSON.parse(r.grains) as Record<string, unknown>) : {}
    } catch {
      // no grains
    }
    add(g.fqdn, r.id)
    add(g.host, r.id)
    add(r.id.split('.')[0], r.id)
  }
  return (hostname: string) => map.get(hostname.toLowerCase()) ?? map.get(hostname.toLowerCase().split('.')[0]) ?? hostname
}

const PRIORITY_LABEL: Record<FalcoPriority, string> = {
  emergency: 'Emergency',
  alert: 'Alert',
  critical: 'Critical',
  error: 'Error',
  warning: 'Warning',
  notice: 'Notice',
  informational: 'Informational',
  debug: 'Debug',
}

export function falcoMessage(minion: string, a: FalcoAlert, held: number): Message {
  return {
    title: `Falco on ${minion}: ${a.rule}`,
    lines: [`${PRIORITY_LABEL[a.priority]}: ${a.output}`, ...(held ? [`${held} more of this rule on ${minion} in the last 15 minutes`] : [])],
    severity: atLeast(a.priority, 'critical') ? 'error' : 'warning',
    path: `/integrity?minion=${encodeURIComponent(minion)}`,
  }
}

export interface FalcoOptions {
  /** alerts below this are dropped */
  keep: FalcoPriority
  /** alerts at or above this notify */
  notify: FalcoPriority
}

/** Stores the alerts; returns the notifications to send. */
export async function storeFalcoAlerts(db: Db, schema: Schema, alerts: FalcoAlert[], opts: FalcoOptions, now = new Date()) {
  const t = schema.falcoEvent
  const kept = alerts.filter((a) => atLeast(a.priority, opts.keep))
  if (!kept.length) return { stored: 0, messages: [] as Message[] }
  const resolve = await minionResolver(db, schema)
  const messages: Message[] = []
  for (const a of kept) {
    const minion = resolve(a.hostname)
    let notified = false
    let held = 0
    if (atLeast(a.priority, opts.notify)) {
      const since = new Date(+now - FALCO_HOLD_MS)
      const [last] = await db
        .select({ id: t.id })
        .from(t)
        .where(and(eq(t.minion, minion), eq(t.rule, a.rule), eq(t.notified, true), gte(t.receivedAt, since)))
        .limit(1)
      if (!last) {
        notified = true
        const [n] = await db
          .select({ n: sql<number>`count(*)` })
          .from(t)
          .where(and(eq(t.minion, minion), eq(t.rule, a.rule), gte(t.receivedAt, since)))
        held = Number(n?.n ?? 0)
        messages.push(falcoMessage(minion, a, held))
      }
    }
    await db.insert(t).values({ at: a.at, receivedAt: now, minion, hostname: a.hostname, rule: a.rule, priority: a.priority, output: a.output, fields: a.fields, tags: a.tags, source: a.source, notified })
  }
  return { stored: kept.length, messages }
}

export type FalcoEventRow = Omit<Schema['falcoEvent']['$inferSelect'], 'notified'>

/** The newest alerts, before `before` (an id), optionally of some minions or at least a priority. */
export async function listFalcoEvents(db: Db, schema: Schema, q: { minions?: string[] | null; minion?: string; priority?: FalcoPriority; before?: number; limit?: number }) {
  const t = schema.falcoEvent
  const conds = []
  if (q.minion) conds.push(eq(t.minion, q.minion))
  if (q.minions) conds.push(q.minions.length ? inArray(t.minion, q.minions) : sql`1 = 0`)
  const min = q.priority
  if (min) conds.push(inArray(t.priority, FALCO_PRIORITIES.filter((p) => atLeast(p, min))))
  if (q.before) conds.push(lt(t.id, q.before))
  const limit = Math.min(500, Math.max(1, q.limit ?? 100))
  const rows = await db
    .select({ id: t.id, at: t.at, receivedAt: t.receivedAt, minion: t.minion, hostname: t.hostname, rule: t.rule, priority: t.priority, output: t.output, fields: t.fields, tags: t.tags, source: t.source })
    .from(t)
    .where(conds.length ? and(...conds) : undefined)
    .orderBy(desc(t.id))
    .limit(limit + 1)
  return { events: rows.slice(0, limit), more: rows.length > limit }
}

/** Deletes alerts older than `days`; 0 keeps everything. */
export async function pruneFalco(db: Db, schema: Schema, days: number, now = new Date()) {
  if (days <= 0) return 0
  const rows = await db
    .delete(schema.falcoEvent)
    .where(lt(schema.falcoEvent.receivedAt, new Date(+now - days * 86_400_000)))
    .returning({ id: schema.falcoEvent.id })
  return rows.length
}
