/**
 * What to do with a phone's soft keyboard when it covers the page rather than
 * shrinking it: the bottom of the terminal, where people type, ends up under it.
 *
 * The app shrinks to what is left and the terminal does NOT. A smaller terminal
 * is a smaller tmux window for every other client attached to it, each time
 * somebody taps a phone. So the grid keeps its size inside a shorter frame that
 * clips it, and slides so that the cursor's row is in view. Its box never
 * changes height, so wterm has no resize to report.
 *
 * Imperative, because it follows the keyboard's animation and the cursor, and a
 * render of the whole app for each would be paid for in dropped frames.
 */

/** Less than this is a browser toolbar coming or going, not a keyboard. */
const MIN_KEYBOARD_PX = 100

/** How often the cursor is looked for while output is arriving. */
const FOLLOW_MS = 100

/**
 * How long a cursor may be missing before it counts as hidden. A repaint hides
 * it for a moment; an agent that draws its own hides it for good.
 */
const HIDDEN_CURSOR_MS = 500

/** The height the keyboard covers, or 0 for anything that is not one. */
export function keyboardInset(layoutHeight: number, visibleHeight: number, scale: number): number {
  // Pinch-zoomed in, the visible part is small for another reason.
  if (scale > 1.01) return 0
  const covered = Math.round(layoutHeight - visibleHeight)
  return covered >= MIN_KEYBOARD_PX ? covered : 0
}

/**
 * How far up the terminal slides, from 0 (its top row shows) to `inset` (its
 * bottom row does). It moves only when the cursor's row is out of view, so
 * that a cursor travelling about the screen does not drag the text with it.
 */
export function followCursor(
  shift: number,
  cursor: { top: number; bottom: number },
  frameHeight: number,
  inset: number,
): number {
  const row = cursor.bottom - cursor.top
  let next = shift
  if (cursor.top < shift) next = cursor.top - row
  else if (cursor.bottom > shift + frameHeight) next = cursor.bottom + row - frameHeight
  return Math.min(inset, Math.max(0, next))
}

/**
 * Keep `shell` (the app's column) inside what the keyboard leaves visible, and
 * `box` (the terminal) at its full size within `frame`. Returns the cleanup.
 */
export function installKeyboardInset(
  shell: HTMLElement,
  frame: HTMLElement,
  box: HTMLElement,
): () => void {
  const viewport = window.visualViewport
  if (!viewport) return () => {}

  let inset = 0
  let shift = 0
  let timer: ReturnType<typeof setTimeout> | null = null
  let missingSince = 0

  const follow = (): void => {
    timer = null
    if (inset === 0) return
    const cursor = box.querySelector('.term-cursor')
    if (cursor) {
      missingSince = 0
      const origin = box.getBoundingClientRect().top
      const { top, bottom } = cursor.getBoundingClientRect()
      const at = { top: top - origin, bottom: bottom - origin }
      shift = followCursor(shift, at, frame.clientHeight, inset)
    } else {
      const now = performance.now()
      if (missingSince === 0) missingSince = now
      // No cursor to go by, and what an agent asks is at the bottom.
      if (now - missingSince >= HIDDEN_CURSOR_MS) shift = inset
      else timer = setTimeout(follow, HIDDEN_CURSOR_MS)
    }
    box.style.top = `${-shift}px`
  }

  const observer = new MutationObserver(() => {
    timer ??= setTimeout(follow, FOLLOW_MS)
  })

  const update = (): void => {
    const layout = document.documentElement.clientHeight
    const next = keyboardInset(layout, viewport.height, viewport.scale)
    if (next === 0) {
      if (inset !== 0) reset()
      return
    }
    if (inset === 0) {
      observer.observe(box, { childList: true, subtree: true })
      missingSince = 0
      shift = next
    } else {
      // The keyboard changed height: hold the same bottom edge.
      shift = Math.min(next, Math.max(0, shift + next - inset))
    }
    inset = next
    shell.style.height = `${layout - inset}px`
    // The browser may have panned to the focused input; go where it looks.
    shell.style.top = `${viewport.offsetTop}px`
    box.style.height = `calc(100% + ${inset}px)`
    follow()
  }

  function reset(): void {
    observer.disconnect()
    if (timer) clearTimeout(timer)
    timer = null
    inset = 0
    shift = 0
    shell.style.height = shell.style.top = ''
    box.style.height = box.style.top = ''
  }

  viewport.addEventListener('resize', update)
  // Some browsers shrink the page for the keyboard instead, and may do it after
  // the viewport's own event. Then nothing is covered: this lets go, and the
  // terminal is resized like for any other layout change.
  window.addEventListener('resize', update)
  viewport.addEventListener('scroll', update)
  update()
  return () => {
    viewport.removeEventListener('resize', update)
    window.removeEventListener('resize', update)
    viewport.removeEventListener('scroll', update)
    reset()
  }
}
