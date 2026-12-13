import { parseOsquery } from './osquery'

/*
 * Integrity checks: signs that someone got into a minion, read with osquery in one query. Two kinds:
 *
 * - drift: what a minion has (accounts, SSH keys, cron jobs, services, ports, where people log in
 *   from) is recorded the first time as its baseline; afterwards anything new is a finding.
 * - indicator: things that are suspicious wherever they are (a second root, /etc/ld.so.preload,
 *   programs running from /tmp), a finding from the first check on.
 *
 * The check runs on the minion, so an attacker with root can hide from it: it catches the usual
 * break-ins (a planted key, a cron job, a miner), not a careful one.
 */

export type IntegritySeverity = 'high' | 'medium'

export interface IntegrityCheck {
  id: string
  kind: 'drift' | 'indicator'
  severity: IntegritySeverity
  title: string
  /** what a finding means, and what to look at */
  why: string
  /** an osquery (SQLite) query with the columns item (what's found, also its key) and detail */
  sql: string
  /** kept in the baseline when it's no longer there (logins: wtmp rotates) */
  sticky?: boolean
}

const inTmp = (col: string) => `(${col} LIKE '/tmp/%' OR ${col} LIKE '/var/tmp/%' OR ${col} LIKE '/dev/shm/%')`

export const INTEGRITY_CHECKS: IntegrityCheck[] = [
  {
    id: 'uid0',
    kind: 'indicator',
    severity: 'high',
    title: 'Another account with user id 0',
    why: 'An account with uid 0 is root under another name: a classic backdoor.',
    sql: `SELECT username AS item, 'uid 0, ' || shell AS detail FROM users WHERE uid = 0 AND username != 'root'`,
  },
  {
    id: 'ld-preload',
    kind: 'indicator',
    severity: 'high',
    title: '/etc/ld.so.preload is in use',
    why: 'It loads a library into every program; userland rootkits use it to hide files and processes. Few systems have one.',
    sql: `SELECT path AS item, size || ' bytes' AS detail FROM file WHERE path = '/etc/ld.so.preload' AND size > 0`,
  },
  {
    id: 'tmp-process',
    kind: 'indicator',
    severity: 'high',
    title: 'A program runs from a temporary directory',
    why: 'Software is installed in /usr or /opt; a program started from /tmp, /var/tmp or /dev/shm is how droppers and miners run.',
    sql: `SELECT path AS item, name || ' (pid ' || pid || ')' AS detail FROM processes WHERE ${inTmp('path')}`,
  },
  {
    id: 'suid-tmp',
    kind: 'indicator',
    severity: 'high',
    title: 'A setuid program in a temporary directory',
    why: 'A setuid binary in /tmp, /var/tmp or /dev/shm gives root to whoever runs it: almost always planted.',
    sql: `SELECT path AS item, 'owned by ' || username AS detail FROM suid_bin WHERE ${inTmp('path')}`,
  },
  {
    id: 'ssh-keys',
    kind: 'drift',
    severity: 'high',
    title: 'New authorized SSH key',
    why: 'A key in authorized_keys lets its holder log in without a password; adding one is the usual way to keep access.',
    sql: `SELECT u.username || ' ' || k.algorithm || ' …' || substr(k.key, -16) AS item, k.key_file AS detail FROM users u CROSS JOIN authorized_keys k USING (uid)`,
  },
  {
    id: 'accounts',
    kind: 'drift',
    severity: 'high',
    title: 'New account that can log in',
    why: 'A local account with a login shell that wasn’t there before.',
    sql: `SELECT username AS item, 'uid ' || uid || ', ' || shell AS detail FROM users WHERE shell NOT LIKE '%nologin' AND shell NOT LIKE '%false' AND shell NOT LIKE '%sync'`,
  },
  {
    id: 'sudoers',
    kind: 'drift',
    severity: 'high',
    title: 'New sudo rule',
    why: 'A sudoers line that wasn’t there before: who may become root, and how.',
    sql: `SELECT trim(header || ' ' || rule_details) AS item, source AS detail FROM sudoers WHERE header NOT LIKE 'Defaults%'`,
  },
  {
    id: 'cron',
    kind: 'drift',
    severity: 'high',
    title: 'New cron job',
    why: 'A scheduled command that wasn’t there before: a common way to come back after a reboot or a cleanup.',
    sql: `SELECT path || ': ' || command AS item, COALESCE(NULLIF(event, ''), minute || ' ' || hour || ' ' || day_of_month || ' ' || month || ' ' || day_of_week) AS detail FROM crontab`,
  },
  {
    id: 'deleted-binary',
    kind: 'drift',
    severity: 'high',
    title: 'New process whose program is gone',
    why: 'A running program deleted from disk (or run from memory, memfd) outside the system directories: malware often deletes itself once started.',
    sql: `SELECT name || ' ' || path AS item, 'pid ' || pid AS detail FROM processes WHERE on_disk = 0 AND path != '' AND path NOT LIKE '/usr/%' AND path NOT LIKE '/bin/%' AND path NOT LIKE '/sbin/%' AND path NOT LIKE '/lib%' AND path NOT LIKE '/opt/%' AND path NOT LIKE '/snap/%'`,
  },
  {
    id: 'services',
    kind: 'drift',
    severity: 'medium',
    title: 'New running service',
    why: 'A systemd service running that wasn’t before: new software, or something that wants to survive a reboot.',
    sql: `SELECT id AS item, COALESCE(NULLIF(fragment_path, ''), description) AS detail FROM systemd_units WHERE id LIKE '%.service' AND active_state = 'active' AND id NOT LIKE 'user@%' AND id NOT LIKE 'user-runtime-dir@%' AND id NOT LIKE 'run-%'`,
  },
  {
    id: 'ports',
    kind: 'drift',
    severity: 'medium',
    title: 'New listening port',
    why: 'A program accepting connections from the network that didn’t before: new software, or a backdoor waiting for its owner.',
    sql: `SELECT CASE l.protocol WHEN 6 THEN 'tcp' WHEN 17 THEN 'udp' ELSE l.protocol END || '/' || l.port || ' ' || COALESCE(p.name, '?') AS item, l.address || ' ' || COALESCE(p.path, '') AS detail FROM listening_ports l LEFT JOIN processes p USING (pid) WHERE l.port != 0 AND l.address NOT LIKE '127.%' AND l.address != '::1' AND (l.protocol = 6 OR l.port < 32768)`,
  },
  {
    id: 'logins',
    kind: 'drift',
    severity: 'medium',
    title: 'Login from a new place',
    why: 'Someone logged in as this user from an address that never logged in as them before.',
    sql: `SELECT username || ' from ' || host AS item, 'last ' || datetime(max(time), 'unixepoch') || ' UTC' AS detail FROM last WHERE type = 7 AND host != '' AND host NOT LIKE ':%' GROUP BY username, host`,
    sticky: true,
  },
]

export const integrityCheck = (id: string) => INTEGRITY_CHECKS.find((c) => c.id === id)

/** Tells the integrity query apart from others (the demo answers it). */
export const isIntegritySql = (sql: string) => sql.trim().startsWith(`SELECT '${INTEGRITY_CHECKS[0].id}' AS check_id,`)

/** The one query that runs every check on a minion: a row per thing found. */
export function integritySql(checks: IntegrityCheck[] = INTEGRITY_CHECKS) {
  return checks.map((c) => `SELECT '${c.id}' AS check_id, item, detail FROM (${c.sql})`).join('\nUNION ALL\n')
}

export interface IntegrityItem {
  check: string
  item: string
  detail: string
}

export type IntegrityResult = { items: IntegrityItem[] } | { error: string; missing?: boolean }

/** One minion's cmd.run return: what it has, once per check and item; or why the check didn't run. */
export function readIntegrity(ret: unknown, checks: IntegrityCheck[] = INTEGRITY_CHECKS): IntegrityResult {
  const res = parseOsquery(ret)
  if (!('rows' in res)) return res
  const known = new Set(checks.map((c) => c.id))
  const seen = new Map<string, IntegrityItem>()
  for (const row of res.rows) {
    const check = row.check_id
    const item = (row.item ?? '').slice(0, 500)
    if (!known.has(check) || !item) continue
    const key = `${check}\n${item}`
    if (!seen.has(key)) seen.set(key, { check, item, detail: (row.detail ?? '').slice(0, 500) })
  }
  return { items: [...seen.values()] }
}

/*
 * Falco: watches system calls as they happen and posts an alert for each rule that matches (a
 * shell in a container, a read of /etc/shadow, a binary written to /usr/bin). Salt Shaker installs
 * it from the falcosecurity packages with the modern eBPF probe and has it post to its own URL.
 */

export const FALCO_INSTALL_MARKER = 'salt-shaker:falco-install'

export const FALCO_PRIORITIES = ['emergency', 'alert', 'critical', 'error', 'warning', 'notice', 'informational', 'debug'] as const
export type FalcoPriority = (typeof FALCO_PRIORITIES)[number]

/** Falco's priority names, as it sends them ("Critical", "Info", …), in lower case; null for others. */
export function falcoPriority(p: unknown): FalcoPriority | null {
  const s = String(p ?? '').toLowerCase()
  if (s === 'info') return 'informational'
  return (FALCO_PRIORITIES as readonly string[]).includes(s) ? (s as FalcoPriority) : null
}

/** Whether `p` is at least as urgent as `min`. */
export const atLeast = (p: FalcoPriority, min: FalcoPriority) => FALCO_PRIORITIES.indexOf(p) <= FALCO_PRIORITIES.indexOf(min)

const shellQuote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

/**
 * Installs Falco (apt or dnf/yum, modern eBPF probe, which needs a kernel with BTF, usually 5.8+)
 * and has it post its alerts as JSON to `url`. Running it again only rewrites that setting, which
 * is how a new URL reaches minions that have Falco already.
 */
export function falcoInstallScript(url: string) {
  return [
    `# ${FALCO_INSTALL_MARKER} v1`,
    'set -e',
    `URL=${shellQuote(url)}`,
    'if ! command -v falco >/dev/null 2>&1; then',
    '  if [ ! -e /sys/kernel/btf/vmlinux ]; then echo "Falco needs a kernel with BTF (usually 5.8 or newer); this one is $(uname -r)" >&2; exit 1; fi',
    '  fetch() { if command -v curl >/dev/null 2>&1; then curl -fsSL "$1"; else wget -qO- "$1"; fi; }',
    '  export FALCO_FRONTEND=noninteractive FALCO_DRIVER_CHOICE=modern_ebpf',
    '  if command -v apt-get >/dev/null 2>&1; then',
    '    export DEBIAN_FRONTEND=noninteractive',
    '    mkdir -p /etc/apt/keyrings',
    '    fetch https://falco.org/repo/falcosecurity-packages.asc > /etc/apt/keyrings/falco.asc',
    '    echo "deb [signed-by=/etc/apt/keyrings/falco.asc] https://download.falco.org/packages/deb stable main" > /etc/apt/sources.list.d/falcosecurity.list',
    '    apt-get update -qq -o Dir::Etc::sourcelist=sources.list.d/falcosecurity.list -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0',
    '    apt-get install -y -qq falco >/dev/null',
    '  elif command -v dnf >/dev/null 2>&1 || command -v yum >/dev/null 2>&1; then',
    '    rpm --import https://falco.org/repo/falcosecurity-packages.asc',
    '    fetch https://falco.org/repo/falcosecurity-rpm.repo > /etc/yum.repos.d/falcosecurity.repo',
    '    if command -v dnf >/dev/null 2>&1; then dnf install -y -q falco; else yum install -y -q falco; fi',
    '  else',
    '    echo "Falco packages exist for apt and dnf/yum systems only" >&2; exit 1',
    '  fi',
    'fi',
    'mkdir -p /etc/falco/config.d',
    'cat > /etc/falco/config.d/salt-shaker.yaml <<EOF',
    '# written by Salt Shaker: post every alert to it as JSON',
    'json_output: true',
    'json_include_output_property: true',
    'json_include_tags_property: true',
    'http_output:',
    '  enabled: true',
    '  url: "$URL"',
    'EOF',
    'chmod 600 /etc/falco/config.d/salt-shaker.yaml',
    'systemctl enable falco-modern-bpf.service >/dev/null 2>&1 || true',
    'systemctl restart falco-modern-bpf.service',
    'falco --version | head -1',
    '',
  ].join('\n')
}

export const FALCO_INSTALL_KWARG = { python_shell: true, shell: '/bin/sh', timeout: 900 }
