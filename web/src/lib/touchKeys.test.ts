import { beforeEach, describe, expect, it } from 'vitest'

import { armCtrl, ctrlByte, withCtrl } from './touchKeys'

describe('ctrlByte', () => {
  it('maps letters of either case and the signs after them', () => {
    expect(['c', 'C', 'a', 'z', '[', '_', ' '].map(ctrlByte)).toEqual([
      '\x03', '\x03', '\x01', '\x1a', '\x1b', '\x1f', '\0',
    ])
  })
  it('has nothing for the rest', () => {
    expect(['1', 'é', 'ab', '', '~'].map(ctrlByte)).toEqual([null, null, null, null, null])
  })
})

describe('withCtrl', () => {
  beforeEach(() => armCtrl(false))
  it('is spent on one key', () => {
    armCtrl(true)
    expect(withCtrl('c')).toBe('\x03')
    expect(withCtrl('c')).toBe('c')
  })
  it('waits through a report from the terminal, and leaves a key it cannot change', () => {
    armCtrl(true)
    expect(withCtrl('\x1b[I')).toBe('\x1b[I')
    expect(withCtrl('1')).toBe('1')
    expect(withCtrl('c')).toBe('c')
  })
})
