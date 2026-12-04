/**
 * The browser's side of Web Push: the service worker in public/sw.js shows what the server sends.
 * Push needs a secure page (https, or localhost) and, on iPhone and iPad, Salt Shaker added to the
 * home screen.
 */

export type PushSupport = 'ok' | 'insecure' | 'unsupported' | 'ios-home-screen'

export function pushSupport(): PushSupport {
  if (!window.isSecureContext) return 'insecure'
  if ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window) return 'ok'
  // Safari on iOS has push only for web apps on the home screen
  if (/iPhone|iPad|iPod/.test(navigator.userAgent)) return 'ios-home-screen'
  return 'unsupported'
}

const registration = () => navigator.serviceWorker.register('/sw.js', { scope: '/' })

/** This browser's current subscription, if it has one; never asks for permission. */
export async function currentSubscription() {
  if (pushSupport() !== 'ok') return null
  const reg = await navigator.serviceWorker.getRegistration('/')
  return (await reg?.pushManager.getSubscription()) ?? null
}

/**
 * Asks for permission and subscribes with the server's key. A subscription made with another key
 * (e.g. the database was replaced) can't receive our messages, so it's replaced.
 */
export async function subscribe(publicKey: string) {
  const permission = await Notification.requestPermission()
  if (permission !== 'granted') throw new Error(permission === 'denied' ? 'Notifications are blocked for this site. Allow them in the browser’s site settings, then try again.' : 'Notifications weren’t allowed.')
  const reg = await registration()
  await navigator.serviceWorker.ready
  const key = base64UrlToBytes(publicKey)
  const existing = await reg.pushManager.getSubscription()
  if (existing) {
    const current = existing.options.applicationServerKey
    if (current && sameBytes(new Uint8Array(current), key)) return existing
    await existing.unsubscribe()
  }
  return reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
}

/** What the server needs to send to this subscription. */
export function subscriptionKeys(sub: PushSubscription) {
  const json = sub.toJSON() as { keys?: { p256dh?: string; auth?: string } }
  return { endpoint: sub.endpoint, keys: { p256dh: json.keys?.p256dh ?? '', auth: json.keys?.auth ?? '' } }
}

/** "Firefox on macOS": enough to tell an admin's browsers apart in the list. */
export function browserLabel(ua = navigator.userAgent) {
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'Browser'
  const os = /iPhone|iPad|iPod/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : ''
  return os ? `${browser} on ${os}` : browser
}

function base64UrlToBytes(s: string) {
  const bin = atob(s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4))
  return Uint8Array.from(bin, (c) => c.charCodeAt(0))
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i])
