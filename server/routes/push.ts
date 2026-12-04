import { asc, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import type { Db, Schema } from '../db'
import { isEvent, type Notifier } from '../notify'
import { validSubscriptionKeys } from '../webpush'
import type { AuditRow, Env } from '../types'

class BadRequest extends Error {}

/**
 * Web Push: admins turn on notifications in a browser and pick the events it gets. Admins only, like
 * the other channels, because the messages are about the whole fleet. A push endpoint can only be
 * used with the server's VAPID key, but it still identifies a browser, so only its owner sees it.
 */
export function pushRoutes({ db, schema, notifier, audit }: { db: Db; schema: Schema; notifier: Notifier; audit: (row: AuditRow) => Promise<unknown> }) {
  const r = new Hono<Env>()
  const p = schema.pushSubscription

  for (const path of ['/push', '/push/*']) {
    r.use(path, async (c, next) => {
      const user = c.get('user')
      if (!user) return c.json({ error: 'Not signed in' }, 401)
      if (user.role !== 'admin') return c.json({ error: 'Admins only' }, 403)
      await next()
    })
  }
  r.onError((e, c) => (e instanceof BadRequest ? c.json({ error: e.message }, 400) : c.json({ error: 'Internal error' }, 500)))

  const who = (c: { get: (k: 'user') => Env['Variables']['user'] }) => {
    const u = c.get('user')!
    return { userId: u.id, username: u.username ?? u.name, role: u.role }
  }
  const readEvents = (v: unknown) => {
    if (!Array.isArray(v) || !v.every(isEvent)) throw new BadRequest('Choose events from the list')
    return JSON.stringify([...new Set(v)])
  }
  const readLabel = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 80) : 'Browser')

  /** The server's public key for pushManager.subscribe(), and every admin's browsers. */
  r.get('/push', async (c) => {
    const me = c.get('user')!.id
    const [{ publicKey }, rows] = await Promise.all([
      notifier.vapidKeys(),
      db
        .select({ id: p.id, userId: p.userId, endpoint: p.endpoint, label: p.label, events: p.events, createdAt: p.createdAt, lastSentAt: p.lastSentAt, lastError: p.lastError, username: schema.user.username, name: schema.user.name })
        .from(p)
        .innerJoin(schema.user, eq(schema.user.id, p.userId))
        .orderBy(asc(p.createdAt)),
    ])
    return c.json({
      publicKey,
      subscriptions: rows.map(({ endpoint, userId, username, name, events, ...s }) => ({
        ...s,
        user: username ?? name,
        mine: userId === me,
        events: JSON.parse(events) as string[],
        // lets a browser find its own row; nobody else's
        ...(userId === me ? { endpoint } : {}),
      })),
    })
  })

  /** Saves the browser's subscription; subscribing again (new keys, or another user) replaces it. */
  r.post('/push', async (c) => {
    const body = (await c.req.json()) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown }; events?: unknown; label?: unknown }
    const endpoint = typeof body.endpoint === 'string' ? body.endpoint : ''
    let url: URL | null = null
    try {
      url = new URL(endpoint)
    } catch {
      // checked below
    }
    if (!url || url.protocol !== 'https:' || endpoint.length > 2000) throw new BadRequest('The browser gave an invalid push endpoint')
    const { p256dh, auth } = body.keys ?? {}
    if (!validSubscriptionKeys(p256dh, auth)) throw new BadRequest('The browser gave invalid push keys')
    const values = { userId: who(c).userId, endpoint, p256dh, auth: auth as string, label: readLabel(body.label), events: readEvents(body.events) }
    const [row] = await db
      .insert(p)
      .values({ ...values, createdAt: new Date() })
      .onConflictDoUpdate({ target: p.endpoint, set: { ...values, lastError: null } })
      .returning({ id: p.id })
    await audit({ ...who(c), client: 'admin', fun: 'push.subscribe', target: values.label, args: JSON.stringify({ events: body.events, service: url.host }), outcome: 'ok' })
    return c.json({ id: row.id })
  })

  r.patch('/push/:id', async (c) => {
    const id = Number(c.req.param('id'))
    const body = (await c.req.json()) as Record<string, unknown>
    const [current] = await db.select({ id: p.id, label: p.label }).from(p).where(eq(p.id, id))
    if (!current) return c.json({ error: 'Not found' }, 404)
    const events = readEvents(body.events)
    await db.update(p).set({ events }).where(eq(p.id, id))
    await audit({ ...who(c), client: 'admin', fun: 'push.update', target: current.label, args: events, outcome: 'ok' })
    return c.json({ ok: true })
  })

  /** Stops notifications to a browser: its own when it turns them off, or any, e.g. a lost laptop. */
  r.delete('/push/:id', async (c) => {
    const id = Number(c.req.param('id'))
    const [current] = await db.select({ id: p.id, label: p.label }).from(p).where(eq(p.id, id))
    if (!current) return c.json({ error: 'Not found' }, 404)
    await db.delete(p).where(eq(p.id, id))
    await audit({ ...who(c), client: 'admin', fun: 'push.unsubscribe', target: current.label, outcome: 'ok' })
    return c.json({ ok: true })
  })

  r.post('/push/:id/test', async (c) => {
    const [sub] = await db.select().from(p).where(eq(p.id, Number(c.req.param('id'))))
    if (!sub) return c.json({ error: 'Not found' }, 404)
    const error = await notifier.push(sub, {
      title: 'Test notification from Salt Shaker',
      lines: [`Sent by ${who(c).username} to check notifications in ${sub.label}.`],
      severity: 'info',
      path: '/notifications',
    })
    return error ? c.json({ error }, 502) : c.json({ ok: true })
  })

  return r
}
