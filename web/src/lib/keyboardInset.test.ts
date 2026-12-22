import { describe, expect, it } from 'vitest'

import { followCursor, keyboardInset } from './keyboardInset'

describe('keyboardInset', () => {
  it('is what the keyboard covers', () => {
    expect(keyboardInset(800, 480, 1)).toBe(320)
  })
  it('is nothing for a toolbar, for no keyboard, or for a taller viewport', () => {
    expect(keyboardInset(800, 744, 1)).toBe(0)
    expect(keyboardInset(800, 800, 1)).toBe(0)
    expect(keyboardInset(744, 800, 1)).toBe(0)
  })
  it('is nothing while pinch-zoomed', () => {
    expect(keyboardInset(800, 400, 2)).toBe(0)
  })
})

describe('followCursor', () => {
  const row = (n: number) => ({ top: n * 20, bottom: n * 20 + 20 })
  it('stays put while the cursor is in view', () => {
    expect(followCursor(300, row(20), 400, 300)).toBe(300)
    expect(followCursor(100, row(10), 400, 300)).toBe(100)
  })
  it('goes up for a prompt near the top, down for one that leaves the bottom', () => {
    expect(followCursor(300, row(2), 400, 300)).toBe(20)
    expect(followCursor(0, row(25), 400, 300)).toBe(140)
  })
  it('never shows anything past either end', () => {
    expect(followCursor(300, row(0), 400, 300)).toBe(0)
    expect(followCursor(0, row(34), 400, 300)).toBe(300)
  })
})
