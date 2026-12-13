import { count, desc, eq, gte } from 'drizzle-orm'
import { Hono } from 'hono'
import { falcoPriority, INTEGRITY_CHECKS } from '../../src/lib/integrity'
import type { Db, Schema } from '../db'
import { checkFalcoToken, falcoToken, falcoUrl, listFalcoEvents, readFalcoBody, storeFalcoAlerts, type FalcoOptions } from '../falco'
import { acceptFindings, resetBaseline } from '../integrity'
import type { Notifier } from '../notify'
import type { AuditRow, Env, SessionUser } from '../types'
import { sees, type Visible } from '../visible'

const MAX_BODY = 1_000_000
const DAY_MS = 86_400_000

/**
 * The integrity check's findings and Falco's alerts, for everyone signed in (a scoped user sees
 * their minions'); admins accept findings, reset baselines and set Falco up. Falco itself posts to
 * /ingest/falco/<token>, which signs in with the token alone.
 */
export function integrityRoutes({
  db,
  schema,
  notifier,
  audit,
  publicUrl,
  falco,
  visibleTo = async () => null,
}: {
  db: Db
  schema: Schema
  notifier: Pick<Notifier, 'emit'>
  audit: (row: AuditRow) => Promise<unknown>
  publicUrl: string
  falco: FalcoOptions
  visibleTo?: (user: SessionUser) => Promise<Visible>
}) {
  const r = new Hono<Env>()

  r.post('/ingest/falco/:token', async (c) => {
    if (!(await checkFalcoToken(db, schema, c.req.param('token')))) return c.json({ error: 'Unknown token' }, 401)
    if (Number(c.req.header('content-length') ?? 0) > MAX_BODY) return c.json({ error: 'Too large' }, 413)
    const body = await c.req.text()
    if (body.length > MAX_BODY) return c.json({ error: 'Too large' }, 413)
    const alerts = readFalcoBody(body)
    const { stored, messages } = await storeFalcoAlerts(db, schema, alerts, falco)
    for (const msg of messages) void notifier.emit('falco', msg).catch(() => undefined)
    return c.json({ ok: true, stored })
  })

  // only these paths: a '*' here would apply to every /api route mounted after this one
  for (const path of ['/integrity', '/integrity/*', '/falco', '/falco/*']) {
    r.use(path, async (c, next) => {
      const user = c.get('user')
      if (!user) return c.json({ error: 'Not signed in' }, 401)
      if (user.role === 'none') return c.json({ error: 'No role' }, 403)
      const admin = c.req.method !== 'GET' || c.req.path.endsWith('/falco/setup')
      if (admin && user.role !== 'admin') return c.json({ error: 'Admins only' }, 403)
      await next()
    })
  }

  const visible = (c: { get: (k: 'user') => Env['Variables']['user'] }) => visibleTo(c.get('user')!)
  const who = (u: SessionUser) => u.username ?? u.name

  /** What's new on each minion, each minion's last check, the integrity schedules and Falco's last day. */
  r.get('/integrity', async (c) => {
    const v = await visible(c)
    const only = c.req.query('minion')
    const t = schema.integrityItem
    const m = schema.integrityMinion
    const want = (id: string) => sees(v, id) && (!only || id === only)
    const findings = (await db.select().from(t).where(eq(t.state, 'new')).orderBy(t.minion, desc(t.firstSeen))).filter((f) => want(f.minion))
    const counts = await db.select({ minion: t.minion, state: t.state, n: count() }).from(t).groupBy(t.minion, t.state)
    const byMinion = new Map<string, Record<string, number>>()
    for (const row of counts) {
      if (!want(row.minion)) continue
      const n = byMinion.get(row.minion) ?? {}
      n[row.state] = Number(row.n)
      byMinion.set(row.minion, n)
    }
    const minions = (await db.select().from(m).orderBy(m.minion))
      .filter((row) => want(row.minion))
      .map((row) => ({ ...row, baseline: byMinion.get(row.minion)?.baseline ?? 0, accepted: byMinion.get(row.minion)?.accepted ?? 0, findings: byMinion.get(row.minion)?.new ?? 0 }))
    const s = schema.schedule
    const schedules = await db.select({ id: s.id, name: s.name, target: s.target, targetType: s.targetType, cron: s.cron, enabled: s.enabled, lastRunAt: s.lastRunAt }).from(s).where(eq(s.kind, 'integrity'))
    const f = schema.falcoEvent
    const since = new Date(Date.now() - DAY_MS)
    const recent = (await db.select({ minion: f.minion, priority: f.priority, n: count() }).from(f).where(gte(f.receivedAt, since)).groupBy(f.minion, f.priority)).filter((row) => want(row.minion))
    const [last] = await db.select({ at: f.receivedAt, minion: f.minion }).from(f).orderBy(desc(f.id)).limit(1)
    const token = await db.select({ createdAt: schema.ingestToken.createdAt }).from(schema.ingestToken).where(eq(schema.ingestToken.name, 'falco')).limit(1)
    return c.json({
      findings,
      minions,
      schedules,
      falco: {
        setUp: token.length > 0,
        lastAt: last && want(last.minion) ? last.at : null,
        day: recent.reduce((n, row) => n + Number(row.n), 0),
        urgent: recent.filter((row) => ['emergency', 'alert', 'critical'].includes(row.priority)).reduce((n, row) => n + Number(row.n), 0),
        minions: [...new Set(recent.map((row) => row.minion))].length,
        notify: falco.notify,
        keep: falco.keep,
      },
    })
  })

  /** Everything known on one minion: its baseline and accepted items too. */
  r.get('/integrity/minions/:id/items', async (c) => {
    const id = c.req.param('id')
    if (!sees(await visible(c), id)) return c.json({ items: [] })
    const t = schema.integrityItem
    const order = new Map(INTEGRITY_CHECKS.map((ch, i) => [ch.id, i]))
    const items = (await db.select().from(t).where(eq(t.minion, id))).sort((a, b) => (order.get(a.check) ?? 99) - (order.get(b.check) ?? 99) || a.item.localeCompare(b.item))
    return c.json({ items })
  })

  /** Marks findings as fine: { ids } or { minion } (all of its findings). */
  r.post('/integrity/accept', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { ids?: unknown; minion?: unknown }
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is number => Number.isInteger(x)).slice(0, 1000) : undefined
    const minion = typeof body.minion === 'string' ? body.minion : undefined
    if (!ids?.length && !minion) return c.json({ error: 'Say which findings: ids or a minion' }, 400)
    const user = c.get('user')!
    const rows = await acceptFindings(db, schema, who(user), { ids, minion })
    if (rows.length) {
      const minions = [...new Set(rows.map((row) => row.minion))]
      await audit({ userId: user.id, username: who(user), role: user.role, client: 'admin', fun: 'integrity.accept', target: minions.join(','), targetType: 'list', args: JSON.stringify({ findings: rows.map((row) => `${row.check}: ${row.item}`).slice(0, 50) }), outcome: 'ok' })
    }
    return c.json({ accepted: rows.length })
  })

  /** Forgets a minion's baseline, so its next check takes a new one (after a rebuild, say). */
  r.post('/integrity/minions/:id/reset', async (c) => {
    const id = c.req.param('id')
    const user = c.get('user')!
    await resetBaseline(db, schema, id)
    await audit({ userId: user.id, username: who(user), role: user.role, client: 'admin', fun: 'integrity.reset', target: id, targetType: 'list', outcome: 'ok' })
    return c.json({ ok: true })
  })

  /** Falco's alerts, newest first: ?minion=, ?priority= (at least), ?before=<id>, ?limit=. */
  r.get('/falco/events', async (c) => {
    const v = await visible(c)
    const minion = c.req.query('minion') || undefined
    if (minion && !sees(v, minion)) return c.json({ events: [], more: false })
    const res = await listFalcoEvents(db, schema, {
      minion,
      minions: v && !minion ? [...v] : null,
      priority: falcoPriority(c.req.query('priority')) ?? undefined,
      before: Number(c.req.query('before')) || undefined,
      limit: Number(c.req.query('limit')) || undefined,
    })
    return c.json(res)
  })

  /** The URL Falco posts to (with its token, made now if there's none), for installing Falco. */
  r.get('/falco/setup', async (c) => c.json({ url: falcoUrl(publicUrl, await falcoToken(db, schema)), keep: falco.keep, notify: falco.notify }))

  /** A new token: minions keep posting with the old one, and are refused, until Falco is set up on them again. */
  r.post('/falco/token', async (c) => {
    const user = c.get('user')!
    const token = await falcoToken(db, schema, true)
    await audit({ userId: user.id, username: who(user), role: user.role, client: 'admin', fun: 'falco.rotate_token', target: 'falco', targetType: 'glob', outcome: 'ok' })
    return c.json({ url: falcoUrl(publicUrl, token) })
  })

  return r
}

