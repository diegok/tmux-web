/**
 * The keys a phone's keyboard does not have, and a Ctrl that waits for the next
 * one -- which may come from the row of keys or from the keyboard itself.
 */

import { useSyncExternalStore } from 'react'

/** A screen worked with fingers alone, where a focus raises a keyboard. */
export function touchOnly(): boolean {
  return window.matchMedia('(hover: none) and (pointer: coarse)').matches
}

/** What each key sends. tmux reads these and tells the pane in its own terms. */
export const TOUCH_KEYS = [
  { id: 'esc', label: 'Esc', name: 'Escape', bytes: '\x1b' },
  { id: 'tab', label: 'Tab', name: 'Tab', bytes: '\t' },
  { id: 'backtab', label: '⇧Tab', name: 'Shift Tab', bytes: '\x1b[Z' },
] as const

export const MOVE_KEYS = [
  { id: 'left', name: 'Left', bytes: '\x1b[D' },
  { id: 'down', name: 'Down', bytes: '\x1b[B' },
  { id: 'up', name: 'Up', bytes: '\x1b[A' },
  { id: 'right', name: 'Right', bytes: '\x1b[C' },
  // Not an arrow, but what follows them in a menu when the keyboard is away.
  { id: 'enter', name: 'Enter', bytes: '\r' },
] as const

/**
 * The letters offered while Ctrl waits. Any other can be typed, but a keyboard
 * that composes words may hold a letter back until the word is over.
 */
export const CTRL_LETTERS = ['C', 'D', 'Z', 'R', 'L', 'O', 'B'] as const

/** The control character for a key, or null for one that has none. */
export function ctrlByte(key: string): string | null {
  if (key.length !== 1) return null
  if (key === ' ') return '\0'
  const code = key.toUpperCase().charCodeAt(0)
  // `@` to `_`, which is the letters and the five signs after them.
  return code >= 0x40 && code <= 0x5f ? String.fromCharCode(code & 0x1f) : null
}

let armed = false
const watchers = new Set<() => void>()

export function armCtrl(on: boolean): void {
  if (armed === on) return
  armed = on
  for (const watcher of watchers) watcher()
}

/**
 * What to send for something typed, spending a waiting Ctrl. More than one
 * character is a paste or a report from the terminal, and passes untouched.
 */
export function withCtrl(data: string): string {
  if (!armed || data.length !== 1) return data
  armCtrl(false)
  return ctrlByte(data) ?? data
}

function subscribe(watcher: () => void): () => void {
  watchers.add(watcher)
  return () => watchers.delete(watcher)
}

export function useCtrlArmed(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => armed,
    () => false,
  )
}
