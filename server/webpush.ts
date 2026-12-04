import { createECDH, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign, createCipheriv, type KeyObject } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Db, Schema } from './db'
import type { Message } from './summaries'

/**
 * Web Push without a library: the message is encrypted for the browser (RFC 8291, aes128gcm) and the
 * request carries a VAPID token (RFC 8292) signed with the server's key, so the push service knows
 * it's from the server the browser subscribed to.
 */

const b64 = (buf: Buffer | Uint8Array) => Buffer.from(buf).toString('base64url')
const unb64 = (s: string) => Buffer.from(s, 'base64url')

export interface VapidKeys {
  /** uncompressed P-256 point, base64url: what the browser's pushManager.subscribe() takes */
  publicKey: string
  privateKey: KeyObject
}

/** Keys as stored: the raw public point and the private JWK. */
export const vapidKeysFrom = (publicKey: string, privateJwk: string): VapidKeys => ({ publicKey, privateKey: createPrivateKey({ key: JSON.parse(privateJwk) as object, format: 'jwk' }) })

/** A new VAPID key pair: the public key as a raw point and the private one as a JWK. */
export function newVapidKeys() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = publicKey.export({ format: 'jwk' })
  return { publicKey: b64(Buffer.concat([Buffer.from([4]), unb64(jwk.x!), unb64(jwk.y!)])), privateKey: JSON.stringify(privateKey.export({ format: 'jwk' })) }
}

/**
 * The server's VAPID keys, made and stored on first use. Every instance of a cluster reads the same
 * row; when two make one at once, the first insert wins and both use it.
 */
export async function loadVapidKeys(db: Db, schema: Schema): Promise<VapidKeys> {
  const t = schema.pushKey
  const read = async () => (await db.select().from(t).where(eq(t.name, 'vapid')).limit(1))[0]
  let row = await read()
  if (!row) {
    const made = newVapidKeys()
    await db
      .insert(t)
      .values({ name: 'vapid', ...made, createdAt: new Date() })
      .onConflictDoNothing()
    row = (await read())!
  }
  return vapidKeysFrom(row.publicKey, row.privateKey)
}

/** The Authorization header for a push service: a VAPID JWT for its origin, valid for 12 hours. */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now = Date.now()) {
  const header = b64(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })))
  const claims = b64(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })))
  const signature = sign('sha256', Buffer.from(`${header}.${claims}`), { key: keys.privateKey, dsaEncoding: 'ieee-p1363' })
  return `vapid t=${header}.${claims}.${b64(signature)}, k=${keys.publicKey}`
}

/**
 * Encrypts a payload for one browser (RFC 8291): an ephemeral ECDH key with the browser's p256dh
 * key, mixed with its auth secret, gives the content key; the body is one aes128gcm record.
 * `ephemeral` and `salt` are only passed by tests, to check against the RFC's example.
 */
export function encryptPayload(payload: Buffer, p256dh: string, auth: string, ephemeral?: { privateKey: string }, salt = randomBytes(16)) {
  const uaPublic = unb64(p256dh)
  const ecdh = createECDH('prime256v1')
  if (ephemeral) ecdh.setPrivateKey(unb64(ephemeral.privateKey))
  else ecdh.generateKeys()
  const asPublic = ecdh.getPublicKey()
  const shared = ecdh.computeSecret(uaPublic)
  const ikm = Buffer.from(hkdfSync('sha256', shared, unb64(auth), Buffer.concat([Buffer.from('WebPush: info\0'), uaPublic, asPublic]), 32))
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16))
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12))
  const cipher = createCipheriv('aes-128-gcm', cek, nonce)
  // 0x02 marks the last (and only) record; no padding
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()])
  const rs = Buffer.alloc(4)
  rs.writeUInt32BE(4096)
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body])
}

// push services take at least 4 KB of encrypted payload; stay well under it
const MAX_PAYLOAD = 3000

/** What the service worker shows: title, body and the page a click opens. */
export function pushPayload(msg: Message, publicUrl: string) {
  const url = msg.path ? `${publicUrl}${msg.path}` : publicUrl
  const lines = [...msg.lines]
  const encode = () => Buffer.from(JSON.stringify({ title: msg.title, body: lines.join('\n'), url, severity: msg.severity }))
  let out = encode()
  while (out.length > MAX_PAYLOAD && lines.length > 1) {
    lines.splice(-2, 2, '…')
    out = encode()
  }
  if (out.length > MAX_PAYLOAD) {
    lines.splice(0, lines.length, lines[0].slice(0, 1000) + '…')
    out = encode()
  }
  return out
}

export type PushOutcome = { ok: true } | { gone: true } | { error: string }

/**
 * Sends one notification. A 404 or 410 from the push service means the browser unsubscribed or the
 * subscription expired: the caller drops it.
 */
export async function sendPush(sub: { endpoint: string; p256dh: string; auth: string }, payload: Buffer, keys: VapidKeys, subject: string, urgency: 'normal' | 'high' = 'normal'): Promise<PushOutcome> {
  let url: URL
  try {
    url = new URL(sub.endpoint)
  } catch {
    return { gone: true }
  }
  if (url.protocol !== 'https:') return { gone: true }
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: vapidAuthorization(sub.endpoint, keys, subject),
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      // kept for a day if the browser is offline; older alerts aren't worth showing
      TTL: '86400',
      Urgency: urgency,
    },
    body: new Uint8Array(encryptPayload(payload, sub.p256dh, sub.auth)),
    signal: AbortSignal.timeout(10_000),
  })
  if (res.status === 404 || res.status === 410) return { gone: true }
  return res.ok ? { ok: true } : { error: `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}` }
}

/** "sub" of the VAPID token: the server's https address, or a mailto that push services accept. */
export const vapidSubject = (publicUrl: string) => (publicUrl.startsWith('https://') ? publicUrl : 'mailto:salt-shaker@localhost')

/** A browser's public key must be an uncompressed P-256 point and its auth secret 16 bytes. */
export function validSubscriptionKeys(p256dh: unknown, auth: unknown): p256dh is string {
  if (typeof p256dh !== 'string' || typeof auth !== 'string') return false
  try {
    const point = unb64(p256dh)
    if (point.length !== 65 || point[0] !== 4) return false
    createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)) }, format: 'jwk' })
    return unb64(auth).length === 16
  } catch {
    return false
  }
}
