// @vitest-environment jsdom
//
// The wiring half of touchScroll, which needs an element to listen on: what a
// finger's last moments decide about the glide. The arithmetic is in
// touchScroll.test.ts.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FLICK_STALE_MS, installSwipeScroll } from './touchScroll'

let frames: ((now: number) => void)[] = []
let now = 0
let notches = 0
let host: HTMLElement
let uninstall: () => void

function runFrames(count: number) {
  for (let i = 0; i < count; i++) {
    now += 16
    for (const cb of frames.splice(0)) cb(now)
  }
}

function pointer(type: string, y: number) {
  const event = new MouseEvent(type, { clientX: 5, clientY: y, bubbles: true, cancelable: true })
  Object.defineProperties(event, {
    pointerType: { value: 'touch' },
    pointerId: { value: 1 },
    timeStamp: { value: now },
  })
  host.dispatchEvent(event)
}

/** Drag down fast enough to throw, wait, end it, and count what came after. */
function notchesAfter(end: 'pointerup' | 'pointercancel', stillMs: number): number {
  let y = 100
  pointer('pointerdown', y)
  for (let i = 0; i < 10; i++) {
    y += 16
    runFrames(1)
    pointer('pointermove', y)
  }
  // The finger's own notches are all paid before it leaves.
  for (const cb of frames.splice(0)) cb(now)
  const before = notches
  expect(before).toBeGreaterThan(0)
  now += stillMs
  pointer(end, y)
  runFrames(200)
  return notches - before
}

beforeEach(() => {
  frames = []
  now = 1000
  notches = 0
  vi.stubGlobal('requestAnimationFrame', (cb: (now: number) => void) => frames.push(cb))
  vi.stubGlobal('cancelAnimationFrame', () => void (frames = []))
  host = document.createElement('div')
  // jsdom has no pointer capture.
  Object.assign(host, {
    setPointerCapture: () => {},
    releasePointerCapture: () => {},
    hasPointerCapture: () => true,
  })
  host.addEventListener('wheel', () => void notches++)
  uninstall = installSwipeScroll(host, () => 1)
})

afterEach(() => {
  uninstall()
  vi.unstubAllGlobals()
})

describe('how a finger leaves the glass', () => {
  it('throws the pane when it was still moving', () => {
    expect(notchesAfter('pointerup', 0)).toBeGreaterThan(3)
    expect(notchesAfter('pointerup', FLICK_STALE_MS)).toBeGreaterThan(3)
  })

  it('leaves the pane where it is when the finger had stopped first', () => {
    expect(notchesAfter('pointerup', FLICK_STALE_MS + 1)).toBe(0)
  })

  it('does not throw a gesture the browser took away', () => {
    expect(notchesAfter('pointercancel', 0)).toBe(0)
  })
})
