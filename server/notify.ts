import { createHmac, randomBytes } from 'node:crypto'
import { and, eq, or, isNull } from 'drizzle-orm'
import type { Db, Schema } from './db'
import type { JobRet } from './history'
import { mailFor, readRecipients, type SendMail } from './mail'
import { jobFailedMessage, pendingKeyMessage, type Message } from './summaries'
import { loadVapidKeys, pushPayload, sendPush, vapidSubject, type VapidKeys } from './webpush'

export const EVENTS = {
  drift: 'A scheduled compliance check found drift or errors',
  patches: 'A scheduled patch scan found upgrades',
  vulns: 'A scheduled vulnerability scan found critical or high vulnerabilities with a fix',
  osquery: "A scheduled osquery query's results changed since its last run",
  integrity: 'A scheduled integrity check found signs of a break-in: something new or suspicious on a minion',
  falco: 'Falco saw something suspicious happen on a minion (at FALCO_NOTIFY_PRIORITY or above)',
  acceptance: 'An accepted vulnerability risk ends within 3 days, or has ended',
  deadline: 'A vulnerability is due for a fix within 3 days, or past its fix deadline',
  approval: 'A change is waiting for an admin to approve it',
  change: 'A change finished, was stopped by failures, or failed to start',
  schedule: 'Any scheduled run finished',
  job_failed: 'A job failed on any minion',
  pending_key: 'A new minion is waiting for key approval',
  minion_down: 'A minion stopped responding, or is back',
  report: 'A weekly summary of the fleet, on Mondays at 8:00',
  runbook: 'A runbook run finished, stopped or failed',
} as const
export type NotifyEvent = keyof typeof EVENTS
export const isEvent = (e: unknown): e is NotifyEvent => typeof e === 'string' && e in EVENTS

export const CHANNEL_KINDS = ['slack', 'teams', 'webhook', 'email'] as const
export type ChannelKind = (typeof CHANNEL_KINDS)[number]

const ICON = { info: 'ℹ️', warning: '⚠️', error: '🔴' }
const CARD_COLOR = { info: 'Default', warning: 'Warning', error: 'Attention' }

/**
 * The HTTP body for a channel: Slack's incoming-webhook format, an Adaptive Card for a Microsoft Teams
 * workflow ("When a Teams webhook request is received"), or plain JSON for anything else.
 */
export function payloadFor(kind: string, event: NotifyEvent, msg: Message, publicUrl: string) {
  const url = msg.path ? `${publicUrl}${msg.path}` : publicUrl
  if (kind === 'slack') {
    return { text: `${ICON[msg.severity]} *${msg.title}*\n${msg.lines.join('\n')}\n<${url}|Open in Salt Shaker>` }
  }
  if (kind === 'teams') {
    const text = (t: string, more: Record<string, unknown> = {}) => ({ type: 'TextBlock', text: t, wrap: true, ...more })
    return {
      type: 'message',
      attachments: [
        {
          contentType: 'application/vnd.microsoft.card.adaptive',
          contentUrl: null,
          content: {
            $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
            type: 'AdaptiveCard',
            version: '1.4',
            msteams: { width: 'Full' },
            body: [text(msg.title, { weight: 'Bolder', size: 'Medium', color: CARD_COLOR[msg.severity] }), ...msg.lines.map((l) => text(l, { spacing: 'Small' }))],
            actions: [{ type: 'Action.OpenUrl', title: 'Open in Salt Shaker', url }],
          },
        },
      ],
    }
  }
  return { source: 'salt-shaker', event, severity: msg.severity, title: msg.title, lines: msg.lines, url, at: new Date().toISOString() }
}

// how long to collect failing minions of one job before sending a single alert
const FAILURE_WINDOW_MS = 15_000
// don't alert again about the same pending key for a while (minions re-knock every ~10s)
const PENDING_KEY_QUIET_MS = 6 * 3600_000

/** A new signing secret for a webhook channel. */
export const newWebhookSecret = () => `whsec_${randomBytes(24).toString('base64url')}`

/**
 * The signature a JSON webhook carries: HMAC-SHA256 of "<timestamp>.<body>" with the channel's
 * secret, hex encoded. The receiver recomputes it and checks the timestamp is recent.
 */
export function signWebhook(secret: string, timestamp: number, body: string) {
  return createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex')
}

export class Notifier {
  private db: Db
  private schema: Schema
  private publicUrl: string
  private failures = new Map<string, { fun: string; by: string | null; minions: Set<string> }>()
  private pendingSeen = new Map<string, number>()
  /** sends email channels' messages; null when SMTP_URL isn't set */
  mail: SendMail | null = null
  private vapid: Promise<VapidKeys> | null = null

  constructor(db: Db, schema: Schema, publicUrl: string) {
    this.db = db
    this.schema = schema
    this.publicUrl = publicUrl
  }

  /** Sends to every enabled channel and every browser subscribed to the event; never throws. */
  async emit(event: NotifyEvent, msg: Message) {
    const t = this.schema.notificationChannel
    const channels = await this.db.select().from(t).where(eq(t.enabled, true))
    await Promise.all([
      ...channels.filter((ch) => (JSON.parse(ch.events) as string[]).includes(event)).map((ch) => this.send(ch.id, ch.kind, ch.url, event, msg, ch.secret)),
      this.pushAll(event, msg).catch((e) => console.warn(`notify: web push failed: ${e instanceof Error ? e.message : e}`)),
    ])
  }

  /** The server's VAPID keys, for browsers to subscribe with. */
  vapidKeys() {
    this.vapid ??= loadVapidKeys(this.db, this.schema).catch((e) => {
      this.vapid = null
      throw e
    })
    return this.vapid
  }

  /** Browsers of admins (the messages are about the whole fleet) that picked the event. */
  private async pushAll(event: NotifyEvent, msg: Message) {
    const p = this.schema.pushSubscription
    const u = this.schema.user
    const subs = await this.db
      .select({ id: p.id, endpoint: p.endpoint, p256dh: p.p256dh, auth: p.auth, events: p.events })
      .from(p)
      .innerJoin(u, eq(u.id, p.userId))
      .where(and(eq(u.role, 'admin'), or(isNull(u.banned), eq(u.banned, false))))
    const picked = subs.filter((s) => (JSON.parse(s.events) as string[]).includes(event))
    if (picked.length) await Promise.all(picked.map((s) => this.push(s, msg)))
  }

  /**
   * Pushes one message to one browser and records the outcome; a subscription the push service
   * no longer knows (the browser unsubscribed, or it expired) is deleted. Returns the error, if any.
   */
  async push(sub: { id: number; endpoint: string; p256dh: string; auth: string }, msg: Message): Promise<string | null> {
    const p = this.schema.pushSubscription
    let error: string | null = null
    try {
      const out = await sendPush(sub, pushPayload(msg, this.publicUrl), await this.vapidKeys(), vapidSubject(this.publicUrl), msg.severity === 'error' ? 'high' : 'normal')
      if ('gone' in out) {
        await this.db.delete(p).where(eq(p.id, sub.id))
        return 'The browser no longer accepts notifications; its subscription was removed'
      }
      if ('error' in out) error = out.error
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
    }
    try {
      await this.db.update(p).set(error ? { lastError: error } : { lastSentAt: new Date(), lastError: null }).where(eq(p.id, sub.id))
    } catch {
      // the subscription may have been deleted meanwhile
    }
    if (error) console.warn(`notify: push ${sub.id} failed: ${error}`)
    return error
  }

  /** Posts one message to one channel and records the outcome on it. */
  async send(id: number, kind: string, url: string, event: NotifyEvent, msg: Message, secret?: string | null): Promise<string | null> {
    const t = this.schema.notificationChannel
    let error: string | null = null
    try {
      error = kind === 'email' ? await this.sendMail(url, msg) : await this.post(kind, url, event, msg, secret)
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
    }
    try {
      await this.db.update(t).set(error ? { lastError: error } : { lastSentAt: new Date(), lastError: null }).where(eq(t.id, id))
    } catch {
      // the channel may have been deleted meanwhile
    }
    if (error) console.warn(`notify: channel ${id} failed: ${error}`)
    return error
  }

  private async post(kind: string, url: string, event: NotifyEvent, msg: Message, secret?: string | null) {
    const body = JSON.stringify(payloadFor(kind, event, msg, this.publicUrl))
    const headers: Record<string, string> = { 'Content-Type': 'application/json', 'User-Agent': 'salt-shaker' }
    if (secret && kind === 'webhook') {
      const ts = Math.floor(Date.now() / 1000)
      headers['X-Salt-Shaker-Timestamp'] = String(ts)
      headers['X-Salt-Shaker-Signature'] = `sha256=${signWebhook(secret, ts, body)}`
    }
    const res = await fetch(url, { method: 'POST', headers, body, signal: AbortSignal.timeout(10_000) })
    return res.ok ? null : `HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`
  }

  /** For email channels the "url" column holds the recipients. */
  private async sendMail(recipients: string, msg: Message) {
    const r = readRecipients(recipients)
    if ('error' in r) return r.error
    if (!this.mail) return 'Email is off: set SMTP_URL on the server'
    await this.mail(mailFor(msg, r.to, this.publicUrl))
    return null
  }

  /** Fed by the history recorder for every job return. */
  onReturn(r: JobRet) {
    if ((r.retcode ?? 0) === 0 && r.success !== false) return
    // scheduled runs report through their own summary instead
    if (r.shakerUser?.startsWith('schedule:')) return
    const pending = this.failures.get(r.jid)
    if (pending) {
      pending.minions.add(r.minion)
      return
    }
    this.failures.set(r.jid, { fun: r.fun, by: r.shakerUser ?? r.saltUser, minions: new Set([r.minion]) })
    setTimeout(() => {
      const f = this.failures.get(r.jid)
      this.failures.delete(r.jid)
      if (f) void this.emit('job_failed', jobFailedMessage(f.fun, [...f.minions].sort(), f.by, r.jid))
    }, FAILURE_WINDOW_MS)
  }

  /** Fed with every master event; reacts to minions knocking with an unaccepted key. */
  onEvent(tag: string, data: Record<string, unknown>) {
    if (tag !== 'salt/auth' || data.act !== 'pend' || typeof data.id !== 'string') return
    const last = this.pendingSeen.get(data.id) ?? 0
    if (Date.now() - last < PENDING_KEY_QUIET_MS) return
    this.pendingSeen.set(data.id, Date.now())
    void this.emit('pending_key', pendingKeyMessage(data.id))
  }
}
