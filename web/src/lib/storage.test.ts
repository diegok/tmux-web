import { afterEach, describe, expect, it, vi } from 'vitest'

import { deviceStorage, readItem, writeItem } from './storage'
import type { StorageLike } from './storage'

const hostile: StorageLike = {
  getItem() {
    throw new Error('blocked')
  },
  setItem() {
    throw new Error('quota')
  },
}

describe('deviceStorage', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('is the localStorage of the moment', () => {
    vi.stubGlobal('localStorage', hostile)
    expect(deviceStorage()).toBe(hostile)
  })

  it('is null where there is none, and where reaching for it throws', () => {
    vi.stubGlobal('localStorage', undefined)
    expect(deviceStorage()).toBeNull()

    const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError')
      },
    })
    try {
      expect(deviceStorage()).toBeNull()
    } finally {
      if (real) Object.defineProperty(globalThis, 'localStorage', real)
      else Reflect.deleteProperty(globalThis, 'localStorage')
    }
  })
})

describe('readItem and writeItem', () => {
  it('round-trip a value', () => {
    const kept = new Map<string, string>()
    const store: StorageLike = {
      getItem: (k) => kept.get(k) ?? null,
      setItem: (k, v) => void kept.set(k, v),
    }
    expect(readItem(store, 'k')).toBeNull()
    writeItem(store, 'k', '')
    expect(readItem(store, 'k')).toBe('')
  })

  it('survive a store that throws, and no store at all', () => {
    expect(readItem(hostile, 'k')).toBeNull()
    expect(() => writeItem(hostile, 'k', 'v')).not.toThrow()
    expect(readItem(null, 'k')).toBeNull()
    expect(() => writeItem(null, 'k', 'v')).not.toThrow()
  })
})
