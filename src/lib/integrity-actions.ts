/*
 * What an admin can do about an integrity finding or a Falco alert, as shell scripts run with
 * cmd.run on the one minion: kill a process, lock an account, take out an SSH key, a cron job or a
 * service, move a file into quarantine, block an address, or cut the minion off from everything but
 * the Salt master. Each script checks what it's about to touch, keeps a copy of what it changes or
 * moves under /var/lib/salt-shaker/quarantine, prints one line saying what it did, and starts a line
 * with "FAILED:" when it couldn't. Nothing is done unasked: the page confirms each action first, and
 * the job (with its script) is in the job history and the audit log like any other.
 *
 * Firewall changes (blocks, isolation) are not saved, so a reboot lifts them: a way back if
 * isolation goes wrong, and a reason to rebuild an isolated minion rather than reboot it.
 */

export const INTEGRITY_ACTION_MARKER = 'salt-shaker:integrity-action'
export const QUARANTINE_DIR = '/var/lib/salt-shaker/quarantine'
export const INTEGRITY_ACTION_KWARG = { python_shell: true, shell: '/bin/sh', timeout: 120 }

export interface IntegrityAction {
  id: string
  /** the button: "Kill process", "Lock account", … */
  label: string
  /** what will happen, for the confirmation: one or two sentences */
  what: string
  script: string
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

const head = (id: string, vars: Record<string, string>) => [
  `# ${INTEGRITY_ACTION_MARKER} ${id} v1`,
  'set -u',
  'fail() { echo "FAILED: $*"; exit 1; }',
  ...Object.entries(vars).map(([k, v]) => `${k}=${q(v)}`),
]

/** sets Q to a new quarantine directory for this run */
const quarantineDir = [`Q=${QUARANTINE_DIR}/$(date -u +%Y%m%dT%H%M%SZ)-$$`, `mkdir -p "$Q" && chmod 700 ${QUARANTINE_DIR} || fail "can't make $Q"`]

const script = (lines: string[]) => [...lines, ''].join('\n')

/** Kills every process running the program at `path` (also once it's deleted). */
export function killScript(path: string) {
  return script([
    ...head('kill', { P: path }),
    'n=0',
    'for d in /proc/[0-9]*; do',
    '  e=$(readlink "$d/exe" 2>/dev/null) || continue',
    '  [ "$e" = "$P" ] || [ "$e" = "$P (deleted)" ] || continue',
    '  pid=${d#/proc/}',
    '  [ "$pid" = 1 ] && continue',
    '  kill -9 "$pid" 2>/dev/null && n=$((n + 1))',
    'done',
    '[ "$n" -gt 0 ] && echo "killed $n process(es) running $P" || echo "nothing runs $P any more"',
  ])
}

/** Moves a file into quarantine, unreadable and unrunnable. */
export function quarantineScript(path: string) {
  return script([
    ...head('quarantine', { F: path }),
    '[ -e "$F" ] || [ -L "$F" ] || { echo "$F is gone already"; exit 0; }',
    ...quarantineDir,
    'mkdir -p "$Q$(dirname "$F")" || fail "can\'t make $Q$(dirname "$F")"',
    'mv "$F" "$Q$F" || fail "can\'t move $F"',
    'chmod 000 "$Q$F" 2>/dev/null',
    'echo "moved $F to $Q$F"',
  ])
}

/**
 * Locks an account: no password, expired (which also stops SSH key logins), no login shell, and its
 * processes killed unless its uid is 0 (killing those would kill root's).
 */
export function lockScript(user: string) {
  return script([
    ...head('lock', { U: user }),
    '[ "$U" = root ] && fail "won\'t lock root"',
    'grep -q "^$U:" /etc/passwd || { echo "there is no account $U any more"; exit 0; }',
    'NOLOGIN=$(command -v nologin || echo /sbin/nologin)',
    'if command -v usermod >/dev/null 2>&1; then',
    '  usermod -L -e 1 -s "$NOLOGIN" "$U" || fail "usermod couldn\'t lock $U"',
    'else',
    '  passwd -l "$U" >/dev/null || fail "passwd couldn\'t lock $U"',
    'fi',
    'UID_=$(awk -F: -v u="$U" \'$1 == u { print $3 }\' /etc/passwd)',
    'if [ "$UID_" != 0 ]; then pkill -KILL -u "$UID_" 2>/dev/null; k=", its processes killed"; else k=" (uid 0: its sessions are root\'s, so they were left running)"; fi',
    'echo "locked $U: password off, account expired, shell $NOLOGIN$k"',
  ])
}

/** Takes the key ending in `tail` out of an authorized_keys file, keeping a copy of the file. */
export function removeKeyScript(file: string, tail: string) {
  return script([
    ...head('remove-key', { F: file, K: tail }),
    '[ -f "$F" ] || { echo "$F is gone already"; exit 0; }',
    'grep -qF -- "$K" "$F" || { echo "the key is no longer in $F"; exit 0; }',
    ...quarantineDir,
    'mkdir -p "$Q$(dirname "$F")" && cp -p "$F" "$Q$F" || fail "can\'t copy $F"',
    'grep -vF -- "$K" "$F" > "$Q/keys.new"',
    // cat, not mv: keeps the file's owner and mode
    'cat "$Q/keys.new" > "$F" && rm -f "$Q/keys.new" || fail "can\'t write $F"',
    'echo "removed the key ending $K from $F (the old file is in $Q$F)"',
  ])
}

/**
 * Comments out the cron lines that run `command` in `file`, keeping a copy; a user's crontab is
 * changed with crontab(1), so cron notices.
 */
export function disableCronScript(file: string, command: string) {
  return script([
    ...head('disable-cron', { F: file, C: command }),
    'export C',
    '[ -f "$F" ] || { echo "$F is gone already"; exit 0; }',
    ...quarantineDir,
    'mkdir -p "$Q$(dirname "$F")" && cp -p "$F" "$Q$F" || fail "can\'t copy $F"',
    'off() { awk \'{ s = $0; sub(/[ \\t]+$/, "", s); c = ENVIRON["C"]; if (substr(s, 1, 1) != "#" && length(s) >= length(c) && substr(s, length(s) - length(c) + 1) == c) { print "# disabled by salt-shaker: " $0; n++ } else print } END { exit n ? 0 : 3 }\'; }',
    'case "$F" in',
    '  /var/spool/cron/*)',
    '    U=$(basename "$F")',
    '    crontab -u "$U" -l 2>/dev/null | off > "$Q/crontab.new" || fail "no line in $U\'s crontab runs that command"',
    '    crontab -u "$U" "$Q/crontab.new" || fail "crontab couldn\'t install the new crontab for $U"',
    '    ;;',
    '  *)',
    '    off < "$F" > "$Q/crontab.new" || fail "no line in $F runs that command"',
    '    cat "$Q/crontab.new" > "$F" || fail "can\'t write $F"',
    '    ;;',
    'esac',
    'echo "commented out the job in $F (the old file is in $Q$F)"',
  ])
}

/** Stops and disables a systemd service (never salt-minion: that would lose the minion). */
export function stopServiceScript(unit: string) {
  return script([
    ...head('stop-service', { S: unit }),
    'case "$S" in salt-minion.service|systemd-*|dbus*) fail "won\'t stop $S" ;; esac',
    'systemctl disable --now "$S" >/dev/null 2>&1 || systemctl stop "$S" || fail "systemctl couldn\'t stop $S"',
    'echo "stopped and disabled $S; its unit file stays: $(systemctl show -p FragmentPath --value "$S" 2>/dev/null)"',
  ])
}

/** Kills what listens on a port (not pid 1, which holds systemd's sockets, nor salt-minion). */
export function killListenerScript(proto: 'tcp' | 'udp', port: number) {
  return script([
    ...head('kill-listener', { PROTO: proto, PORT: String(port) }),
    'command -v ss >/dev/null 2>&1 || fail "needs ss (iproute2)"',
    '[ "$PROTO" = tcp ] && F=-t || F=-u',
    'pids=$(ss -Hlnp $F "( sport = :$PORT )" | grep -o "pid=[0-9]*" | cut -d= -f2 | sort -u)',
    '[ -n "$pids" ] || { echo "nothing listens on $PROTO/$PORT any more"; exit 0; }',
    'done_=""',
    'for p in $pids; do',
    '  [ "$p" = 1 ] && fail "systemd holds $PROTO/$PORT for a socket unit: stop that unit instead"',
    '  n=$(cat /proc/$p/comm 2>/dev/null)',
    '  case "$n" in salt-minion*) fail "salt-minion listens on $PROTO/$PORT" ;; esac',
    '  kill -9 "$p" && done_="$done_ $n($p)"',
    'done',
    'echo "killed what listened on $PROTO/$PORT:$done_"',
  ])
}

const IPV4 = /^(\d{1,3})(\.\d{1,3}){3}$/
const IPV6 = /^[0-9a-f:]+$/i
export const isAddress = (s: string) => (IPV4.test(s) && s.split('.').every((n) => Number(n) < 256)) || (s.includes(':') && IPV6.test(s))

/** Drops everything from an address, with nftables (or iptables); until reboot. */
export function blockScript(address: string) {
  const v6 = address.includes(':')
  return script([
    ...head('block', { A: address }),
    'if command -v nft >/dev/null 2>&1; then',
    '  nft add table inet salt_shaker_block && nft "add chain inet salt_shaker_block input { type filter hook input priority -10 ; }" || fail "nft couldn\'t add the table"',
    `  nft list chain inet salt_shaker_block input | grep -q "${v6 ? 'ip6' : 'ip'} saddr $A drop" || nft add rule inet salt_shaker_block input ${v6 ? 'ip6' : 'ip'} saddr "$A" drop || fail "nft couldn't add the rule"`,
    `elif command -v ${v6 ? 'ip6tables' : 'iptables'} >/dev/null 2>&1; then`,
    `  ${v6 ? 'ip6tables' : 'iptables'} -C INPUT -s "$A" -j DROP 2>/dev/null || ${v6 ? 'ip6tables' : 'iptables'} -I INPUT 1 -s "$A" -j DROP || fail "couldn't add the rule"`,
    'else',
    '  fail "needs nft or iptables"',
    'fi',
    'echo "dropping everything from $A (until reboot, or Lift blocks)"',
  ])
}

/** Removes every address block added by blockScript with nftables. */
export function unblockScript() {
  return script([
    ...head('unblock', {}),
    'if command -v nft >/dev/null 2>&1 && nft delete table inet salt_shaker_block 2>/dev/null; then echo "address blocks lifted"',
    'else echo "no address blocks from nftables here (iptables blocks are -s <address> -j DROP rules in INPUT)"; fi',
  ])
}

/**
 * Cuts the minion off from everything but the Salt master (the address it's connected to on 4505
 * or 4506) and itself: no SSH, no outbound connections, nothing; until reboot or Lift isolation.
 * Refuses when it can't tell the master's address, so the minion isn't lost.
 */
export function isolateScript() {
  return script([
    ...head('isolate', {}),
    'command -v ss >/dev/null 2>&1 || fail "needs ss (iproute2) to find the master\'s address"',
    'M=$(ss -Htn state established "( dport = :4505 or dport = :4506 )" | awk \'{ print $4 }\' | sed -e \'s/:[0-9]*$//\' -e \'s/^\\[//\' -e \'s/\\]$//\' -e \'s/^::ffff://\' | sort -u)',
    '[ -n "$M" ] || fail "can\'t tell the master\'s address (no connection to 4505 or 4506), so not isolating"',
    'V4=$(echo "$M" | grep -v : | paste -sd, -)',
    'V6=$(echo "$M" | grep : | paste -sd, -)',
    'if command -v nft >/dev/null 2>&1; then',
    '  nft delete table inet salt_shaker_isolate 2>/dev/null',
    '  {',
    '    echo "table inet salt_shaker_isolate {"',
    '    echo "  chain input { type filter hook input priority -20 ; policy drop ; iif lo accept ;"',
    '    [ -n "$V4" ] && echo "    ip saddr { $V4 } accept ;"',
    '    [ -n "$V6" ] && echo "    ip6 saddr { $V6 } accept ;"',
    '    echo "  }"',
    '    echo "  chain output { type filter hook output priority -20 ; policy drop ; oif lo accept ;"',
    '    [ -n "$V4" ] && echo "    ip daddr { $V4 } accept ;"',
    '    [ -n "$V6" ] && echo "    ip6 daddr { $V6 } accept ;"',
    '    echo "  }"',
    '    echo "}"',
    '  } | nft -f - || fail "nft couldn\'t add the rules"',
    'elif command -v iptables >/dev/null 2>&1; then',
    '  for t in iptables ip6tables; do',
    '    command -v $t >/dev/null 2>&1 || continue',
    '    [ $t = iptables ] && L=$V4 || L=$V6',
    '    $t -N SALT_SHAKER_ISOLATE 2>/dev/null || $t -F SALT_SHAKER_ISOLATE',
    '    $t -A SALT_SHAKER_ISOLATE -i lo -j ACCEPT && $t -A SALT_SHAKER_ISOLATE -o lo -j ACCEPT',
    '    for a in $(echo "$L" | tr , " "); do $t -A SALT_SHAKER_ISOLATE -s "$a" -j ACCEPT; $t -A SALT_SHAKER_ISOLATE -d "$a" -j ACCEPT; done',
    '    $t -A SALT_SHAKER_ISOLATE -j DROP',
    '    for c in INPUT OUTPUT; do $t -C $c -j SALT_SHAKER_ISOLATE 2>/dev/null || $t -I $c 1 -j SALT_SHAKER_ISOLATE; done',
    '  done',
    'else',
    '  fail "needs nft or iptables"',
    'fi',
    'echo "isolated: only the master ($(echo $M)) gets through, until reboot or Lift isolation"',
  ])
}

/** Undoes isolateScript. */
export function unisolateScript() {
  return script([
    ...head('unisolate', {}),
    'n=0',
    'command -v nft >/dev/null 2>&1 && nft delete table inet salt_shaker_isolate 2>/dev/null && n=1',
    'for t in iptables ip6tables; do',
    '  command -v $t >/dev/null 2>&1 || continue',
    '  for c in INPUT OUTPUT; do while $t -D $c -j SALT_SHAKER_ISOLATE 2>/dev/null; do n=1; done; done',
    '  $t -F SALT_SHAKER_ISOLATE 2>/dev/null && $t -X SALT_SHAKER_ISOLATE 2>/dev/null',
    'done',
    '[ $n = 1 ] && echo "isolation lifted" || echo "this minion wasn\'t isolated"',
  ])
}

export const MINION_ACTIONS = {
  isolate: {
    id: 'isolate',
    label: 'Isolate',
    what: 'Drops every connection except to and from the Salt master, SSH included, so whoever is on the minion can’t reach anything else and Salt still can. It lasts until Lift isolation or a reboot.',
    script: isolateScript(),
  },
  unisolate: { id: 'unisolate', label: 'Lift isolation', what: 'Removes the isolation rules, so the minion is on the network again.', script: unisolateScript() },
  unblock: { id: 'unblock', label: 'Lift blocks', what: 'Removes every address block added from here (with nftables).', script: unblockScript() },
} satisfies Record<string, IntegrityAction>

/** The path in a deleted-binary item ("name /path"). */
const pathIn = (item: string) => {
  const i = item.indexOf(' /')
  return i < 0 ? null : item.slice(i + 1)
}

/** What can be done about a finding, the likeliest first; none for what has no safe fix. */
export function findingActions(f: { check: string; item: string; detail: string }): IntegrityAction[] {
  const out: IntegrityAction[] = []
  const add = (id: string, label: string, what: string, s: string) => out.push({ id, label, what, script: s })
  const kill = (path: string) => add('kill', 'Kill process', `Kills every process running ${path}.`, killScript(path))
  const quarantine = (path: string, extra = '') =>
    add('quarantine', 'Quarantine file', `Moves ${path} to ${QUARANTINE_DIR}, unreadable, so it can’t run or be read but is kept for a look later.${extra}`, quarantineScript(path))
  const lock = (user: string) =>
    add('lock', 'Lock account', `Locks ${user}: its password stops working, the account expires (which also stops SSH key logins), its shell becomes nologin and its processes are killed.`, lockScript(user))

  switch (f.check) {
    case 'uid0':
      add('lock', 'Lock account', `Locks ${f.item}: its password stops working, the account expires (which also stops SSH key logins) and its shell becomes nologin. Its sessions run as root, so they aren’t killed: isolate the minion to cut them off.`, lockScript(f.item))
      break
    case 'accounts':
      if (f.item !== 'root') lock(f.item)
      break
    case 'ld-preload':
      quarantine(f.item, ' Programs started afterwards no longer load what it lists; ones already running still have it loaded.')
      break
    case 'tmp-process':
      kill(f.item)
      quarantine(f.item)
      break
    case 'suid-tmp':
      quarantine(f.item)
      break
    case 'deleted-binary': {
      const path = pathIn(f.item)
      if (path) kill(path)
      break
    }
    case 'ssh-keys': {
      const tail = f.item.match(/…(\S+)$/)?.[1]
      if (tail && f.detail) add('remove-key', 'Remove key', `Takes the key ending ${tail} out of ${f.detail}, keeping the old file in ${QUARANTINE_DIR}.`, removeKeyScript(f.detail, tail))
      break
    }
    case 'sudoers':
      if (f.detail.startsWith('/etc/sudoers.d/')) quarantine(f.detail, ' Every rule in that file goes with it.')
      break
    case 'cron': {
      const i = f.item.indexOf(': ')
      if (i > 0) {
        const file = f.item.slice(0, i)
        add('disable-cron', 'Disable job', `Comments out the line in ${file} that runs this command, keeping the old file in ${QUARANTINE_DIR}.`, disableCronScript(file, f.item.slice(i + 2)))
      }
      break
    }
    case 'services':
      if (f.item !== 'salt-minion.service') add('stop-service', 'Stop service', `Stops ${f.item} and disables it, so it doesn’t start again at boot. Its unit file stays.`, stopServiceScript(f.item))
      break
    case 'ports': {
      const m = f.item.match(/^(tcp|udp)\/(\d+)\b/)
      if (m) add('kill-listener', 'Kill listener', `Kills the process listening on ${m[1]}/${m[2]}. If it’s a service, it may be started again: stop the service too.`, killListenerScript(m[1] as 'tcp' | 'udp', Number(m[2])))
      break
    }
    case 'logins': {
      const m = f.item.match(/^(\S+) from (\S+)$/)
      if (m && isAddress(m[2])) add('block', 'Block address', `Drops everything from ${m[2]} on this minion, until a reboot or Lift blocks.`, blockScript(m[2]))
      if (m && m[1] !== 'root') lock(m[1])
      break
    }
  }
  return out
}

/** The line to show for an action's return: its last line, and whether it failed. */
export function actionResult(ret: unknown): { text: string; failed: boolean } {
  if (typeof ret !== 'string') return { text: ret === undefined ? '' : JSON.stringify(ret), failed: true }
  const lines = ret.split('\n').map((l) => l.trim()).filter(Boolean)
  const failure = lines.find((l) => l.startsWith('FAILED:'))
  if (failure) return { text: failure.slice('FAILED:'.length).trim(), failed: true }
  return { text: lines[lines.length - 1] ?? 'done', failed: /^ERROR\b/.test(ret) }
}
