import { describe, expect, it } from 'vitest'
import { atLeast, falcoInstallScript, falcoPriority, INTEGRITY_CHECKS, integritySql, isIntegritySql, readIntegrity } from './integrity'

describe('integrity checks', () => {
  it('asks every check in one query, recognisably', () => {
    const sql = integritySql()
    expect(sql.split('UNION ALL')).toHaveLength(INTEGRITY_CHECKS.length)
    for (const c of INTEGRITY_CHECKS) expect(sql).toContain(`SELECT '${c.id}' AS check_id, item, detail FROM (`)
    expect(isIntegritySql(sql)).toBe(true)
    expect(isIntegritySql('SELECT * FROM users')).toBe(false)
    // ids are unique, and every check names its item and detail
    expect(new Set(INTEGRITY_CHECKS.map((c) => c.id)).size).toBe(INTEGRITY_CHECKS.length)
    for (const c of INTEGRITY_CHECKS) expect(c.sql).toMatch(/ AS item, .* AS detail /)
  })

  it('reads what a minion has, once per check and item', () => {
    const rows = [
      { check_id: 'ports', item: 'tcp/22 sshd', detail: '0.0.0.0 /usr/sbin/sshd' },
      // the same port on IPv6: one item
      { check_id: 'ports', item: 'tcp/22 sshd', detail: ':: /usr/sbin/sshd' },
      { check_id: 'uid0', item: 'toor', detail: 'uid 0, /bin/sh' },
      { check_id: 'nonsense', item: 'x', detail: '' },
      { check_id: 'cron', item: '', detail: 'empty item' },
    ]
    expect(readIntegrity(`W1213 warning first\n${JSON.stringify(rows)}`)).toEqual({
      items: [
        { check: 'ports', item: 'tcp/22 sshd', detail: '0.0.0.0 /usr/sbin/sshd' },
        { check: 'uid0', item: 'toor', detail: 'uid 0, /bin/sh' },
      ],
    })
    expect(readIntegrity('/bin/sh: 1: osqueryi: not found')).toEqual({ error: 'osquery is not installed', missing: true })
    expect(readIntegrity(false)).toMatchObject({ error: 'The minion did not run the query' })
  })
})

describe('Falco', () => {
  it('reads priorities as Falco sends them, and ranks them', () => {
    expect(['Critical', 'WARNING', 'Info', 'informational', 'loud', null].map(falcoPriority)).toEqual(['critical', 'warning', 'informational', 'informational', null, null])
    expect(atLeast('critical', 'warning')).toBe(true)
    expect(atLeast('notice', 'warning')).toBe(false)
    expect(atLeast('warning', 'warning')).toBe(true)
  })

  it('installs with the modern eBPF probe and points Falco at the URL, quoted', () => {
    const script = falcoInstallScript("https://shaker.example.com/api/ingest/falco/fal_a'b")
    expect(script).toContain(`URL='https://shaker.example.com/api/ingest/falco/fal_a'\\''b'`)
    expect(script).toContain('FALCO_DRIVER_CHOICE=modern_ebpf')
    expect(script).toContain('url: "$URL"')
    expect(script).toContain('/etc/falco/config.d/salt-shaker.yaml')
    expect(script).toContain('systemctl restart falco-modern-bpf.service')
  })
})
