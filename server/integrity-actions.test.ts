import { execFileSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { findingActions, MINION_ACTIONS } from '../src/lib/integrity-actions'

const f = (check: string, item: string, detail = '') => ({ check, item, detail })

// in the server's tests, which run with Node's types: sh checks the scripts the page runs on minions
describe('integrity action scripts', () => {
  it('writes scripts sh can read', () => {
    const scripts = [
      ...Object.values(MINION_ACTIONS).map((a) => a.script),
      ...[
        f('tmp-process', '/tmp/a'),
        f('ssh-keys', 'u ssh-rsa …abc', '/root/.ssh/authorized_keys'),
        f('accounts', 'u'),
        f('cron', '/etc/crontab: x'),
        f('services', 'a.service'),
        f('ports', 'udp/53 x'),
        f('logins', 'u from 2001:db8::1'),
      ].flatMap((x) => findingActions(x).map((a) => a.script)),
    ]
    for (const s of scripts) expect(() => execFileSync('sh', ['-n'], { input: s })).not.toThrow()
  })

})
