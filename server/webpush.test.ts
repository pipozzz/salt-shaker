import { createDecipheriv, createECDH, createPublicKey, hkdfSync, verify } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { encryptPayload, loadVapidKeys, newVapidKeys, pushPayload, validSubscriptionKeys, vapidAuthorization, vapidKeysFrom, vapidSubject } from './webpush'
import { openTestDatabase, testDialects } from './testdb'

const unb64 = (s: string) => Buffer.from(s, 'base64url')

// RFC 8291, Appendix A
const RFC = {
  plaintext: 'When I grow up, I want to be a watermelon',
  asPrivate: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw',
  uaPublic: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
  uaPrivate: 'q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94',
  auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  salt: 'DGv6ra1nlYgDCS1FRnbzlw',
  body: 'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN',
}

/** What the browser does with a push body: the same derivation from its side. */
function decrypt(body: Buffer, uaPrivate: string, auth: string) {
  const salt = body.subarray(0, 16)
  const idlen = body[20]
  const asPublic = body.subarray(21, 21 + idlen)
  const ecdh = createECDH('prime256v1')
  ecdh.setPrivateKey(unb64(uaPrivate))
  const uaPublic = ecdh.getPublicKey()
  const ikm = Buffer.from(hkdfSync('sha256', ecdh.computeSecret(asPublic), unb64(auth), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32))
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
  const data = body.subarray(21 + idlen)
  const d = createDecipheriv('aes-128-gcm', cek, nonce)
  d.setAuthTag(data.subarray(-16))
  const plain = Buffer.concat([d.update(data.subarray(0, -16)), d.final()])
  expect(plain.at(-1)).toBe(2)
  return plain.subarray(0, -1).toString()
}

describe('encryptPayload', () => {
  it("matches RFC 8291's example", () => {
    const out = encryptPayload(Buffer.from(RFC.plaintext), RFC.uaPublic, RFC.auth, { privateKey: RFC.asPrivate }, unb64(RFC.salt))
    expect(out.toString('base64url')).toBe(RFC.body)
  })

  it('is readable by the browser it was made for, with a fresh key and salt each time', () => {
    const ua = createECDH('prime256v1')
    ua.generateKeys()
    const p256dh = ua.getPublicKey().toString('base64url')
    const auth = Buffer.alloc(16, 7).toString('base64url')
    const a = encryptPayload(Buffer.from('hello'), p256dh, auth)
    const b = encryptPayload(Buffer.from('hello'), p256dh, auth)
    expect(a.equals(b)).toBe(false)
    expect(decrypt(a, ua.getPrivateKey().toString('base64url'), auth)).toBe('hello')
  })
})

describe('vapidAuthorization', () => {
  it('signs a token for the push service origin that the public key verifies', () => {
    const made = newVapidKeys()
    const keys = vapidKeysFrom(made.publicKey, made.privateKey)
    const now = Date.UTC(2026, 11, 4)
    const header = vapidAuthorization('https://fcm.googleapis.com/fcm/send/abc', keys, 'https://salt.example.com', now)
    const [, token, k] = /^vapid t=([^,]+), k=(.+)$/.exec(header)!
    expect(k).toBe(made.publicKey)
    const [h, c, s] = token.split('.')
    expect(JSON.parse(unb64(c).toString())).toEqual({ aud: 'https://fcm.googleapis.com', exp: now / 1000 + 12 * 3600, sub: 'https://salt.example.com' })
    const point = unb64(made.publicKey)
    const pub = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') }, format: 'jwk' })
    expect(verify('sha256', Buffer.from(`${h}.${c}`), { key: pub, dsaEncoding: 'ieee-p1363' }, unb64(s))).toBe(true)
  })

  it('uses a mailto subject when the server has no https address', () => {
    expect(vapidSubject('https://salt.example.com')).toBe('https://salt.example.com')
    expect(vapidSubject('http://localhost:3100')).toBe('mailto:salt-shaker@localhost')
  })
})

describe('pushPayload', () => {
  it('carries the title, the lines and the link', () => {
    const p = JSON.parse(pushPayload({ title: 'Job failed', lines: ['a', 'b'], severity: 'error', path: '/jobs/1' }, 'https://s.example').toString())
    expect(p).toEqual({ title: 'Job failed', body: 'a\nb', url: 'https://s.example/jobs/1', severity: 'error' })
  })

  it('drops lines to fit a push message', () => {
    const lines = Array.from({ length: 200 }, (_, i) => `minion-${i} failed with a long reason that takes some room`)
    const out = pushPayload({ title: 't', lines, severity: 'error' }, 'https://s.example')
    expect(out.length).toBeLessThanOrEqual(3000)
    expect(JSON.parse(out.toString()).body).toMatch(/^minion-0 .*…$/s)
  })
})

describe('validSubscriptionKeys', () => {
  it('takes a P-256 point and a 16 byte secret only', () => {
    expect(validSubscriptionKeys(RFC.uaPublic, RFC.auth)).toBe(true)
    expect(validSubscriptionKeys(RFC.uaPublic, 'short')).toBe(false)
    expect(validSubscriptionKeys(Buffer.alloc(65, 4).toString('base64url'), RFC.auth)).toBe(false)
    expect(validSubscriptionKeys(undefined, RFC.auth)).toBe(false)
  })
})

describe.each(testDialects)('loadVapidKeys on %s', (dialect) => {
  let close: (() => Promise<unknown>) | undefined
  afterEach(async () => close?.())

  it('makes the key pair once and keeps it', async () => {
    const t = await openTestDatabase(dialect)
    close = t.close
    const [a, b] = await Promise.all([loadVapidKeys(t.db, t.schema), loadVapidKeys(t.db, t.schema)])
    const c = await loadVapidKeys(t.db, t.schema)
    expect(a.publicKey).toBe(b.publicKey)
    expect(c.publicKey).toBe(a.publicKey)
    expect(unb64(a.publicKey)).toHaveLength(65)
  })
})
