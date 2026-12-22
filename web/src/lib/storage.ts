/**
 * `localStorage`, for the things this app remembers per device, with every way
 * it can refuse folded into "there is nothing there".
 *
 * Safari's private mode and a browser with site data blocked throw -- some on
 * the property access itself, some on `getItem`, some only on the write -- and
 * vitest's node environment has no storage at all. All of them are supported
 * ways to run this app, and the cost is always the same: the device forgets.
 */

/** Just enough of `Storage` to be swapped for a fake in a test. */
export interface StorageLike {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
}

/** This browser's store, or null where there is none to have. */
export function deviceStorage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}

/** The stored value, or null for one that is absent or cannot be read. */
export function readItem(store: StorageLike | null, key: string): string | null {
  try {
    return store?.getItem(key) ?? null
  } catch {
    return null
  }
}

/** Remember a value, or fail to and carry on. */
export function writeItem(store: StorageLike | null, key: string, value: string): void {
  try {
    store?.setItem(key, value)
  } catch {
    // Quota, or a browser that blocked site data.
  }
}
