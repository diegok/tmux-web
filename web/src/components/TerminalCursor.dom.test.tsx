// @vitest-environment jsdom
//
// wterm writes `focused` and `cursor-blink` onto the same class attribute React
// renders, and React rewrites that attribute whole whenever its own string
// changes. Only a real mount of both can show one wiping the other.

import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { applyTerminalSettings, resetTerminalSettings } from '@/lib/terminalSettings'

import { Terminal } from './Terminal'

const sockets: StubWebSocket[] = []

class StubWebSocket {
  binaryType = 'blob'
  readyState = 0
  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  constructor() {
    sockets.push(this)
  }
  send() {}
  close() {
    this.readyState = 3
  }
  open() {
    this.readyState = 1
    this.onopen?.()
  }
  drop() {
    this.readyState = 3
    this.onclose?.({ code: 1006, reason: '', wasClean: false } as CloseEvent)
  }
}

beforeEach(() => {
  sockets.length = 0
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('WebSocket', StubWebSocket)
  vi.stubGlobal('matchMedia', () => ({ matches: false }))
  vi.stubGlobal('fetch', () => new Promise(() => {}))
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  )
  resetTerminalSettings(null)
})

afterEach(() => {
  vi.unstubAllGlobals()
  resetTerminalSettings()
})

it('keeps the focused, blinking cursor through connect, reconnect and a theme change', async () => {
  const box = document.createElement('div')
  document.body.append(box)
  const root = createRoot(box)
  await act(async () => root.render(<Terminal session="work" />))
  const wterm = box.querySelector('.wterm') as HTMLElement
  const dimmed = () => wterm.closest('.opacity-60') !== null
  const cursor = () => ['focused', 'cursor-blink'].filter((c) => wterm.classList.contains(c))
  const both = ['focused', 'cursor-blink']

  // wterm loads its wasm and then focuses itself.
  await vi.waitFor(() => expect(cursor()).toEqual(both))
  expect(dimmed()).toBe(true)

  await act(async () => sockets[0].open())
  expect(dimmed()).toBe(false)
  expect(cursor()).toEqual(both)

  await act(async () => sockets[0].drop())
  expect(dimmed()).toBe(true)
  expect(cursor()).toEqual(both)

  await act(async () => applyTerminalSettings({ theme: 'monokai' }))
  expect(wterm.classList.contains('theme-monokai')).toBe(true)
  expect(cursor()).toEqual(both)

  await act(async () => applyTerminalSettings({ theme: 'light' }))
  expect(wterm.classList.contains('theme-monokai')).toBe(false)
  expect(wterm.classList.contains('theme-light')).toBe(true)
  expect(cursor()).toEqual(both)

  await act(async () => root.unmount())
  box.remove()
})
