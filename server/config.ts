import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { falcoPriority, type FalcoPriority } from '../src/lib/integrity'
import { masterHostFrom } from '../src/lib/master'
import { parseUbuntuVexUrl } from './ubuntu-status'
import { parseFixDeadlines, type FixDeadlines } from './vulns'

export interface Config {
  /** what this instance does: serve the UI and API (web), the background work (worker), or both */
  role: 'all' | 'web' | 'worker'
  port: number
  publicUrl: string
  dataDir: string
  databaseUrl: string
  dialect: 'sqlite' | 'pg'
  authSecret: string
  saltApi: {
    url: string
    username: string
    password: string
    eauth: string
    /** how long one call may take before it is given up on */
    timeoutMs?: number
    /** calls made for users at once; more wait in line */
    concurrency?: number
    /** calls made for schedules, presence checks and runbooks at once */
    backgroundConcurrency?: number
  }
  /** the master's address for minions (SALT_MASTER, else salt-api's host), offered in the bootstrap command */
  saltMaster: string | null
  staticDir: string
  /** Extra origins allowed to call the API with cookies (e.g. the Vite dev server). */
  trustedOrigins: string[]
  /** OSV.dev API, or a mirror of it, for the vulnerability check */
  osvApiUrl: string
  /** Canonical's VEX files, or a copy of them, for Ubuntu's own status of what has no fix; null asks nobody */
  ubuntuVexUrl: string | null
  /** How long job history is kept in the database. */
  historyDays: number
  /** How long audit entries are kept; 0 keeps them forever. */
  auditDays: number
  /** days to fix a vulnerability in once its fix is out, by severity; empty turns fix deadlines off */
  fixDeadlines: FixDeadlines
  /** Minutes between checks for minions that stopped responding; 0 turns the check off. */
  presenceMinutes: number
  /** risky: operators' commands that change minions need an admin's approval first */
  approval: 'off' | 'risky'
  /** the Slack app's signing secret, for the /salt command; null leaves Slack off */
  slackSigningSecret: string | null
  /** SMTP for email notifications, e.g. smtp://user:pass@mail.example.com:587; null leaves email off */
  smtpUrl: string | null
  /** the sender of those emails */
  smtpFrom: string
  /** what this instance (and its master) is called in the instance switcher, e.g. prod-eu */
  instanceName: string
  /** Behind a reverse proxy: take the client IP from X-Forwarded-For instead of the socket. */
  trustProxy: boolean
  /** Who may sign in with a password; 'admins' keeps it as a break-glass when SSO is on. */
  passwordLogin: 'all' | 'admins'
  oidc: OidcConfig | null
  /** Bearer token for GET /metrics (Prometheus); the endpoint is off without one. */
  metricsToken: string | null
  /** Falco alerts below this priority are dropped; at or above `notify`, they notify */
  falco: { keep: FalcoPriority; notify: FalcoPriority }
}

export interface OidcConfig {
  name: string
  discoveryUrl: string
  clientId: string
  clientSecret: string
  scopes: string[]
  /** claim holding groups/roles, e.g. "groups"; when set, the IdP decides roles on every sign-in */
  roleClaim: string | null
  groups: { admin: string[]; operator: string[]; viewer: string[] }
  defaultRole: 'admin' | 'operator' | 'viewer' | 'none'
}

const list = (v: string | undefined) => (v ?? '').split(',').map((s) => s.trim()).filter(Boolean)

function loadOidc(): OidcConfig | null {
  const issuer = process.env.OIDC_ISSUER?.replace(/\/+$/, '')
  if (!issuer) return null
  const roleClaim = process.env.OIDC_ROLE_CLAIM?.trim() || null
  const defaultRole = (process.env.OIDC_DEFAULT_ROLE ?? (roleClaim ? 'none' : 'viewer')) as OidcConfig['defaultRole']
  if (!['admin', 'operator', 'viewer', 'none'].includes(defaultRole)) throw new Error('OIDC_DEFAULT_ROLE must be admin, operator, viewer or none')
  return {
    name: process.env.OIDC_NAME ?? 'SSO',
    discoveryUrl: process.env.OIDC_DISCOVERY_URL ?? `${issuer}/.well-known/openid-configuration`,
    clientId: required('OIDC_CLIENT_ID'),
    clientSecret: required('OIDC_CLIENT_SECRET'),
    scopes: list(process.env.OIDC_SCOPES ?? 'openid,profile,email'),
    roleClaim,
    groups: { admin: list(process.env.OIDC_ADMIN_GROUPS), operator: list(process.env.OIDC_OPERATOR_GROUPS), viewer: list(process.env.OIDC_VIEWER_GROUPS) },
    defaultRole,
  }
}

function required(name: string) {
  const v = process.env[name]
  if (!v) throw new Error(`${name} is required`)
  return v
}

/** BETTER_AUTH_SECRET, or a random one persisted in the data dir on first start. */
function authSecret(dataDir: string) {
  if (process.env.BETTER_AUTH_SECRET) return process.env.BETTER_AUTH_SECRET
  const file = join(dataDir, 'auth-secret')
  if (existsSync(file)) return readFileSync(file, 'utf8').trim()
  const secret = randomBytes(32).toString('base64url')
  writeFileSync(file, secret, { mode: 0o600 })
  return secret
}

export function loadConfig(): Config {
  const dataDir = process.env.DATA_DIR ?? './data'
  mkdirSync(dataDir, { recursive: true })
  // an empty value (a compose file passing on an unset variable) is no value
  const databaseUrl = process.env.DATABASE_URL || `file:${join(dataDir, 'salt-shaker.db')}`
  const dialect = /^postgres(ql)?:\/\//.test(databaseUrl) ? 'pg' : 'sqlite'
  const role = (process.env.ROLE?.trim().toLowerCase() || 'all') as Config['role']
  if (!['all', 'web', 'worker'].includes(role)) throw new Error('ROLE must be all, web or worker')
  return {
    role,
    port: Number(process.env.PORT ?? 8080),
    publicUrl: (process.env.PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 8080}`).replace(/\/+$/, ''),
    dataDir,
    databaseUrl,
    dialect,
    authSecret: authSecret(dataDir),
    saltApi: {
      url: required('SALT_API_URL').replace(/\/+$/, ''),
      username: required('SALT_API_USERNAME'),
      password: required('SALT_API_PASSWORD'),
      eauth: process.env.SALT_API_EAUTH ?? 'pam',
      timeoutMs: Math.max(5, Number(process.env.SALT_API_TIMEOUT ?? 120) || 120) * 1000,
      concurrency: Math.max(1, Math.floor(Number(process.env.SALT_API_CONCURRENCY ?? 8)) || 8),
      backgroundConcurrency: Math.max(1, Math.floor(Number(process.env.SALT_API_BACKGROUND_CONCURRENCY ?? 2)) || 2),
    },
    saltMaster: process.env.SALT_MASTER?.trim() || masterHostFrom(process.env.SALT_API_URL),
    staticDir: process.env.STATIC_DIR ?? './dist',
    trustProxy: /^(1|true|yes)$/i.test(process.env.TRUST_PROXY ?? ''),
    passwordLogin: process.env.PASSWORD_LOGIN === 'admins' ? 'admins' : 'all',
    oidc: loadOidc(),
    metricsToken: process.env.METRICS_TOKEN?.trim() || null,
    falco: { keep: falcoPriority(process.env.FALCO_MIN_PRIORITY) ?? 'notice', notify: falcoPriority(process.env.FALCO_NOTIFY_PRIORITY) ?? 'warning' },
    historyDays: Math.max(1, Number(process.env.JOB_RETENTION_DAYS ?? 90) || 90),
    auditDays: Math.max(0, Math.floor(Number(process.env.AUDIT_RETENTION_DAYS ?? 0)) || 0),
    fixDeadlines: parseFixDeadlines(process.env.FIX_DEADLINE_DAYS),
    presenceMinutes: Math.max(0, Number(process.env.PRESENCE_CHECK_MINUTES ?? 5) || 0),
    approval: process.env.APPROVAL_REQUIRED === 'risky' ? 'risky' : 'off',
    slackSigningSecret: process.env.SLACK_SIGNING_SECRET?.trim() || null,
    smtpUrl: process.env.SMTP_URL?.trim() || null,
    smtpFrom: process.env.SMTP_FROM?.trim() || `Salt Shaker <salt-shaker@${hostOf(process.env.PUBLIC_URL) ?? 'localhost'}>`,
    instanceName: process.env.INSTANCE_NAME?.trim() || hostOf(process.env.PUBLIC_URL) || 'salt-shaker',
    osvApiUrl: (process.env.OSV_API_URL ?? 'https://api.osv.dev').replace(/\/+$/, ''),
    ubuntuVexUrl: parseUbuntuVexUrl(process.env.UBUNTU_VEX_URL),
    trustedOrigins: (process.env.TRUSTED_ORIGINS ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean),
  }
}

function hostOf(url: string | undefined) {
  try {
    return url ? new URL(url).hostname : null
  } catch {
    return null
  }
}
