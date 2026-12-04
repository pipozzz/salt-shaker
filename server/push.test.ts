import { createDecipheriv, createECDH, hkdfSync } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Notifier } from './notify'
import { pushRoutes } from './routes/push'
import { openTestDatabase, testDialects } from './testdb'
import type { Env } from './types'

/** A browser's push keys, and how it reads what it's sent. */
function browser() {
  const ecdh = createECDH('prime256v1')
  ecdh.generateKeys()
  const auth = Buffer.alloc(16, 9)
  return {
    keys: { p256dh: ecdh.getPublicKey().toString('base64url'), auth: auth.toString('base64url') },
    read(body: Buffer) {
      const salt = body.subarray(0, 16)
      const asPublic = body.subarray(21, 21 + body[20])
      const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(asPublic), auth, Buffer.concat([Buffer.from('WebPush: info\0'), ecdh.getPublicKey(), asPublic]), 32))
      const key = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
      const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
      const data = body.subarray(21 + body[20])
      const d = createDecipheriv('aes-128-gcm', key, nonce)
      d.setAuthTag(data.subarray(-16))
      const plain = Buffer.concat([d.update(data.subarray(0, -16)), d.final()])
      return JSON.parse(plain.subarray(0, -1).toString()) as Record<string, string>
    },
  }
}

describe.each(testDialects)('web push (%s)', (dialect) => {
  let close: (() => Promise<unknown>) | null = null
  afterEach(async () => {
    vi.restoreAllMocks()
    await close?.()
    close = null
  })

  async function setup() {
    const opened = await openTestDatabase(dialect)
    close = opened.close
    const now = new Date()
    for (const [id, role] of [
      ['ada', 'admin'],
      ['bob', 'admin'],
      ['cy', 'operator'],
    ])
      await opened.db.insert(opened.schema.user).values({ id, name: id, email: `${id}@example.com`, username: id, role, createdAt: now, updatedAt: now })
    const notifier = new Notifier(opened.db, opened.schema, 'https://shaker.example')
    const as = (id: string, role: string) => {
      const app = new Hono<Env>()
      app.use('*', async (c, next) => {
        c.set('user', { id, name: id, username: id, role })
        await next()
      })
      app.route('/api', pushRoutes({ ...opened, notifier, audit: async () => undefined }))
      return async (method: string, path: string, body?: unknown) => {
        const res = await app.request(`/api${path}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined })
        return { status: res.status, body: (await res.json()) as Record<string, unknown> }
      }
    }
    const sent: Array<{ url: string; headers: Record<string, string>; body: Buffer }> = []
    let status = 201
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      sent.push({ url: String(url), headers: init!.headers as Record<string, string>, body: Buffer.from(init!.body as Uint8Array) })
      return new Response('', { status })
    })
    return { ...opened, notifier, as, sent, failWith: (s: number) => (status = s) }
  }

  it('sends the events a browser picked, encrypted for it', async () => {
    const t = await setup()
    const ada = t.as('ada', 'admin')
    const list = await ada('GET', '/push')
    expect(list.body.publicKey).toMatch(/^[\w-]{87}$/)

    const phone = browser()
    const sub = await ada('POST', '/push', { endpoint: 'https://fcm.googleapis.com/fcm/send/ada-phone', keys: phone.keys, events: ['job_failed'], label: 'Chrome on Android' })
    expect(sub.status).toBe(200)

    await t.notifier.emit('drift', { title: 'Drift', lines: [], severity: 'warning' })
    expect(t.sent).toEqual([])

    await t.notifier.emit('job_failed', { title: 'Job failed', lines: ['web-01'], severity: 'error', path: '/jobs/1' })
    expect(t.sent).toHaveLength(1)
    const [req] = t.sent
    expect(req.url).toBe('https://fcm.googleapis.com/fcm/send/ada-phone')
    expect(req.headers['Content-Encoding']).toBe('aes128gcm')
    expect(req.headers.Urgency).toBe('high')
    expect(req.headers.Authorization).toMatch(new RegExp(`^vapid t=[\\w-]+\\.[\\w-]+\\.[\\w-]+, k=${list.body.publicKey as string}$`))
    expect(phone.read(req.body)).toEqual({ title: 'Job failed', body: 'web-01', url: 'https://shaker.example/jobs/1', severity: 'error' })

    const [row] = await t.db.select().from(t.schema.pushSubscription)
    expect(row.lastSentAt).toBeTruthy()
  })

  it("shows every admin's browsers but only the owner's endpoint", async () => {
    const t = await setup()
    const ada = t.as('ada', 'admin')
    const bob = t.as('bob', 'admin')
    await ada('POST', '/push', { endpoint: 'https://push.example/ada', keys: browser().keys, events: ['drift'], label: 'Firefox on macOS' })
    await bob('POST', '/push', { endpoint: 'https://push.example/bob', keys: browser().keys, events: ['drift'] })
    const subs = (await ada('GET', '/push')).body.subscriptions as Array<Record<string, unknown>>
    expect(subs.map((s) => [s.user, s.label, s.mine, s.endpoint])).toEqual([
      ['ada', 'Firefox on macOS', true, 'https://push.example/ada'],
      ['bob', 'Browser', false, undefined],
    ])
  })

  it('checks what the browser sends, and keeps one row per endpoint', async () => {
    const t = await setup()
    const ada = t.as('ada', 'admin')
    const keys = browser().keys
    expect((await ada('POST', '/push', { endpoint: 'http://push.example/x', keys, events: ['drift'] })).status).toBe(400)
    expect((await ada('POST', '/push', { endpoint: 'https://push.example/x', keys: { ...keys, auth: 'abc' }, events: ['drift'] })).status).toBe(400)
    expect((await ada('POST', '/push', { endpoint: 'https://push.example/x', keys, events: ['nope'] })).status).toBe(400)
    await ada('POST', '/push', { endpoint: 'https://push.example/x', keys, events: ['drift'] })
    const again = await t.as('bob', 'admin')('POST', '/push', { endpoint: 'https://push.example/x', keys: browser().keys, events: ['report'] })
    const rows = await t.db.select().from(t.schema.pushSubscription)
    expect(rows.map((r) => [r.id, r.userId, r.events])).toEqual([[again.body.id, 'bob', '["report"]']])
  })

  it('drops a subscription the push service no longer knows', async () => {
    const t = await setup()
    const ada = t.as('ada', 'admin')
    const { body } = await ada('POST', '/push', { endpoint: 'https://push.example/gone', keys: browser().keys, events: ['drift'] })
    t.failWith(410)
    const test = await ada('POST', `/push/${body.id}/test`)
    expect(test.status).toBe(502)
    expect(await t.db.select().from(t.schema.pushSubscription)).toEqual([])
  })

  it('records other failures and keeps the subscription', async () => {
    const t = await setup()
    const ada = t.as('ada', 'admin')
    await ada('POST', '/push', { endpoint: 'https://push.example/busy', keys: browser().keys, events: ['drift'] })
    t.failWith(429)
    await t.notifier.emit('drift', { title: 'Drift', lines: [], severity: 'warning' })
    const [row] = await t.db.select().from(t.schema.pushSubscription)
    expect(row.lastError).toMatch(/^HTTP 429/)
  })

  it('stops when the user is no longer an admin, and is for admins only', async () => {
    const t = await setup()
    await t.as('bob', 'admin')('POST', '/push', { endpoint: 'https://push.example/bob', keys: browser().keys, events: ['drift'] })
    await t.db.update(t.schema.user).set({ role: 'operator' }).where(eq(t.schema.user.id, 'bob'))
    await t.notifier.emit('drift', { title: 'Drift', lines: [], severity: 'warning' })
    expect(t.sent).toEqual([])
    expect((await t.as('cy', 'operator')('GET', '/push')).status).toBe(403)
  })

  it('changes the events and removes a browser', async () => {
    const t = await setup()
    const ada = t.as('ada', 'admin')
    const { body } = await ada('POST', '/push', { endpoint: 'https://push.example/a', keys: browser().keys, events: ['drift'] })
    await ada('PATCH', `/push/${body.id}`, { events: ['report', 'drift'] })
    expect(((await ada('GET', '/push')).body.subscriptions as Array<{ events: string[] }>)[0].events).toEqual(['report', 'drift'])
    expect((await ada('DELETE', `/push/${body.id}`)).status).toBe(200)
    expect((await ada('DELETE', `/push/${body.id}`)).status).toBe(404)
  })
})
