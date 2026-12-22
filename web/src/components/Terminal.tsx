/**
 * The terminal pane: one `@wterm/react` terminal bound to one tmux attach, with
 * the reconnect policy that the transport deliberately does not have.
 *
 * `Transport` (see `@/lib/transport`) owns exactly one WebSocket for its whole
 * life and never reopens, because a reopen here is not a reopen at all -- the
 * server answers a new socket with a *new* throwaway tmux session, grouped onto
 * the same base session but landing on the group's first window, wherever this
 * tab was. Everything that makes a reconnect safe therefore lives in this file:
 *
 *   - Nothing typed at a dead socket is kept. `write` returns false and says so
 *     in the UI instead of queueing, because the only place a queue could be
 *     flushed to is a different pane, seconds later, in front of a different
 *     agent. This is the one invariant worth breaking the component over.
 *   - The pane the tab was looking at is remembered in `sessionStorage` (as a
 *     tmux pane id -- `%3` -- since `select` refuses anything else) and
 *     re-selected on the new socket *before* input is enabled, so the first
 *     keystroke after a blip cannot land in window 0. If that pane died in the
 *     meantime the server logs the failure and carries on, which leaves the tab
 *     where it attached -- the group's *first* window, measured on tmux 3.7b,
 *     not the base session's current one: the fallback the design asks for, for
 *     free.
 *   - Every socket then *asks* where it landed, and the answer is what makes
 *     that fallback visible. Nothing else can tell the tab: its own throwaway
 *     tmux session has a current window independent of the user's terminal --
 *     which is why the session exists at all -- and no snapshot row names it.
 *     Without the question, a tab that had never clicked anything reported no
 *     pane at all, so the sidebar highlighted nothing and the breadcrumb said
 *     only the session's name over a terminal full of somebody's work.
 *   - Resize is debounced. tmux sizes a window to its most recently active
 *     client, so an undebounced drag would repeatedly yank the dimensions of
 *     the terminal the user is sitting in front of locally.
 *   - Reconnecting stops when the base session is *gone* rather than merely
 *     unreachable. v2 lets the owner kill the session their own tab is attached
 *     to -- killing a base session's last window destroys the whole group, the
 *     app's `@tmux_web_owned` member included -- and against a session that no
 *     longer exists the backoff would retry until the tab was closed. The
 *     distinction cannot be read off the socket (see `probeSession`), so it is
 *     asked of `/api/snapshot`, and only a fresh snapshot that has lost the
 *     session stops the loop.
 *
 * The socket-driving half is `TerminalSession`, a plain class with no React in
 * it. That is deliberate: it is the part with ordering, timers and a state
 * machine, and it can be tested in vitest's node environment against the real
 * `Transport` and a stubbed `WebSocket` -- no jsdom, no renderer, and no test
 * that only proves React rendered.
 *
 * ## For the sidebar and the palette (tasks 21 and 22)
 *
 * The current pane is owned *here*, not by the parent: this component is the
 * only thing that knows when a socket was replaced and the selection has to be
 * replayed. Drive it through the ref handle and read it back from the status:
 *
 * ```tsx
 * const term = useRef<TerminalHandle>(null)
 * const [status, setStatus] = useState<TerminalStatus | null>(null)
 * <AppSidebar activePane={status?.pane} onSelect={(p) => term.current?.select(p)} />
 * <Terminal session={base} onStatusChange={setStatus} ref={term} />
 * ```
 */

import { Terminal as WTermView, useTerminal } from '@wterm/react'
import { useTheme } from 'next-themes'
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import type { CSSProperties, Ref } from 'react'
import { toast } from 'sonner'

import { writeTerminalClipboard } from '@/lib/clipboard'
import { installLinkOpener } from '@/lib/links'
import { TERM_FONT_STACK, monoFontReady } from '@/lib/monoFont'
import type { FontLoader } from '@/lib/monoFont'
import { Osc52Scanner } from '@/lib/osc52'
import {
  reportTerminalGrid,
  rowHeightFor,
  useTerminalSettings,
  wtermThemeFor,
} from '@/lib/terminalSettings'
import { getLinesPerNotch } from '@/lib/scrollGain'
import { touchOnly, withCtrl } from '@/lib/touchKeys'
import { installSwipeScroll } from '@/lib/touchScroll'
import { Transport } from '@/lib/transport'
import type { TransportClose } from '@/lib/transport'
import { fetchSnapshot } from '@/lib/useSnapshot'
import type { FetchLike, SnapshotRow } from '@/lib/useSnapshot'

// The terminal's own stylesheet: without it wterm renders as unstyled rows.
// The package exposes it only through the extensionless "./css" export
// condition, which `allowArbitraryExtensions` cannot type (TS2882) and which
// the deep path into src/ cannot bypass -- the exports map blocks it. A
// declaration file would be the tidier fix, but it belongs to whoever owns the
// app's global types rather than to this component.
// @ts-expect-error -- untyped css export, resolved by vite
import '@wterm/react/css'

/**
 * How long a burst of resizes has to settle before one is sent.
 *
 * The number is from the design document, and the reason it is not zero is not
 * bandwidth: tmux resizes a window to fit its most recently active client, so
 * every intermediate size this tab reports is briefly imposed on the user's own
 * local attach to the same window. 150ms is below the threshold where a
 * finished drag feels laggy and far above a browser's resize event rate.
 */
export const RESIZE_DEBOUNCE_MS = 150

/**
 * The widest grid the terminal can draw, and the ceiling on what tmux is told.
 *
 * `@wterm/core` holds the screen in a WASM grid whose row stride is a compile-
 * time maximum -- MEASURED at 256 columns, by sweeping the viewport against a
 * real tmux and counting the cells that actually arrived on screen:
 *
 *     tmux cols:  140  227  245  247  250  252  265  285
 *     rendered:   140  227  245  247  250  252  256  256
 *
 * `@wterm/dom` does not clamp what it REPORTS: `onResize` carries the column
 * count its `ResizeObserver` derived from the box, so above the cap this app is
 * handed a number the renderer cannot draw. Sending that number on is the bug
 * it produced, and all three of its symptoms are the same fact seen from
 * different angles -- tmux draws a screen wider than the grid, so everything
 * past column 256 is written where nobody can see it: a status line looks cut
 * at the right, a TUI redrawing across the edge flickers, and the app's own
 * wrap column sits off-screen, which reads as a line that takes a few
 * keystrokes too many to wrap.
 *
 * Clamping costs the columns beyond the cap -- they stay background -- and that
 * is the honest trade: a column the user cannot see is worse than a column that
 * is not there. The cap is not reachable through either package's public API
 * (`WasmBridge.maxCols` is `private`), so it is written down here with the
 * measurement, and `e2e/sizing.spec.ts` holds the INVARIANT rather than the
 * number: whatever tmux is told, the grid draws all of it. A wterm that raises
 * its own cap leaves that test green and this constant merely conservative.
 */
export const GRID_MAX_COLS = 256

/**
 * How long an arming of `noteLayoutChange` stays good for.
 *
 * The layout change it announces lands in the same frame or the next one, so
 * this is generous by two orders of magnitude -- and short next to anything a
 * person does, which is the half that matters: an arming left standing is a
 * window in which a soft keyboard's resize would be taken for the user's own.
 */
export const LAYOUT_CHANGE_GRACE_MS = 1_000

/**
 * How long input a dead socket lost waits for the new one to say which pane it
 * is on. Past the daemon's 5s limit on each of the two tmux commands behind
 * that answer; a `where` that failed sends nothing, so only a clock ends it.
 */
export const ORPHAN_WAIT_MS = 12_000

/** First reconnect delay, doubling per consecutive failure. */
export const BACKOFF_BASE_MS = 500

/**
 * Ceiling on the reconnect delay. Deliberately short: the realistic fault here
 * is a laptop that slept or a wifi handover, and the user is sitting in front
 * of the tab waiting for their agent to come back. There is no herd to protect
 * -- this is a single-user daemon -- so the only cost of retrying every 15s
 * indefinitely is one refused TCP connection per 15s.
 */
export const BACKOFF_MAX_MS = 15_000

/** Proportional jitter applied to each delay, in both directions. */
export const BACKOFF_JITTER = 0.25

/**
 * How long a socket may have been silent before a wake will probe it.
 *
 * A GUESS -- nobody has measured this, and design open question 2 is still
 * open. Anchored at one end only: it must sit below what a person would call
 * frozen. It cannot be anchored at the other end, because the traffic that
 * would anchor it -- the server's 20s ping -- is answered below the JavaScript
 * API and never touches `lastRecvAt`.
 *
 * Wrong high costs a zombie socket that survives one wake and waits for the
 * next. Wrong low costs two tmux forks per glance at a phone -- three when the
 * window-id hint is stale or absent. Measurable by backgrounding a real phone
 * for an hour and recording how long a wake takes to produce a frame.
 */
export const LIVENESS_SLACK_MS = 45_000

/**
 * How long the wake probe waits for an answer before deciding the socket is
 * dead and reconnecting.
 *
 * A GUESS -- nobody has measured this either; same open question. Wrong low
 * costs one unnecessary reconnect: a fork, a PTY, a redraw, and the remembered
 * pane re-selected. Annoying, not destructive.
 */
export const PROBE_TIMEOUT_MS = 5_000

/**
 * How often a visible, ready tab looks at its own clock to see whether the link
 * has gone quiet. Looking sends nothing.
 */
export const WATCH_TICK_MS = 5_000

/**
 * Silence that makes a watched link worth a `where`: the server's own ping
 * interval. An idle pane therefore costs one tmux fork per 20s while somebody
 * is looking at it, and a busy one costs none.
 */
export const WATCH_QUIET_MS = 20_000

/**
 * The same, with input outstanding. An ack is due within a round trip, so 5s
 * with nothing at all is already odd; what follows is a question, not a verdict.
 */
export const WATCH_INPUT_MS = 5_000

/**
 * Ticks between one `where` and the next, and ticks without a single frame
 * before the link is called dead: 15s and 30s.
 *
 * Generous because a wrong verdict costs a reattach, a repaint and whatever was
 * unacknowledged, on the links that can least afford it: one that recovered was
 * measured silent for 13s. Asked twice because one `where` can fail in tmux and
 * is then never answered. Counted in ticks that ran rather than by the clock,
 * so a laptop that slept with the page showing does not wake up past the limit.
 */
const WATCH_ASK_TICKS = 3
const WATCH_LIMIT_TICKS = 6

/**
 * How long a question about the link may go unanswered before the user is told.
 *
 * Far short of a verdict, because it costs nothing to be wrong: a pill that goes
 * away by itself. Long enough that a merely slow answer never shows it.
 */
export const CHECKING_AFTER_MS = 2_000

/**
 * How long a socket may sit in CONNECTING before a wake gives up on it.
 *
 * A GUESS, like the two above. This case is not established to be permanent: a
 * stalled handshake eventually fails at the TCP or proxy layer and fires
 * onclose, which puts it back on the backoff ladder. What is established is the
 * timescale -- that failure is minutes of somebody else's timeout, and a wake
 * is about the seconds a person will look at a frozen terminal.
 */
export const CONNECT_STALL_MS = 10_000

/**
 * Reconnect delay for the nth consecutive failure (n counted from zero).
 *
 * Exponential from BACKOFF_BASE_MS, capped at BACKOFF_MAX_MS, then jittered.
 * The jitter matters less than it would in a fleet, but it keeps a tab that
 * dropped when the daemon restarted from retrying in lockstep with every other
 * tab that dropped at the same instant.
 */
export function backoffDelay(attempt: number, random: () => number = Math.random): number {
  const exponential = BACKOFF_BASE_MS * 2 ** Math.max(0, attempt)
  const jitter = 1 + (random() * 2 - 1) * BACKOFF_JITTER
  // Clamped once, after the jitter, so that there is exactly one place the cap
  // is enforced -- capping before the jitter as well reads as belt and braces
  // but is unreachable code, and unreachable code is untestable code.
  return Math.round(Math.min(BACKOFF_MAX_MS, Math.max(BACKOFF_BASE_MS, exponential * jitter)))
}

/**
 * Whether a closed socket should be reconnected.
 *
 * 1000 is the one code the daemon sends on purpose, from `wsWriteLoop` with the
 * reason "session ended": the PTY reached EOF because the user typed `exit` or
 * the base session was killed. Reconnecting from that would silently create a
 * fresh tmux session behind a user who just ended one, so it is the only code
 * that stops the loop. Everything else -- 1006 from a vanished peer, 1001 from
 * a daemon restart, 1005 from a socket that never opened -- is a fault, and a
 * fault is exactly what tmux's persistence exists to survive.
 *
 * This answers only "was this close deliberate?". Whether the session behind
 * the socket still exists is a different question that no close code carries --
 * see `probeSession` -- and the answer to it can stop the loop this one starts.
 */
export function shouldReconnect(close: TransportClose): boolean {
  return close.code !== 1000
}

/**
 * How long a presence probe may take before it is abandoned as unknown.
 *
 * Shorter than the snapshot poll's own timeout on purpose. A probe races the
 * backoff it is trying to interrupt, and one still outstanding after several
 * retries has already lost that race -- it would only pile a second and third
 * request onto a daemon that is evidently not answering. Five seconds is far
 * past a local daemon serving a cached snapshot out of memory.
 */
export const SESSION_PROBE_TIMEOUT_MS = 5000

/**
 * What a probe found out about the base session.
 *
 * "unknown" is not a failure to be retried here: it is the answer whenever the
 * daemon could not be reached or could not reach tmux, and in that case the
 * reconnect loop is already doing the right thing. Only "gone" changes
 * anything, which is what keeps a network fault from being mistaken for a kill.
 */
export type SessionPresence = 'present' | 'gone' | 'unknown'

/**
 * Whether the snapshot still contains the session the socket targets.
 *
 * Matched on `sessionId` or `sessionName`, and never on `groupKey`, because
 * those two are exactly the question the daemon asks: `ServeHTTP` in
 * `internal/front/ws.go` resolves a `$N` as an id and anything else as an exact
 * name. The app sends the id (`attachTarget`), a person typing `?session=` by
 * hand sends a name, and both must read as present here or a live terminal is
 * condemned by its own probe.
 *
 * `groupKey` is `session_group`, which tmux freezes at the group's pre-rename
 * name and keeps long after the namesake session has died -- so a group can
 * still be full of panes (the app's own throwaway members, or a renamed
 * survivor) while `?session=<key>` 404s. Matching on the group key would call
 * that session present and leave the tab retrying forever, which is the whole
 * bug this is here to fix.
 */
export function snapshotHasSession(panes: readonly SnapshotRow[], session: string): boolean {
  return panes.some((pane) => pane.sessionId === session || pane.sessionName === session)
}

/**
 * Ask `/api/snapshot` whether the base session still exists.
 *
 * This is a *probe*, not a socket close code, because the browser cannot see
 * the one the daemon would want to send. `ws.go` refuses a missing session
 * before the upgrade, with `404 no such session` -- and a WebSocket handshake
 * that fails on an HTTP status is reported to script as `close` code 1006 with
 * an empty reason, identical to a refused TCP connection or a dropped network.
 * The status is not exposed by the WebSocket API at all. A distinct close code
 * is therefore not available for the case that matters (the daemon never opens
 * a socket it would send one on), so the only way for this tab to tell "killed"
 * from "unreachable" is to ask a second question over a channel that can
 * answer: the snapshot the sidebar is already polling.
 *
 * Every failure answers "unknown". A refused fetch, a 401 from an expired
 * device cookie, a body that is not a snapshot -- none of them is evidence that
 * a tmux session died, and treating them as such would stop reconnecting after
 * an ordinary blip, which is the worse of the two failures by far.
 *
 * A *stale* snapshot answers "unknown" as well. Stale means the daemon's own
 * poll of tmux failed and it is serving the last good rows; those rows cannot
 * condemn a session, because the reason they are stale may be the same reason
 * the socket dropped. Only a fresh snapshot gets to say "gone".
 */
export async function probeSession(
  session: string,
  fetchImpl?: FetchLike,
): Promise<SessionPresence> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SESSION_PROBE_TIMEOUT_MS)
  try {
    const snapshot = await fetchSnapshot(controller.signal, fetchImpl)
    if (snapshot.stale) return 'unknown'
    return snapshotHasSession(snapshot.panes, session) ? 'present' : 'gone'
  } catch {
    return 'unknown'
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Whether s is a tmux pane id, e.g. "%3". Mirrors `wsIsPaneID` in
 * `internal/front/ws.go`, and for the same reason: `tmux select-pane -t work`
 * exits 0 and moves the pane the *user* is sitting in front of. The server
 * refuses non-pane targets, so this is only here to keep a bad id out of
 * `sessionStorage`, where it would survive reloads.
 */
export function isPaneId(s: string): boolean {
  return /^%\d+$/.test(s)
}

/**
 * What wterm writes through the same callback as a keystroke with nobody at the
 * keyboard: focus reports, on every tab switch under tmux's `focus-events on`,
 * and SGR mouse reports, one per notch of a swipe.
 */
// oxlint-disable-next-line no-control-regex -- escape sequences are the subject
const TERMINAL_REPORT = /^(?:\x1b\[[IO]|\x1b\[<\d+;\d+;\d+[Mm])+$/

/** The markers a terminal puts round a paste, which nobody typed. */
// oxlint-disable-next-line no-control-regex -- escape sequences are the subject
const PASTE_MARKERS = /\x1b\[20[01]~/g

/**
 * Lost input as something a person can read. A lone Return would otherwise be
 * an empty toast, and an arrow key a stray `[A`. Only for showing: what gets
 * copied is the text itself.
 */
export function visibleInput(text: string): string {
  return text.replace(/\p{Cc}/gu, (c) => {
    if (c === '\n' || c === '\t') return c
    if (c === '\r') return '⏎'
    if (c === '\x7f') return '␡'
    return c < ' ' ? String.fromCharCode(0x2400 + c.charCodeAt(0)) : c
  })
}

/** Where this tab remembers the pane it was looking at, per base session. */
export function paneStorageKey(session: string): string {
  return `tmux-web:pane:${session}`
}

/**
 * The `type` of the server's answer to `where`. Mirrors `wsPaneType` in
 * `internal/front/ws.go`.
 */
export const PANE_MESSAGE = 'pane'

/**
 * The pane id in a `{type:'pane',pane:'%3'}` control message, or null for
 * anything else that arrived.
 *
 * Everything off the socket is validated here rather than trusted, and the
 * reason is not hypothetical politeness: what this returns is written straight
 * into the tab's idea of where it is, which drives the sidebar highlight, the
 * breadcrumb, the pane re-selected on the next reconnect, and which pane's
 * "finished" badge gets cleared. A "" that slipped through would clear the
 * badge on nothing and re-select nothing, silently.
 */
export function parsePaneMessage(message: unknown): string | null {
  if (typeof message !== 'object' || message === null) return null
  const m = message as { type?: unknown; pane?: unknown }
  if (m.type !== PANE_MESSAGE) return null
  return typeof m.pane === 'string' && isPaneId(m.pane) ? m.pane : null
}

/**
 * The little of a focused element the suppression predicate reads. Structural
 * so that its table test can pass plain objects: this suite runs under vitest's
 * node environment, where there is no DOM to build an element from.
 */
export interface FocusTarget {
  tagName?: string
  /** An `<input>`'s resolved type, which is `text` when the attribute is absent. */
  type?: string
  hasAttribute?(name: string): boolean
}

/** The little of the terminal's host element the predicate reads. */
export interface FocusHost {
  contains(node: unknown): boolean
}

/**
 * Whether a focused element means this tab must stop telling tmux its size.
 *
 * The terminal's size is a **window** property shared with every client on that
 * window, and a resize counts as acting: a bare SIGWINCH makes a client the most
 * recent one and drags the window to its dimensions, in both directions. So on a
 * phone, the soft keyboard opening shrinks this tab's layout, the resize goes
 * out, and the owner's own terminal on his laptop is yanked to the size of a
 * phone with a keyboard open -- by nothing more than tapping a text box.
 *
 * The predicate is therefore "an app-owned text control has focus", which needs
 * no keyboard detection at all and is exactly the interval the keyboard is up:
 * a focused `input`, `textarea` or `[contenteditable]` that is **not inside the
 * terminal host**. Nothing else counts -- not a focused button, not a dialog
 * container, not `<body>`.
 *
 * The exclusion is the load-bearing half. wterm's own input surface is a
 * focusable element inside the host, and focusing the *terminal* is the one case
 * where a resize is legitimate and expected; a predicate that caught it would
 * suppress on every ordinary click into the terminal and never lift.
 *
 * A null host suppresses, deliberately: it means this session has not been told
 * where the terminal is, and holding the last size is the conservative half of
 * that -- the failure it protects against is somebody else's terminal moving.
 *
 * The tags are matched against uppercase literals because that is what the DOM
 * reports for HTML elements, which is all this app renders.
 */
export function suppressesResize(target: FocusTarget | null, host: FocusHost | null): boolean {
  if (!target) return false
  const textual =
    (target.tagName === 'INPUT' && !NO_KEYBOARD_INPUTS.has(target.type ?? 'text')) ||
    target.tagName === 'TEXTAREA' ||
    (target.hasAttribute?.('contenteditable') ?? false)
  if (!textual) return false
  return !host?.contains(target)
}

/**
 * The `<input>` types that raise no soft keyboard.
 *
 * The predicate above is about a keyboard covering half the viewport, not about
 * the tag name -- and the terminal's own settings dialog is a native radio
 * group, so without this list picking a palette would hold the next genuine
 * resize out of tmux until focus moved. An `<input>` with no type is a text
 * field, which is why the lookup defaults to `text` rather than to this set.
 */
const NO_KEYBOARD_INPUTS = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
])

/**
 * The terminal socket's url for a base session.
 *
 * Same-origin by construction -- the daemon serves both the SPA and `/ws`, and
 * the WebSocket handler refuses any Origin but its own.
 */
export function terminalUrl(
  session: string,
  location: { protocol: string; host: string } = window.location,
): string {
  const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${scheme}//${location.host}/ws?session=${encodeURIComponent(session)}`
}

/** Where the connection is. */
export type TerminalPhase =
  /** No socket yet, or one that has not opened. Input goes nowhere. */
  | 'connecting'
  /** Open, resized, and the remembered pane re-selected. Input is live. */
  | 'ready'
  /** Dropped by a fault; a retry is scheduled. Input goes nowhere. */
  | 'reconnecting'
  /** tmux ended the session. Nothing will be retried automatically. */
  | 'ended'
  /**
   * The base session no longer exists, so no retry can ever succeed. Terminal,
   * until the user picks another session or asks for this name again.
   */
  | 'gone'
  /** `stop()` was called: the component unmounted or the session changed. */
  | 'closed'

export interface TerminalStatus {
  phase: TerminalPhase
  /** Consecutive failed connections; back to 0 on every successful open. */
  attempt: number
  /** Delay until the scheduled retry, when phase is "reconnecting". */
  retryDelayMs: number
  /**
   * The pane this tab is looking at, and the app's whole answer to "which of
   * these am I in".
   *
   * Null only before the first socket has opened and been answered. It used to
   * stay null for the entire life of a tab that never clicked anything -- the
   * field was only ever written by `select()` -- so a freshly loaded tab
   * highlighted no row and printed a breadcrumb with only a session name in it,
   * while showing a live pane. It is now also written by the server's answer to
   * `where`; see `#landed`.
   */
  pane: string | null
  /**
   * Something the user typed was discarded because the socket was not open.
   * Cleared on the next open. The UI has to say this out loud: the alternative
   * to a queue is silence, and silence in a terminal reads as a hung agent.
   */
  inputDropped: boolean
  /** The link was asked whether it is alive and is late to answer. */
  checking: boolean
}

/** The slice of `sessionStorage` this component uses. */
export interface PaneStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface TerminalSessionOptions {
  /** WebSocket url, including `?session=`. */
  url: string
  /**
   * Base tmux session name this socket targets. Carried separately from `url`
   * because it is what the presence probe asks about, and because `url` is
   * overridable for stories and tests.
   */
  session: string
  /** `sessionStorage` key holding the remembered pane id. */
  paneKey: string
  /** Sink for PTY bytes. */
  onData: (bytes: Uint8Array) => void
  /**
   * Called with text tmux put on the clipboard through OSC 52 -- which is every
   * copy the user makes in a pane, mouse drag included. Optional because the
   * sequence is worth decoding even where there is nowhere to put it: a test
   * harness, or a build with no clipboard permission.
   *
   * See `lib/osc52.ts` for what was arriving and being discarded, and
   * `lib/clipboard.ts` for why the write can be refused.
   */
  onClipboard?: (text: string) => void
  /**
   * Input this tab wrote that the daemon never confirmed, and that could not
   * be safely sent again -- handed back as text so the user can have it rather
   * than lose it.
   *
   * It is only called when the text was NOT replayed. A replay that happens is
   * silent on purpose: the text appears in the pane, which is the whole answer.
   * See `#settleOrphan` for the conditions.
   */
  onLostInput?: (text: string) => void
  /** Called on every state change, including the first. */
  onStatus: (status: TerminalStatus) => void
  /** Defaults to `sessionStorage`; null disables persistence. */
  storage?: PaneStorage | null
  /** Injectable for tests. */
  random?: () => number
  /**
   * Injectable clock. Defaults to Date.now, and is handed to every Transport
   * this session builds so that one clock answers for the whole session's
   * `lastRecvAt` and `connectStartedAt`.
   */
  now?: () => number
  /**
   * Answers whether the base session still exists, after a socket dropped.
   * Defaults to a `/api/snapshot` probe; injectable for tests.
   */
  probe?: () => Promise<SessionPresence>
  /**
   * The terminal's host element, read at each focus change so that a mount
   * ordering cannot leave this session holding a stale one. See
   * `suppressesResize`: everything focusable inside this element is the
   * terminal itself, and focusing the terminal never suppresses.
   */
  host?: () => FocusHost | null
}

function defaultStorage(): PaneStorage | null {
  try {
    // Absent under vitest's node environment, and it throws rather than
    // returning null in a Safari private window.
    return globalThis.sessionStorage ?? null
  } catch {
    return null
  }
}

/**
 * One tmux attach, reconnected as needed. Owns the Transport, the backoff
 * timer, the resize debounce and the remembered pane.
 *
 * Deliberately free of React so that the ordering rules it enforces -- select
 * before input, one live socket at a time -- are testable without a renderer.
 */
export class TerminalSession {
  readonly #opts: TerminalSessionOptions
  readonly #storage: PaneStorage | null
  readonly #random: () => number
  readonly #now: () => number

  /**
   * The one live socket, or null between attempts. Every callback checks its
   * own transport against this before acting: a late `onClose` from a socket
   * we already replaced would otherwise schedule a second reconnect, and two
   * reconnect chains means two tmux sessions racing to be this tab's.
   */
  #transport: Transport | null = null

  /**
   * Input a dead socket wrote and was never told had arrived, with the pane it
   * was meant for.
   *
   * Held, not sent: see `#settleOrphan`. The pane is this tab's pane as of the
   * close, which says nothing about bytes typed before a switch to it, so those
   * make the whole orphan not `replayable`; so does a truncated journal.
   */
  #orphan: { bytes: Uint8Array; pane: string | null; replayable: boolean } | null = null

  /**
   * Whether the user has typed anything since the current socket opened. It is
   * what stops a replay from landing BEHIND input the user has already typed,
   * which would reorder their own text under them.
   */
  #typedSinceOpen = false

  /**
   * Whether the write happening right now is the terminal answering the daemon
   * rather than the user typing.
   *
   * MEASURED, and the reason this field exists at all: every attach makes the
   * terminal write without anyone touching the keyboard. tmux asks the
   * terminal its size with `CSI 14 t` and `@wterm` answers
   * `\x1b[4;732;1000t` -- 13 bytes, synchronously, from inside the delivery of
   * the server's own bytes, before the `where` answer has come back. Counting
   * that as "the user has started typing" made `#settleOrphan` refuse every
   * replay there will ever be, on every reconnect, and no unit test could see
   * it: they call `write` directly, with no terminal on the other end to
   * answer anything.
   */
  #feeding = false

  #phase: TerminalPhase = 'connecting'
  #attempt = 0
  #retryDelayMs = 0
  #pane: string | null = null
  #inputDropped = false

  /**
   * A `where` is outstanding on the current socket and its answer may still be
   * adopted.
   *
   * This is what keeps the server's answer from ever overruling the user.
   * `select()` clears it, so a click that happens while the question is in
   * flight wins and the reply is discarded rather than dragging the tab back to
   * where it was a few milliseconds ago. Set on each open and cleared on each
   * close, so an answer from a socket that has been replaced is inert twice
   * over -- the transport identity check catches it too.
   */
  #awaitingWhere = false

  /** Last size wterm reported; 0 until it has laid out. */
  #cols = 0
  #rows = 0
  /** The size actually sent on this socket, so a reopen re-sends. */
  #sentCols = 0
  #sentRows = 0
  /**
   * An app-owned text control has focus, so on a phone the keyboard is up and
   * the size wterm is now reporting is a size nobody chose. See
   * `suppressesResize`.
   */
  #suppressed = false
  /**
   * The size that was in force when suppression began, and what `#sendResize`
   * sends while it lasts.
   *
   * Two numbers rather than one, because the size wterm reports keeps updating
   * under suppression -- that is what lets the *current* size go out once when
   * suppression lifts, instead of a stale field being restored. The held pair is
   * only reached by `#opened()`, which resets `#sentCols` and calls
   * `#sendResize()` directly: a socket that reconnects mid-suppression must
   * neither send the keyboard-shrunk size (the whole failure this exists to
   * prevent, through the one path `noteResize` does not cover) nor send nothing
   * and leave the attach at the server's 80x24.
   *
   * 0 when suppression began before any size was known, which is a tab restored
   * straight into a focused box: there is nothing to hold, so the current size
   * is the only honest answer.
   */
  #heldCols = 0
  #heldRows = 0
  /**
   * The deadline on one arming of `noteLayoutChange`, or 0 for none.
   *
   * A timestamp rather than a boolean so an arming that never gets its resize
   * cannot sit here waiting for the next one, whatever that turns out to be.
   */
  #layoutChangeUntil = 0

  #resizeTimer: ReturnType<typeof setTimeout> | null = null
  #retryTimer: ReturnType<typeof setTimeout> | null = null
  /** Hands the orphan back if this socket never confirms a pane. */
  #orphanTimer: ReturnType<typeof setTimeout> | null = null
  /**
   * The wake probe's answer deadline, and its in-flight flag: non-null means a
   * `where` is outstanding on a socket we are not sure is alive.
   *
   * Cleared on all four paths that can end the wait -- an answer
   * (`#frameArrived`), the timeout itself, `#discard()`, and the two teardowns
   * (`#clearTimers()` and `#closed()`). The teardowns matter as much as the
   * rest: this timer calls `#discard()`, which calls `#connect()`, so one left
   * armed past a `stop()` opens a socket and a throwaway tmux session on a
   * session the user closed, and one left armed past a close discards the
   * socket the backoff went on to open.
   */
  #wakeProbe: ReturnType<typeof setTimeout> | null = null
  /** Until the pill says so, and then whether it does. See CHECKING_AFTER_MS. */
  #checkingTimer: ReturnType<typeof setTimeout> | null = null
  #checking = false
  /** The foreground watch: running while this socket is ready and visible. */
  #watchTimer: ReturnType<typeof setInterval> | null = null
  /** Ticks since the watch first asked and nothing arrived; 0 for not asking. */
  #unansweredTicks = 0
  /** The watch's last `where` has had no reply on this socket. See `wake`. */
  #watchAsked = false
  /** Whether this socket has delivered anything, and whether a `where` reply. */
  #heard = false
  #whereAnswered = false
  #stopped = false

  readonly #probe: () => Promise<SessionPresence>
  /** One probe at a time: a flapping socket must not fan out into requests. */
  #probing = false
  /**
   * Bumped on every successful open. A probe carries the value it was fired
   * under and is discarded if it changed, because an opened socket is proof
   * the session exists -- the daemon runs `has-session` before it upgrades --
   * and a snapshot that raced the kill would otherwise strand a live terminal.
   */
  #openEpoch = 0

  constructor(opts: TerminalSessionOptions) {
    this.#opts = opts
    this.#storage = opts.storage === undefined ? defaultStorage() : opts.storage
    this.#random = opts.random ?? Math.random
    this.#now = opts.now ?? Date.now
    this.#probe = opts.probe ?? (() => probeSession(opts.session))
    this.#pane = this.#readPane()
  }

  get status(): TerminalStatus {
    return {
      phase: this.#phase,
      attempt: this.#attempt,
      retryDelayMs: this.#retryDelayMs,
      pane: this.#pane,
      inputDropped: this.#inputDropped,
      checking: this.#checking,
    }
  }

  /**
   * The tab came back to the foreground; see `wake`. Stored so that `stop()`
   * can hand `removeEventListener` the same reference -- a fresh arrow there
   * removes nothing, and the listener would keep this whole session, its
   * socket and its callbacks alive for the life of the page.
   */
  readonly #onVisible = () => {
    // The event fires on hide as well as on show, and probing a tab that is
    // going away is two forks nobody will see the result of.
    if (globalThis.document?.visibilityState === 'hidden') {
      this.#stopWatch()
      return
    }
    this.wake()
  }
  readonly #onPageShow = () => this.wake()

  /**
   * Focus moved. Tracked on the document rather than per element -- `focusin`
   * bubbles where `focus` does not -- so the reply box, the capture panel's
   * controls and anything a later task adds are covered without registering
   * anything of their own.
   *
   * `focusout` carries the element being *left* as its target and the one
   * gaining focus as `relatedTarget`, which is the one that decides: reading the
   * target here would re-arm suppression on the very event that should lift it.
   */
  readonly #onFocusIn = (event: Event) => this.noteFocus(event.target as FocusTarget | null)
  readonly #onFocusOut = (event: Event) =>
    this.noteFocus((event as FocusEvent).relatedTarget as FocusTarget | null)

  /** Open the first socket and report the initial status. */
  start(): void {
    if (this.#stopped || this.#transport) return
    // There are now two visibilitychange listeners in this app: this one and
    // SnapshotPoller's, in web/src/lib/useSnapshot.ts. That is the decision and
    // not an accident. The poller owning its own listener is the existing
    // convention, the two objects share no state, and they can both hit
    // /api/snapshot on the same wake -- harmlessly, because `s.snapshot` reads
    // the poller's in-memory cache and forks nothing. Do not hoist them into
    // App.tsx to make an ordering guarantee neither of them needs.
    //
    // And note what the poll waking does *not* tell you: the poll is HTTP
    // against a cache, the socket is a PTY. A wake where the sidebar comes back
    // current and the terminal stays dead is exactly the bug this handler
    // exists for, and it is the most confusing possible symptom because the
    // sidebar looks fine.
    //
    // Optional throughout because this class is constructed under vitest's
    // node environment, where neither global exists.
    globalThis.document?.addEventListener('visibilitychange', this.#onVisible)
    globalThis.addEventListener?.('pageshow', this.#onPageShow)
    globalThis.document?.addEventListener('focusin', this.#onFocusIn)
    globalThis.document?.addEventListener('focusout', this.#onFocusOut)
    this.#connect()
  }

  /**
   * Close for good: no further socket, timer or status. Idempotent, and the
   * only way this class stops on its own terms -- everything else is a
   * reconnect.
   */
  stop(): void {
    if (this.#stopped) return
    this.#stopped = true
    globalThis.document?.removeEventListener('visibilitychange', this.#onVisible)
    globalThis.removeEventListener?.('pageshow', this.#onPageShow)
    globalThis.document?.removeEventListener('focusin', this.#onFocusIn)
    globalThis.document?.removeEventListener('focusout', this.#onFocusOut)
    this.#clearTimers()
    if (this.#transport) this.#rescue(this.#transport)
    this.#transport?.close(1000, 'tab closed')
    this.#transport = null
    this.#abandonOrphan()
    this.#phase = 'closed'
    this.#emit()
  }

  /**
   * Send what the user typed. Returns false when the bytes were dropped, which
   * is also when the UI starts saying so.
   *
   * The phase check is the point of this method. `Transport.send` would refuse
   * on a closed socket anyway, but "ready" is a stricter gate: it is not set
   * until the remembered pane has been re-selected on this socket, so a
   * keystroke cannot overtake the select and reach the wrong pane.
   */
  write(data: string | Uint8Array): boolean {
    // Reports and answers go out like anything else, but losing one is nothing
    // to tell the user about. See `#feeding` and TERMINAL_REPORT.
    const typed = !this.#feeding && !(typeof data === 'string' && TERMINAL_REPORT.test(data))
    if (this.#phase !== 'ready' || !this.#transport?.send(data, { typed })) {
      if (typed) this.#noteDrop()
      return false
    }
    // Before any replay could be, so a replay never overtakes it.
    if (typed) this.#typedSinceOpen = true
    return true
  }

  /**
   * Note a new terminal size. The send is debounced by RESIZE_DEBOUNCE_MS;
   * nothing reaches tmux until the burst settles.
   */
  noteResize(cols: number, rows: number): void {
    // A zero axis is not a size, and taking one would be worse than ignoring
    // it: it would overwrite the last real size, so the next reconnect would
    // leave the pane at the server's initial 80x24. wterm reports 0 while it
    // is still laying out.
    if (this.#stopped || cols <= 0 || rows <= 0) return
    // Clamped before it is recorded, so every path below carries a size the
    // renderer can draw: the held size, the suppression's release, and the
    // resize a reconnect re-sends. See GRID_MAX_COLS.
    cols = Math.min(cols, GRID_MAX_COLS)
    this.#cols = cols
    this.#rows = rows
    // The user asked for this one, so it goes out whatever has focus -- and it
    // becomes the size being held, which is what makes the *next* resize (the
    // soft keyboard that rises a moment after the toggle) hold at the size the
    // toggle produced rather than the one before it. See `noteLayoutChange`.
    if (this.#takeLayoutChange()) {
      this.#heldCols = cols
      this.#heldRows = rows
      this.#scheduleResize()
      return
    }
    // Recorded first and *then* skipped: the class keeps its own record of what
    // wterm reported so that lifting suppression can send the current size,
    // rather than a stale field being restored. A return above these two lines
    // is the whole feature backwards.
    //
    // The skip is belt and braces -- `#sendResize` sends the held size while
    // suppressed, so a timer armed here would put nothing on the wire either --
    // and it stays because the alternative is arming a timer per resize event
    // for as long as a keyboard is open. It is not the guard: do not delete the
    // hold in `#sendResize` on the strength of this line.
    if (this.#suppressed) return
    this.#scheduleResize()
  }

  /**
   * Note where focus went, which is this tab's whole answer to "is the phone's
   * keyboard up". See `suppressesResize` for what counts and why.
   *
   * Public because the browser wiring (`focusin`/`focusout` on the document) is
   * the thin half: what suppression *does* is tested by calling this.
   */
  noteFocus(target: FocusTarget | null): void {
    const next = suppressesResize(target, this.#opts.host?.() ?? null)
    if (next === this.#suppressed) return
    this.#suppressed = next
    if (next) {
      this.#heldCols = this.#cols
      this.#heldRows = this.#rows
      return
    }
    // Through the same debounce as any other resize, and not sent straight
    // out: the keyboard closing is a layout change too, so the size that
    // matters usually arrives a few milliseconds after the focus left. Sending
    // here would put the shrunk size on the wire and the restored one right
    // behind it -- and the first of those two is the frame that moves the
    // owner's terminal.
    this.#scheduleResize()
  }

  /**
   * The app is about to change the terminal's box because the user asked it to,
   * so take the next size it reports even if a text control has focus.
   *
   * The reply box is the caller. It is a flex sibling of the terminal, so
   * opening it makes the terminal shorter -- deliberately, that being the whole
   * of Task 23 -- and the toggle also focuses it. React focuses an `autoFocus`
   * element during the commit, which is *before* the browser lays out and
   * before wterm's `ResizeObserver` fires, so without this the honest resize
   * arrives into a session that has already armed suppression and is swallowed:
   * tmux goes on drawing the pane at rows that are no longer on screen until
   * something unrelated lifts the hold.
   *
   * What keeps this from being a hole in the protection is that it is one-shot
   * and it expires. Suppression's real subject -- a phone's soft keyboard --
   * arrives as the *second* resize after the toggle, and the second resize is
   * held like any other. So a resize the user caused reaches tmux and a resize
   * the keyboard caused does not, which is a distinction focus alone cannot
   * make: by the time either arrives, the same textarea has focus in both.
   *
   * Called before the state change rather than after, so the arming is in place
   * whichever order the browser then produces.
   */
  noteLayoutChange(): void {
    this.#layoutChangeUntil = this.#now() + LAYOUT_CHANGE_GRACE_MS
  }

  /** Spend an arming if there is a live one. One resize, once. */
  #takeLayoutChange(): boolean {
    if (this.#layoutChangeUntil === 0) return false
    const live = this.#now() < this.#layoutChangeUntil
    this.#layoutChangeUntil = 0
    return live
  }

  /**
   * Point this tab's session at a pane and remember it for the next socket.
   * Returns false for anything that is not a pane id, which is the frontend's
   * half of the guard in `tmux.Client.SelectPane`.
   */
  select(pane: string): boolean {
    if (!isPaneId(pane)) {
      console.warn('terminal: refusing to select non-pane target', pane)
      return false
    }
    const moved = pane !== this.#pane
    // Typed at the pane being left, whichever one a reconnect lands on.
    if (moved) this.#transport?.noteMoved()
    // Either the orphan was meant for somewhere else, or the answer it is
    // waiting for is about to be ignored. Nothing would settle it after this.
    if (moved || this.#awaitingWhere) this.#abandonOrphan()
    this.#pane = pane
    this.#writePane(pane)
    // The user has answered "where am I" by moving, so a reply still in flight
    // is stale before it lands. See #awaitingWhere.
    this.#awaitingWhere = false
    // Not an error when the socket is down: it is remembered, and every open
    // replays it before enabling input.
    if (this.#phase === 'ready') this.#transport?.select(pane)
    this.#emit()
    return true
  }

  /** Put a pane into tmux copy-mode; omit the pane for this tab's current one. */
  copyMode(pane?: string): boolean {
    if (this.#phase !== 'ready' || !this.#transport) return false
    return this.#transport.copyMode(pane)
  }

  /**
   * Pop a pane's copy-mode layer. Always named, unlike `copyMode`: the server
   * refuses an unnamed pane. See internal/front/ws.go's "end-mode".
   */
  endMode(pane: string): boolean {
    if (this.#phase !== 'ready' || !this.#transport) return false
    return this.#transport.endMode(pane)
  }

  /**
   * Reconnect now instead of waiting out the backoff, and from "ended" or
   * "gone" as well: there the user is explicitly asking for a new session,
   * which is what a new socket is. A session name can be reused, so "gone" has
   * to be an escapable state -- it says this tab stopped trying, not that
   * trying is forbidden.
   */
  retryNow(): void {
    if (this.#stopped || this.#transport) return
    this.#clearTimers()
    this.#attempt = 0
    this.#connect()
  }

  /**
   * The tab came back to the foreground. Decide whether this socket is worth
   * keeping, and reconnect if it is not.
   *
   * Registered on both `visibilitychange` and `pageshow`, and written to
   * tolerate firing twice: a bfcache restore on iOS may fire `pageshow` with
   * `persisted: true` and no `visibilitychange` at all -- documented behaviour,
   * not verified here -- so the handler depends on neither arriving rather than
   * on which one does.
   *
   * `online` is deliberately not a trigger. It tracks interface transitions
   * rather than wake-ups, it lies on a captive portal, and every case it would
   * catch this already catches.
   */
  wake(): void {
    if (this.#stopped || this.#phase === 'ended' || this.#phase === 'gone') return

    // (a) No transport: a backoff timer is pending and may be arbitrarily late,
    // because it is a timer and timers are what a suspend suspends.
    if (!this.#transport) {
      this.retryNow()
      return
    }

    // (c) Stuck mid-handshake. `retryNow()` cannot do this -- it returns early
    // while a transport exists -- and no close event is coming.
    //
    // Not written as "anything that is not open", deliberately: `state` returns
    // 'closed' both for a socket the caller already closed and for one that is
    // CLOSING, and neither wants a discard. Case (b), which Task 4 adds below,
    // is gated on `state === 'open'` and on nothing weaker.
    if (this.#transport.state === 'connecting') {
      if (this.#now() - this.#transport.connectStartedAt <= CONNECT_STALL_MS) return
      this.#discard()
      return
    }

    // (b) The socket says it is open. It may be lying, and no close event
    // fired to say so. The watch would find out in time, but it starts counting
    // now and is slow on purpose, and somebody has just picked the phone up.
    // This is "I opened my phone and the terminal was frozen and stayed frozen".
    //
    // Gated on `open` explicitly, and not on "not connecting". `state` returns
    // 'closed' for a socket the CALLER closed -- ahead of any readyState test
    // -- as well as for one that is CLOSING or CLOSED, and probing any of those
    // sends frames into a socket that is going away and then arms a timer that
    // would discard whatever replaced it.
    if (this.#transport.state !== 'open') return
    this.#startWatch()
    // Single-flight, the same shape as `#checkGone()`'s `#probing`: a bfcache
    // restore can fire `pageshow` and `visibilitychange` both, and two probes
    // means two timers, of which the second is an orphan that outlives its
    // answer.
    if (this.#wakeProbe !== null) return
    if (this.#now() - this.#transport.lastRecvAt <= LIVENESS_SLACK_MS) return

    // Exactly what `#opened` does, in exactly that order. The select is what
    // makes `where`'s answer be about *this tab* rather than about the shared
    // window's active pane, which the owner may have moved while the phone
    // slept -- and an adopted answer feeds `#pane`, which feeds `useSeenPanes`,
    // which would clear a finish badge on a pane nobody read. Discarding the
    // answer instead would leave the two wake paths ending somewhere different:
    // the terminal on the owner's pane, the sidebar naming this tab's.
    //
    // It costs two tmux forks, not the three the design priced it at:
    // `Client.SelectPane` sends `list-panes ; select-window ; select-pane` as
    // one `;`-joined invocation and returns as soon as the window-id hint it
    // was given matches what the read reported, and `CurrentPane` is the
    // second. It rises to three when that hint is stale -- a corrective second
    // select -- or absent, where the read and the select are separate runs.
    // And it pulls the owner's active pane back to this tab's, which is v1's
    // already-accepted shared-active-pane cost reached through a new occasion.
    // Both are the price of the two wake paths ending in the same state, and
    // the `lastRecvAt` gate above is what keeps them off the common case of a
    // tab hidden for a moment.
    if (this.#pane) this.#transport.select(this.#pane)
    // Not adopted when the watch has a question out: the first reply would be to
    // that one, from before the select above.
    this.#awaitingWhere = this.#transport.where() && !this.#watchAsked
    this.#expectAnswer()
    this.#wakeProbe = setTimeout(() => {
      this.#wakeProbe = null
      this.#discard()
    }, PROBE_TIMEOUT_MS)
  }

  /** The link has been asked if it is alive: say so if it takes its time. */
  #expectAnswer(): void {
    if (this.#checking || this.#checkingTimer !== null) return
    this.#checkingTimer = setTimeout(() => {
      this.#checkingTimer = null
      this.#checking = true
      this.#emit()
    }, CHECKING_AFTER_MS)
  }

  /** It answered, or there is no longer a link to ask about. */
  #doneChecking(): void {
    if (this.#checkingTimer !== null) clearTimeout(this.#checkingTimer)
    this.#checkingTimer = null
    if (!this.#checking) return
    this.#checking = false
    // A socket that is going away has a status of its own on the way.
    if (this.#phase === 'ready' && !this.#stopped) this.#emit()
  }

  /**
   * Watch a link somebody is looking at. `wake` needs a page that went away and
   * came back; without this, one that dies under a page that never did stays on
   * screen, looking live, until the user types or TCP gives up.
   */
  #startWatch(): void {
    if (this.#watchTimer !== null || globalThis.document?.visibilityState === 'hidden') return
    this.#watchTimer = setInterval(() => this.#watch(), WATCH_TICK_MS)
  }

  #stopWatch(): void {
    if (this.#watchTimer !== null) clearInterval(this.#watchTimer)
    this.#watchTimer = null
    this.#unansweredTicks = 0
    this.#doneChecking()
  }

  /**
   * One tick. It only ever asks `where`: no select, so nobody's active pane
   * moves, and `#awaitingWhere` is left alone, so the reply is evidence of life
   * and not a pane to adopt.
   */
  #watch(): void {
    const transport = this.#transport
    if (!transport || this.#wakeProbe !== null) return
    if (this.#unansweredTicks === 0) {
      const now = this.#now()
      const waiting = transport.waitingSince
      const inputDue = waiting !== null && now - waiting >= WATCH_INPUT_MS
      // A socket that has talked but never answered a `where` belongs to a
      // daemon whose tmux command fails, and that would be a reconnect every
      // minute for ever. Input still counts there: its ack asks tmux nothing.
      const answerable = this.#whereAnswered || !this.#heard
      const quiet = answerable && now - transport.lastRecvAt >= WATCH_QUIET_MS
      if (!inputDue && !quiet) return
    } else if (this.#unansweredTicks >= WATCH_LIMIT_TICKS) {
      this.#discard()
      return
    }
    if (this.#unansweredTicks % WATCH_ASK_TICKS === 0 && transport.where()) this.#watchAsked = true
    this.#expectAnswer()
    this.#unansweredTicks++
  }

  /** Any inbound frame answers either probe: the question was "is anyone there". */
  #frameArrived(): void {
    this.#heard = true
    this.#unansweredTicks = 0
    this.#doneChecking()
    if (this.#wakeProbe === null) return
    clearTimeout(this.#wakeProbe)
    this.#wakeProbe = null
  }

  /**
   * Throw this socket away and start a new one, now.
   *
   * `Transport.close()` sets `#closedByCaller` and suppresses its own
   * `onClose`, so closing and waiting for the reconnect path to fire would
   * wait forever. The transport is detached first so that a callback which
   * somehow still arrives fails its `transport !== this.#transport` check.
   */
  #discard(): void {
    // Redundant with `#clearTimers()` below, and kept: this runs before the
    // transport is detached, so the ordering is self-evident here and a later
    // edit that moves the `#clearTimers()` call cannot silently re-arm the leak.
    if (this.#wakeProbe) {
      clearTimeout(this.#wakeProbe)
      this.#wakeProbe = null
    }
    const dead = this.#transport
    if (dead) this.#rescue(dead)
    this.#transport = null
    this.#awaitingWhere = false
    dead?.close(4001, 'socket did not answer')
    this.#clearTimers()
    this.#attempt = 0
    this.#connect()
  }

  #connect(): void {
    this.#retryDelayMs = 0
    this.#phase = this.#attempt === 0 ? 'connecting' : 'reconnecting'
    // One scanner per SOCKET, not per session, and that is the point of
    // building it here: an OSC 52 body left half-read by a socket that died
    // must not be completed by the next socket's bytes. The two halves would
    // decode to something that was never on anybody's clipboard.
    const clipboard = new Osc52Scanner()
    const transport = new Transport({
      url: this.#opts.url,
      now: this.#now,
      onData: (bytes) => {
        if (transport !== this.#transport) return
        this.#frameArrived()
        for (const text of clipboard.feed(bytes)) this.#opts.onClipboard?.(text)
        // Bracketed so that a write the terminal makes in answer to these
        // bytes is recognisable as such. try/finally because `onData` paints,
        // and a paint that throws must not leave the flag stuck on -- that
        // would make real typing invisible to `#settleOrphan`.
        this.#feeding = true
        try {
          this.#opts.onData(bytes)
        } finally {
          this.#feeding = false
        }
      },
      onControl: (message) => {
        if (transport !== this.#transport) return
        this.#frameArrived()
        this.#landed(message)
      },
      onOpen: () => this.#opened(transport),
      onClose: (event) => this.#closed(transport, event),
    })
    this.#transport = transport
    this.#emit()
  }

  /**
   * A socket opened. Size and position are restored here, in this order, and
   * only then does input become live -- see `write`.
   */
  #opened(transport: Transport): void {
    if (transport !== this.#transport) return
    this.#attempt = 0
    this.#retryDelayMs = 0
    this.#inputDropped = false
    this.#typedSinceOpen = false
    this.#openEpoch++
    this.#heard = false
    this.#whereAnswered = false
    this.#watchAsked = false

    // The server attaches at 80x24 until told otherwise, so a reconnect that
    // skipped this would redraw the pane at the wrong size.
    this.#sentCols = 0
    this.#sentRows = 0
    this.#sendResize()

    // Before 'ready'. If this pane is gone the server logs it and the session
    // stays where it attached, which is the intended fallback -- and which the
    // `where` below is what turns into something the tab can actually show.
    if (this.#pane) transport.select(this.#pane)

    // And then: "so where am I?". After the select, never before, because the
    // server answers with where the tab actually *is* -- which is the
    // remembered pane when it was still alive, and the pane tmux left this tab
    // on when it was not. One question covers both, and covers the case this
    // exists for: a tab that has just attached and remembers nothing at all,
    // which until now had no idea which pane it was showing. See
    // `Transport.where`.
    this.#awaitingWhere = transport.where()
    if (this.#orphan) {
      this.#orphanTimer = setTimeout(() => this.#abandonOrphan(), ORPHAN_WAIT_MS)
    }

    this.#phase = 'ready'
    this.#startWatch()
    this.#emit()
  }

  /**
   * The server said which pane this tab is on.
   *
   * Adopted into the same field a click writes, so everything downstream --
   * the sidebar highlight, the breadcrumb, the pane replayed on the next
   * reconnect, the "finished" badge that viewing a pane clears -- needs to know
   * nothing about where the value came from.
   *
   * Deliberately not written to `sessionStorage`. What is remembered there is
   * where the *user* put themselves, and it is the only thing allowed to
   * outlive the tab's socket; an observation does not need to be, because a
   * reload asks this question again and gets a current answer, while persisting
   * it would quietly turn "the window this group is on" into a pin.
   */
  #landed(message: unknown): void {
    const pane = parsePaneMessage(message)
    if (pane === null) {
      console.warn('terminal: ignoring an unusable control message', message)
      return
    }
    this.#whereAnswered = true
    this.#watchAsked = false
    // A click since the question was asked outranks the answer to it, and so
    // does an answer to a question this session did not ask.
    if (!this.#awaitingWhere) return
    this.#awaitingWhere = false
    // Before the early return below: whether the pane is the one this tab
    // already thought it was on says nothing about the orphaned input, which
    // is waiting on this exact answer.
    this.#settleOrphan(pane)
    if (pane === this.#pane) return
    this.#pane = pane
    this.#emit()
  }

  /**
   * Take what a dying socket was never told had arrived.
   *
   * Appended rather than replaced: a reconnect that itself fails before the
   * pane is confirmed must not throw away the first socket's text.
   */
  #rescue(dead: Transport): void {
    const bytes = dead.unacked
    if (bytes.length === 0) return
    const replayable = !dead.unackedTruncated && !dead.unackedMoved
    const previous = this.#orphan
    if (previous) {
      const joined = new Uint8Array(previous.bytes.length + bytes.length)
      joined.set(previous.bytes)
      joined.set(bytes, previous.bytes.length)
      this.#orphan = {
        bytes: joined,
        pane: this.#pane,
        // `select()` gives an orphan back before the pane can change under it,
        // so a mismatch should not get here. It must never replay if it does.
        replayable: replayable && previous.replayable && previous.pane === this.#pane,
      }
      return
    }
    this.#orphan = { bytes, pane: this.#pane, replayable }
  }

  /**
   * Decide what becomes of the orphaned input now that the daemon has said
   * which pane this tab is on.
   *
   * Every condition is about safety rather than tidiness:
   *
   *  - THE SAME PANE. A reconnect starts a new throwaway session, which lands
   *    on the group's first window. Bytes typed at one agent's prompt can
   *    therefore arrive at another agent's shell, where a trailing Return runs
   *    them. Text typed before a move to this pane fails it too.
   *  - NOTHING TYPED YET. A replay has to go in front of what the user types
   *    next, or their own sentence comes out interleaved.
   *  - NOT TRUNCATED. A fragment of a command line is a different command.
   *  - PLAIN TEXT. No Return, no control byte, no escape sequence. Unconfirmed
   *    is not undelivered: the ack may be what the link lost, and then this is
   *    a second delivery. A second Return answers a second question.
   *
   * What that last one leaves is accepted: plain text whose ack was lost does
   * appear twice. It is on screen, at a prompt, and nothing has run it.
   *
   * When any of them fails the text goes back to the user instead, which is
   * the whole point: the old behaviour was to lose it silently.
   */
  #settleOrphan(pane: string): void {
    const orphan = this.#takeOrphan()
    if (!orphan) return

    // `pane` is a confirmed pane id, so an orphan with no pane of its own
    // fails this comparison without needing a null check of its own.
    const safe =
      orphan.replayable &&
      orphan.pane === pane &&
      !this.#typedSinceOpen &&
      !/\p{Cc}/u.test(new TextDecoder().decode(orphan.bytes))
    if (safe && this.#transport?.send(orphan.bytes)) return
    this.#handBack(orphan.bytes)
  }

  /** Give up on replaying and hand the text to the user. */
  #abandonOrphan(): void {
    const orphan = this.#takeOrphan()
    if (orphan) this.#handBack(orphan.bytes)
  }

  /** Whoever takes the orphan decides its fate, so its clock stops here. */
  #takeOrphan() {
    if (this.#orphanTimer) clearTimeout(this.#orphanTimer)
    this.#orphanTimer = null
    const orphan = this.#orphan
    this.#orphan = null
    return orphan
  }

  #handBack(bytes: Uint8Array): void {
    const text = new TextDecoder().decode(bytes).replace(PASTE_MARKERS, '')
    if (text !== '') this.#opts.onLostInput?.(text)
  }

  #closed(transport: Transport, event: TransportClose): void {
    if (transport !== this.#transport) return
    this.#rescue(transport)
    this.#transport = null
    this.#awaitingWhere = false
    if (this.#resizeTimer) {
      clearTimeout(this.#resizeTimer)
      this.#resizeTimer = null
    }
    // This path does not go through `#clearTimers()`, and a probe that survived
    // it would fire after the backoff had already opened a *new* socket and
    // discard that one.
    if (this.#wakeProbe) {
      clearTimeout(this.#wakeProbe)
      this.#wakeProbe = null
    }
    this.#stopWatch()
    // The next socket gets a full wait of its own.
    if (this.#orphanTimer) {
      clearTimeout(this.#orphanTimer)
      this.#orphanTimer = null
    }

    if (!shouldReconnect(event)) {
      this.#phase = 'ended'
      this.#retryDelayMs = 0
      // No socket is coming to confirm a pane, so holding this would be
      // holding it forever.
      this.#abandonOrphan()
      this.#emit()
      // "session ended" is what a kill looks like from inside an attached tab
      // as well as what `exit` looks like, and the two want different words and
      // a different button. Asking costs one request against a session that
      // just died either way.
      this.#checkGone()
      return
    }

    const delay = backoffDelay(this.#attempt, this.#random)
    this.#attempt++
    this.#phase = 'reconnecting'
    this.#retryDelayMs = delay
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null
      if (!this.#stopped) this.#connect()
    }, delay)
    this.#emit()

    // Fired *beside* the backoff rather than in front of it, deliberately. The
    // retry is scheduled first and runs on time, so a dropped network
    // reconnects exactly as fast as it did before this existed; the probe only
    // ever cancels a retry that was going to fail. Waiting for an answer before
    // scheduling would put a request that may never settle in the path of every
    // ordinary blip.
    this.#checkGone()
  }

  /**
   * Ask whether the base session still exists, and stop for good if it does
   * not.
   *
   * Nothing here retries the probe. It is fired again by the next close, and
   * between now and then the backoff is doing its job, so a probe that could
   * not get an answer costs a few more seconds of retrying rather than a
   * permanently wrong state.
   */
  #checkGone(): void {
    if (this.#stopped || this.#probing) return
    this.#probing = true
    const epoch = this.#openEpoch
    void this.#probe()
      // A probe that throws is not evidence of anything; `probeSession` already
      // answers "unknown" rather than rejecting, and this covers an injected one.
      .catch(() => 'unknown' as SessionPresence)
      .then((presence) => {
        this.#probing = false
        if (this.#stopped || presence !== 'gone') return
        if (epoch !== this.#openEpoch) return
        this.#markGone()
      })
  }

  /**
   * The session is gone: stop, and say so. The design's answer for "my group is
   * gone" is to report it and offer the session list, not to keep retrying
   * against something that cannot come back on its own.
   */
  #markGone(): void {
    this.#clearTimers()
    // A retry may already have opened a socket that is still connecting. It is
    // aimed at a session the daemon will refuse; closing it here means the
    // refusal does not arrive as a fresh close and start the loop again.
    this.#transport?.close(1000, 'session gone')
    this.#transport = null
    this.#phase = 'gone'
    this.#retryDelayMs = 0
    // As in `#closed`: no socket is coming to confirm a pane.
    this.#abandonOrphan()
    this.#emit()
  }

  /** Arm the debounce; nothing reaches tmux until the burst settles. */
  #scheduleResize(): void {
    if (this.#resizeTimer) clearTimeout(this.#resizeTimer)
    this.#resizeTimer = setTimeout(() => {
      this.#resizeTimer = null
      this.#sendResize()
    }, RESIZE_DEBOUNCE_MS)
  }

  #sendResize(): void {
    // While suppressed, the size in force before the keyboard opened -- which
    // is what makes `#opened()`'s direct call safe. Falling back to the current
    // size when nothing was held keeps a tab that started out suppressed off
    // the server's 80x24. See `#heldCols`.
    const held = this.#suppressed && this.#heldCols > 0 && this.#heldRows > 0
    const cols = held ? this.#heldCols : this.#cols
    const rows = held ? this.#heldRows : this.#rows
    if (cols <= 0 || rows <= 0) return
    if (cols === this.#sentCols && rows === this.#sentRows) return
    if (!this.#transport?.resize(cols, rows)) return
    this.#sentCols = cols
    this.#sentRows = rows
  }

  #noteDrop(): void {
    if (this.#inputDropped || this.#stopped) return
    this.#inputDropped = true
    this.#emit()
  }

  #clearTimers(): void {
    if (this.#resizeTimer) clearTimeout(this.#resizeTimer)
    if (this.#retryTimer) clearTimeout(this.#retryTimer)
    // The wake probe is a timer like the other two, and `stop()` is the path
    // that proves it: without this, a stop during a probe fires `#discard()`
    // on a stopped session, which calls `#connect()` -- a socket, an attach
    // and a throwaway tmux session that nothing is left alive to close.
    if (this.#wakeProbe) clearTimeout(this.#wakeProbe)
    if (this.#orphanTimer) clearTimeout(this.#orphanTimer)
    this.#stopWatch()
    this.#orphanTimer = null
    this.#resizeTimer = null
    this.#retryTimer = null
    this.#wakeProbe = null
  }

  #readPane(): string | null {
    try {
      const pane = this.#storage?.getItem(this.#opts.paneKey)
      // A stored value that is not a pane id can only come from an older or
      // broken build; dropping it beats sending it and having the daemon
      // refuse every reconnect.
      return pane && isPaneId(pane) ? pane : null
    } catch {
      return null
    }
  }

  #writePane(pane: string): void {
    try {
      this.#storage?.setItem(this.#opts.paneKey, pane)
    } catch {
      // A full or disabled storage costs position across a reload, nothing more.
    }
  }

  #emit(): void {
    this.#opts.onStatus(this.status)
  }
}

export interface TerminalHandle {
  /** Move this tab to a pane id (`%3`) and remember it. */
  select(pane: string): boolean
  /** Enter tmux copy-mode, where this app's scrollback lives. */
  copyMode(pane?: string): boolean
  /**
   * Write bytes to the attached pane's PTY. The reply box's only route to the
   * wire: it is `TerminalSession.write`, which is the transport, and NOT
   * `useTerminal().write`, which paints the local canvas and sends nothing.
   *
   * Getting that backwards is the worst outcome this file has available -- the
   * reply appears in the terminal, character for character, looking exactly
   * like it worked, and the pane never receives it. No test in vitest can tell
   * the two apart, because the markup is identical. The guard is that the hook's
   * `write` is bound as `paint` below, so there is no local `write` to reach for.
   */
  send(bytes: string | Uint8Array): boolean
  /** Pop the pane's copy-mode layer. See internal/front/ws.go's "end-mode". */
  endMode(pane: string): boolean
  /**
   * The app is about to resize the terminal on purpose. See
   * `TerminalSession.noteLayoutChange`: without it the reply box's own toggle
   * is swallowed by the suppression the same toggle arms.
   */
  noteLayoutChange(): void
  focus(): void
  /** Reconnect immediately, ignoring the backoff. */
  retry(): void
}

export interface TerminalProps {
  /**
   * The tmux session this tab groups onto, as an *address*: a `$N` id, or a
   * name when `?session=` was typed by hand. It is what `/ws?session=` carries,
   * what the presence probe asks about, and what the remembered pane is filed
   * under -- never a `session_group` key, which tmux freezes at the group's
   * pre-rename name and which addresses nothing after a rename.
   */
  session: string
  /**
   * What to call that session when telling the user it is gone. Defaults to
   * `session`, which is right while the two coincide and wrong once the address
   * is an id: `Session "$4" is gone` names nothing a person can find in the
   * sidebar.
   */
  label?: string
  /** Overrides the derived WebSocket url; for stories and tests. */
  url?: string
  className?: string
  /** Connection state, for the header dot and toasts. */
  onStatusChange?: (status: TerminalStatus) => void
  ref?: Ref<TerminalHandle>
}

const INITIAL_STATUS: TerminalStatus = {
  phase: 'connecting',
  attempt: 0,
  retryDelayMs: 0,
  pane: null,
  inputDropped: false,
  checking: false,
}

/**
 * `document.fonts`, where there is one. A server render has no `document` at
 * all, and jsdom has a `document` without the font loading API; both answer
 * "nothing to wait for".
 */
function fontLoader(): FontLoader | undefined {
  if (typeof document === 'undefined') return undefined
  const fonts: FontLoader | undefined = document.fonts
  return typeof fonts?.load === 'function' ? fonts : undefined
}

/**
 * Whether the grid may be measured yet.
 *
 * `WTerm` measures the cell from a hidden `W` as it mounts and then only when
 * its own box resizes, so a face that swaps in afterwards leaves tmux sized to
 * the *fallback* cell until something else resizes the pane -- on a phone,
 * until it is rotated. The wait is what makes the first measurement the right
 * one, and `monoFontReady` bounds it: every outcome, including a font that
 * never came, ends in `true`.
 */
function useMonoFontReady(): boolean {
  const [ready, setReady] = useState(() => !fontLoader())
  useEffect(() => {
    if (ready) return
    let live = true
    void monoFontReady(fontLoader()).then((outcome) => {
      if (!live) return
      if (outcome === 'timeout' || outcome === 'failed') {
        // Worth saying out loud: the grid is about to be measured in whatever
        // the device has, which is the misalignment this wait exists to avoid.
        console.warn(`tmux-web: monospaced font ${outcome}; the terminal grid may not line up`)
      }
      setReady(true)
    })
    return () => {
      live = false
    }
  }, [ready])
  return ready
}

/**
 * The terminal, once it can be measured in the font it will be drawn in.
 *
 * Nothing starts before then -- not the socket either. An attach that opened
 * first would paint tmux's first screen into a terminal sized by the fallback
 * cell, which is the same wrong size the wait exists to prevent, and would also
 * have to put those bytes somewhere while there is no canvas.
 */
export function Terminal(props: TerminalProps) {
  const ready = useMonoFontReady()
  // The same box, so nothing below it moves when the terminal arrives.
  if (!ready) {
    return <div className={`relative h-full w-full overflow-hidden ${props.className ?? ''}`} />
  }
  return <TerminalBody {...props} />
}

/**
 * Make `@wterm/dom` measure its cell again, by changing the one thing it
 * watches: the size of its box.
 *
 * A font size is not a box. `_measureCharSize` runs at init and then only once
 * per `ResizeObserver` delivery, and the observer watches the element's content
 * box -- so raising `--term-font-size` leaves the cell measured at the old size
 * and tmux told the old column count, with the text drawn at the new one. One
 * pixel of padding is the smallest change that is a box change.
 *
 * **The 1px is held for a whole frame, and taken off in the one after.** This
 * is the part that is easy to get wrong, and it was wrong first: a
 * `ResizeObserver` is broadcast *after* every animation-frame callback of the
 * same frame, so a padding reverted in the next frame's callback is reverted
 * before the observer has ever seen it -- net zero change, no notification, no
 * re-measure. MEASURED in Chromium with exactly that bug: the font reached the
 * element (`--term-font-size: 20px`, 24px rows, a 12px cell in a 1320px box =
 * 110 columns) and tmux stayed at 165. So the shrink gets a frame of its own to
 * be observed in, and the restore gets the next one.
 *
 * Two deliveries means two local grid resizes, which `RESIZE_DEBOUNCE_MS`
 * collapses into one `resize` on the wire.
 *
 * **The arming goes on before the box moves at all**, and that is not where it
 * started either. `@wterm/dom` calls `onResize` only when the column or row
 * count actually changed, and a font size moves both -- so the delivery that
 * fires is the one for the *shrunk* box, and by the time the padding is back
 * the counts usually match what it already has and nothing is delivered. A
 * `noteLayoutChange` armed after the restore is therefore spent on a resize
 * that never comes, and left standing for the whole of
 * `LAYOUT_CHANGE_GRACE_MS`: a second in which the next resize -- a phone's
 * keyboard rising -- would be pushed to a window the owner's own client is
 * attached to, which is the failure suppression exists to prevent.
 *
 * Armed here, the shrink's delivery spends it, so the new size reaches tmux
 * even if something in the dialog has the caret. If the restore does deliver
 * as well (the 1px crossed a cell boundary) it is unarmed, and under
 * suppression it is still *recorded* -- `noteResize` records before it skips --
 * so lifting suppression sends the restored count rather than the shrunk one.
 *
 * Exported for its tests: what it does is four assertions, and none of them is
 * reachable through the component.
 */
export function nudgeRemeasure(
  host: HTMLElement | null,
  session: { noteLayoutChange(): void } | null,
  raf: (cb: () => void) => void = defaultRaf,
): void {
  if (!host) return
  session?.noteLayoutChange()
  host.style.paddingRight = '1px'
  raf(() => {
    raf(() => {
      host.style.paddingRight = ''
    })
  })
}

/** `requestAnimationFrame` where there is one; a timer under a test runner. */
function defaultRaf(cb: () => void): void {
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(cb)
  else setTimeout(cb, 16)
}

function TerminalBody({ session, label, url, className, onStatusChange, ref }: TerminalProps) {
  // `write` is bound as `paint`, and the rename is the guard: this hook's
  // `write` puts characters on the local canvas and sends nothing, while
  // `TerminalSession.write` is the socket. Under their real names the two are
  // one keystroke apart and the wrong one looks like it worked. Nothing in this
  // component may now be handed a function called `write` by accident.
  const { ref: termRef, write: paint, focus } = useTerminal()
  const [status, setStatus] = useState<TerminalStatus>(INITIAL_STATUS)

  const sessionRef = useRef<TerminalSession | null>(null)
  // Kept in a ref so that a parent passing an inline callback does not tear
  // down the socket on every render. Written in an effect rather than during
  // render, which is where React allows a ref to be touched.
  const statusCallback = useRef(onStatusChange)
  useEffect(() => {
    statusCallback.current = onStatusChange
  })

  // wterm reports its size once it has laid out, which can be before or after
  // the effect below runs. Kept here so a size measured first is not lost.
  const size = useRef<{ cols: number; rows: number } | null>(null)

  // Ctrl/Cmd/Shift+click opens a link. Installed on the wrapper rather than on
  // wterm's own element so it survives wterm re-rendering rows, and in the
  // capture phase so it settles the click before wterm turns it into a tmux
  // mouse report. A plain click is untouched and still reaches tmux.
  const hostRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const el = hostRef.current
    return el ? installLinkOpener(el) : undefined
  }, [])

  // A vertical swipe scrolls the pane. On a phone this is the only way into the
  // scrollback: @wterm/dom registers no touch listener at all, so a swipe used
  // to change nothing -- measured, with real touch events, against a wheel
  // event that entered copy-mode immediately. See lib/touchScroll.ts.
  useEffect(() => {
    const el = hostRef.current
    // The gain comes through a getter, not a dep: these listeners are installed
    // once and must survive the attached pane changing regime mid-gesture. What
    // decides the number is `scrollGain.ts`, from what `App` reports.
    return el ? installSwipeScroll(el, getLinesPerNotch) : undefined
  }, [])

  const socketUrl = url ?? terminalUrl(session)

  // One socket per (session, url). Note that React's StrictMode runs this
  // twice in development, so a dev tab briefly creates two throwaway tmux
  // sessions -- the first is closed by the cleanup below and collected by
  // destroy-unattached. Production mounts once.
  useEffect(() => {
    const term = new TerminalSession({
      url: socketUrl,
      session,
      paneKey: paneStorageKey(session),
      onData: paint,
      // tmux already sends the selection here on every copy; it was being
      // thrown away because @wterm/dom has no OSC hook. The write has no user
      // gesture behind it, so a refusal is an expected outcome and the answer
      // is a button -- a tap on it IS one. Success is silent on purpose: the
      // gesture that causes it is a mouse drag.
      onClipboard: (text) => {
        void writeTerminalClipboard(text).then((failure) => {
          if (!failure) return
          toast.error('Could not copy the selection', {
            description: failure.reason,
            action: { label: 'Copy', onClick: () => void writeTerminalClipboard(text) },
          })
        })
      },
      // What the connection lost and this tab would not retype for you. The
      // toast is deliberately persistent and deliberately shows the text: it
      // is the user's own sentence, it is nowhere else now, and a toast that
      // faded after four seconds would be the same loss with extra steps.
      onLostInput: (text) => {
        // "May": the ack can be what was lost, and then the text did arrive.
        toast.warning('This may not have reached tmux', {
          description: visibleInput(text),
          duration: Infinity,
          closeButton: true,
          action: { label: 'Copy', onClick: () => void writeTerminalClipboard(text) },
        })
      },
      onStatus: (next) => {
        setStatus(next)
        statusCallback.current?.(next)
      },
      // A getter, not the element: React assigns refs before it runs effects,
      // so this would usually read the same node either way -- but a null
      // captured here once, on a mount where it had not been assigned yet,
      // would make every click into the terminal look like a click into the
      // reply box, for the life of the session.
      host: () => hostRef.current,
    })
    sessionRef.current = term
    if (size.current) term.noteResize(size.current.cols, size.current.rows)
    term.start()
    return () => {
      term.stop()
      sessionRef.current = null
    }
  }, [session, socketUrl, paint])

  useImperativeHandle(
    ref,
    () => ({
      select: (pane: string) => sessionRef.current?.select(pane) ?? false,
      copyMode: (pane?: string) => sessionRef.current?.copyMode(pane) ?? false,
      // The transport, deliberately: `sessionRef.current.write`, never `paint`.
      send: (bytes: string | Uint8Array) => sessionRef.current?.write(bytes) ?? false,
      endMode: (pane: string) => sessionRef.current?.endMode(pane) ?? false,
      noteLayoutChange: () => sessionRef.current?.noteLayoutChange(),
      focus,
      retry: () => sessionRef.current?.retryNow(),
    }),
    [focus],
  )

  // Stable, and always installed: wterm's own `onData` wiring is torn out when
  // the prop goes undefined, so gating input by removing the handler would
  // leave keystrokes with nowhere to be noticed. They are refused one layer in,
  // by TerminalSession.write, which is what makes the pill below appear.
  const handleData = useCallback((data: string) => {
    sessionRef.current?.write(withCtrl(data))
  }, [])

  const handleResize = useCallback((cols: number, rows: number) => {
    size.current = { cols, rows }
    sessionRef.current?.noteResize(cols, rows)
    // `cols` here is wterm's own count, before the clamp -- this callback is
    // the only place both halves of the number exist, so it is the only place
    // that can say whether the clamp is biting. The dialog reports the pair
    // that was recorded, not the frame that was sent: a send is debounced,
    // held under suppression, and dropped outright with the socket down.
    reportTerminalGrid({
      cols: Math.min(cols, GRID_MAX_COLS),
      rows,
      capped: cols > GRID_MAX_COLS,
    })
  }, [])

  // No terminal is attached any more, so the dialog says that rather than
  // leaving the last size of a pane that is gone on screen.
  useEffect(() => () => reportTerminalGrid(null), [])

  const { fontSize, theme } = useTerminalSettings()
  // The interface's own light/dark, which is what `Follow interface` follows.
  const { resolvedTheme } = useTheme()

  // Every size change but the first. The mount already measured in the right
  // font, and a nudge there would buy a second resize frame for nothing.
  const measured = useRef(false)
  useEffect(() => {
    if (!measured.current) {
      measured.current = true
      return
    }
    nudgeRemeasure(hostRef.current, sessionRef.current)
  }, [fontSize])

  // The theme class is put on by hand, and `theme` is never passed. React
  // rewrites `className` whole when its string changes, and wterm keeps its own
  // classes on the same element: a theme change took `focused` off a terminal
  // that still had focus, and nothing puts it back until a real blur.
  const wtermTheme = wtermThemeFor(theme, resolvedTheme)
  useLayoutEffect(() => {
    const el = hostRef.current?.querySelector('.wterm')
    if (!el || !wtermTheme) return
    el.classList.add(`theme-${wtermTheme}`)
    return () => el.classList.remove(`theme-${wtermTheme}`)
  }, [wtermTheme])

  const live = status.phase === 'ready'

  // wterm takes the focus as it starts. On a touch screen that raises no
  // keyboard, having come from no tap, and the page would think one is up.
  const handleReady = useCallback((wt: { element: HTMLElement }) => {
    const at = document.activeElement
    if (touchOnly() && at instanceof HTMLElement && wt.element.contains(at)) at.blur()
  }, [])

  // Focus once, when the terminal first goes live. Not on every reconnect: the
  // wterm instance and its DOM survive a dropped socket, so focus was never
  // lost, and stealing it back would yank the caret out of the command palette
  // of a user who opened it while the connection was flapping.
  const focused = useRef(false)
  useEffect(() => {
    if (live && !focused.current) {
      focused.current = true
      if (!touchOnly()) focus()
    }
  }, [live, focus])

  return (
    <div
      ref={hostRef}
      className={`relative h-full w-full overflow-hidden ${className ?? ''}`}
    >
      <div className={`h-full w-full transition-opacity ${live ? '' : 'opacity-60'}`}>
        <WTermView
          ref={termRef}
          autoResize
          cursorBlink
          onData={handleData}
          onResize={handleResize}
          onReady={handleReady}
          // Constant, for the reason given at `wtermTheme`.
          className="h-full w-full"
          // Inline, not in a stylesheet: @wterm/dom defines --term-font-family on
          // `.wterm` itself, so a rule of ours would have to out-specify it and
          // win the import order of a stylesheet pulled in from a module. An
          // inline custom property is beyond both arguments.
          // The row height travels with the font size and is never set alone:
          // @wterm/dom draws a row as a hard pixel box that does not follow the
          // font, so a size raised by itself is text clipped by its own row.
          //
          // The padding is here for the same reason the font family is, and it is
          // not a custom property: `@wterm/dom/src/terminal.css` sets
          // `.wterm { padding: 12px }`, so beating it from a stylesheet of ours
          // would mean out-specifying a selector AND winning the import order of
          // a sheet pulled in from a module. Inline is beyond both arguments.
          //
          // 1px rather than 0 because it is the terminal's own border box that
          // the grid is measured inside, and a hair of it is what keeps a glyph
          // off the very edge; wterm subtracts whatever is here before it works
          // out the columns, so the grid simply gets the 11px back on each side.
          // The owner asked for this after a few days of use: the frame was the
          // page's background colour around something that draws its own, and on
          // a phone 24px of width is a column and a half.
          style={
            {
              '--term-font-family': TERM_FONT_STACK,
              '--term-font-size': `${fontSize}px`,
              '--term-row-height': `${rowHeightFor(fontSize)}px`,
              padding: '1px',
            } as CSSProperties
          }
        />
      </div>
      <ConnectionPill
        status={status}
        session={label ?? session}
        onRetry={() => sessionRef.current?.retryNow()}
      />
    </div>
  )
}

/**
 * The whole of the disconnected UI: a pill in the corner, never a modal.
 *
 * A dialog over a terminal hides the very output the user is waiting on, and
 * this app's failure mode -- a phone changing networks -- resolves itself in a
 * second or two. But saying nothing is worse: keystrokes typed while the socket
 * is down are gone, and a terminal that silently ignores typing is
 * indistinguishable from an agent that hung. So the pill states the phase, the
 * dimmed terminal makes "not live" visible without reading it, and typing into
 * a dead socket escalates the wording rather than opening anything.
 *
 * Exported only so its copy can be rendered and asserted. What this says is the
 * whole of what the user is told when a session they killed cannot come back,
 * and it is not reachable from `TerminalSession`'s tests.
 */
export function ConnectionPill({
  status,
  session,
  onRetry,
}: {
  status: TerminalStatus
  /** What to call the session in the "gone" copy: a name, not an address. */
  session: string
  onRetry: () => void
}) {
  const { phase, attempt, inputDropped, checking } = status
  if (phase === 'closed' || (phase === 'ready' && !inputDropped && !checking)) return null

  let text: string
  let action: string | null = null
  switch (phase) {
    case 'connecting':
      text = 'Connecting…'
      break
    case 'reconnecting':
      text = inputDropped
        ? `Reconnecting (${attempt}) — typing is not being sent`
        : `Reconnecting (${attempt})…`
      action = 'Retry now'
      break
    case 'ended':
      text = 'Session ended'
      action = 'New session'
      break
    case 'gone':
      // Names the session, because the sidebar is right there and the next
      // thing to do is pick a different one from it. "Try again" stays because
      // a tmux session name can be reused: if the owner recreates it, one
      // click is the whole recovery.
      text = `Session "${session}" is gone — pick another in the sidebar`
      action = 'Try again'
      break
    default:
      // Not "lost": it may well answer, and what was typed may have arrived.
      text = inputDropped
        ? 'Connection is failing — some keystrokes were dropped'
        : 'No answer — checking the connection…'
      break
  }

  return (
    <div
      role="status"
      aria-live="polite"
      className="bg-background/90 text-foreground absolute top-[calc(0.5rem+var(--slid,0px))] right-2 z-10 flex items-center gap-2 rounded-md border px-3 py-1.5 text-xs shadow-sm backdrop-blur"
    >
      <span
        className={`size-2 rounded-full ${phase === 'ended' || phase === 'gone' ? 'bg-muted-foreground' : 'bg-destructive animate-pulse'}`}
        aria-hidden
      />
      <span>{text}</span>
      {action && (
        <button
          type="button"
          onClick={onRetry}
          className="hover:bg-accent hover:text-accent-foreground rounded border px-2 py-0.5 font-medium"
        >
          {action}
        </button>
      )}
    </div>
  )
}

export default Terminal
