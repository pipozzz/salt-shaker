import { describe, expect, it } from 'vitest'
import { parseArgs } from './args'
import { KNOWN_ERRORS, knownError, knownErrors, repairUrl } from './known-errors'

// what pkg.upgrade returns on Debian and Ubuntu when an earlier dpkg run was cut short
const INTERRUPTED = `ERROR: Problem encountered upgrading packages. Additional info follows:

changes:
    ----------
result:
    ----------
    pid:
        43441
    retcode:
        100
    stderr:
        E: dpkg was interrupted, you must manually run 'dpkg --configure -a' to correct the problem.
    stdout:`

describe('knownError', () => {
  it('finds an interrupted dpkg in a string, in an object and in a state comment', () => {
    expect(knownError(INTERRUPTED)?.id).toBe('dpkg-interrupted')
    expect(knownError({ pid: 1, retcode: 100, stderr: "E: dpkg was interrupted, you must manually run 'sudo dpkg --configure -a' to correct the problem.", stdout: '' })?.id).toBe('dpkg-interrupted')
    const state = { 'pkg_|-nginx_|-nginx_|-installed': { result: false, comment: "Problem encountered installing package(s). Additional info follows:\n\nerrors:\n    - E: dpkg was interrupted, you must manually run 'dpkg --configure -a' to correct the problem." } }
    expect(knownError(state)?.id).toBe('dpkg-interrupted')
    // as the server stores it
    expect(knownError(JSON.stringify(state))?.id).toBe('dpkg-interrupted')
  })

  it('finds a dpkg lock held by another apt', () => {
    expect(knownError('E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 1234 (unattended-upgr)')?.id).toBe('dpkg-locked')
    expect(knownError(['E: Unable to acquire the dpkg frontend lock (/var/lib/dpkg/lock-frontend), is another process using it?'])?.id).toBe('dpkg-locked')
    expect(KNOWN_ERRORS['dpkg-locked'].repair).toBeUndefined()
  })

  it('leaves other returns alone', () => {
    expect(knownError('E: Unable to locate package nope')).toBeNull()
    expect(knownError({ openssl: { old: '1', new: '2' } })).toBeNull()
    expect(knownError(true)).toBeNull()
    expect(knownError(null)).toBeNull()
  })
})

describe('knownErrors', () => {
  it('groups minions by the known error they returned', () => {
    expect(knownErrors({ 'web-02': INTERRUPTED, 'db-01': INTERRUPTED, 'web-01': { a: 1 }, 'mon-01': 'Could not get lock /var/lib/dpkg/lock' })).toEqual([
      { error: KNOWN_ERRORS['dpkg-interrupted'], minions: ['db-01', 'web-02'] },
      { error: KNOWN_ERRORS['dpkg-locked'], minions: ['mon-01'] },
    ])
    expect(knownErrors({ a: 'fine' })).toEqual([])
  })
})

describe('repairUrl', () => {
  it('opens Run with the repair on just those minions, with arguments Run reads back as one command and an env', () => {
    const repair = KNOWN_ERRORS['dpkg-interrupted'].repair!
    const p = new URL(repairUrl(repair, ['db-01', 'web-02']), 'http://x').searchParams
    expect(Object.fromEntries(p)).toEqual({ tgt: 'db-01,web-02', tgt_type: 'list', fun: 'cmd.run', args: repair.args, reason: repair.reason })
    expect(parseArgs(p.get('args')!)).toEqual({ arg: ['dpkg --force-confold --configure -a'], kwarg: { env: { DEBIAN_FRONTEND: 'noninteractive' } } })
  })
})
