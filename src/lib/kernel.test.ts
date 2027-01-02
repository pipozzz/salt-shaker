import { describe, expect, it } from 'vitest'
import { actionable, findingFix, kernelOfAll, uncheckedKernel, vulnFix, type KernelUse } from './kernel'

const USES: (KernelUse | null)[] = ['running', 'not-running', 'not-a-kernel', 'unmatched', null]

describe('actionable', () => {
  it('is a finding with a fix, except in a kernel that is not running', () => {
    expect(USES.filter((kernel) => actionable({ fixed: '2', kernel }))).toEqual(['running', 'not-a-kernel', 'unmatched', null])
    expect(USES.filter((kernel) => actionable({ fixed: null, kernel }))).toEqual([])
    // from a server that doesn't tell kernels apart yet
    expect(actionable({ fixed: '2' })).toBe(true)
  })
})

describe('the fix groups', () => {
  it('puts every finding in one', () => {
    expect(USES.map((kernel) => findingFix({ fixed: '2', kernel }))).toEqual(['1', 'inactive', '1', '1', '1'])
    expect(USES.map((kernel) => findingFix({ fixed: null, kernel }))).toEqual(['0', 'inactive', '0', '0', '0'])
  })

  it('puts a vulnerability where something can be fixed first', () => {
    expect(vulnFix({ fixable: 1, kernel: 'running' })).toBe('1')
    expect(vulnFix({ fixable: 0, kernel: 'not-running' })).toBe('inactive')
    expect(USES.filter((u) => u !== 'not-running').map((kernel) => vulnFix({ fixable: 0, kernel }))).toEqual(['0', '0', '0', '0'])
    expect(vulnFix({ fixable: 0 })).toBe('0')
  })
})

describe('uncheckedKernel', () => {
  it('says why the vulnerabilities of the running kernel are not listed', () => {
    // a container, or a kernel on hold
    expect(uncheckedKernel({ kernelInstalled: false, kernelChecked: false })).toMatch(/^no installed package provides the running kernel/)
    expect(uncheckedKernel({ kernelInstalled: true, kernelChecked: false })).toMatch(/^OSV\.dev can't tell which/)
  })

  it('says nothing when it is checked, or when the scan does not tell', () => {
    expect(uncheckedKernel({ kernelInstalled: true, kernelChecked: true })).toBeNull()
    expect(uncheckedKernel({ kernelInstalled: null, kernelChecked: null })).toBeNull()
  })
})

describe('kernelOfAll', () => {
  it('says not running only when every finding is', () => {
    expect(kernelOfAll(['not-running', 'not-running'])).toBe('not-running')
    expect(kernelOfAll(['not-running', 'running'])).toBe('running')
    expect(kernelOfAll(['not-running', 'unmatched', 'not-a-kernel'])).toBe('unmatched')
    expect(kernelOfAll(['not-running', 'not-a-kernel'])).toBe('not-a-kernel')
  })

  it('says nothing when a finding has no class', () => {
    expect(kernelOfAll(['running', null])).toBeNull()
    expect(kernelOfAll(['not-running', null])).toBeNull()
    expect(kernelOfAll([])).toBeNull()
  })
})
