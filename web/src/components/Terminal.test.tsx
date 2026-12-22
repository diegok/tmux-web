import { renderToStaticMarkup } from 'react-dom/server'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { FRAME_CONTROL, FRAME_DATA, UNACKED_LIMIT_BYTES } from '@/lib/transport'
import { SNAPSHOT_URL } from '@/lib/useSnapshot'
import type { SnapshotRow } from '@/lib/useSnapshot'

import {
  BACKOFF_BASE_MS,
  BACKOFF_MAX_MS,
  ConnectionPill,
  GRID_MAX_COLS,
  LAYOUT_CHANGE_GRACE_MS,
  ORPHAN_WAIT_MS,
  RESIZE_DEBOUNCE_MS,
  SESSION_PROBE_TIMEOUT_MS,
  TerminalSession,
  backoffDelay,
  isPaneId,
  nudgeRemeasure,
  paneStorageKey,
  probeSession,
  shouldReconnect,
  snapshotHasSession,
  suppressesResize,
  terminalUrl,
  visibleInput,
} from './Terminal'
import type { PaneStorage, SessionPresence, TerminalStatus } from './Terminal'

// What is tested here is TerminalSession: the socket lifecycle, the ordering
// rule that a keystroke can never overtake the select that positions the new
// session, the resize debounce, and the backoff. It runs against the *real*
// Transport with a stubbed WebSocket, so the assertions are on actual wire
// frames rather than on a mock of our own protocol.
//
// The React wrapper is deliberately not rendered. It has no logic beyond
// forwarding wterm's props into this class, and a jsdom test of it could only
// assert that React rendered -- while the thing that would actually break (does
// a real terminal resize, reconnect and land on the right pane?) is what Task
// 23 drives through Playwright against a real tmux.

class MockWebSocket {
  static instances: MockWebSocket[] = []

  static reset() {
    MockWebSocket.instances = []
  }

  static get last(): MockWebSocket {
    const ws = MockWebSocket.instances.at(-1)
    if (!ws) throw new Error('no WebSocket was constructed')
    return ws
  }

  readonly url: string
  binaryType = 'blob'
  readyState = 0
  readonly sent: Uint8Array[] = []
  closedWith: { code: number; reason: string } | null = null

  onopen: (() => void) | null = null
  onmessage: ((event: MessageEvent) => void) | null = null
  onclose: ((event: CloseEvent) => void) | null = null
  onerror: ((event: Event) => void) | null = null

  constructor(url: string) {
    this.url = url
    MockWebSocket.instances.push(this)
  }

  send(data: Uint8Array) {
    // A browser throws here rather than buffering, which is what turns a
    // missing `connected` guard into a visible failure instead of a silent one.
    if (this.readyState === 0) throw new Error('InvalidStateError: still CONNECTING')
    if (this.readyState !== 1) return
    this.sent.push(new Uint8Array(data))
  }

  close(code = 1000, reason = '') {
    this.closedWith = { code, reason }
    this.readyState = 2
  }

  open() {
    this.readyState = 1
    this.onopen?.()
  }

  receive(frame: Uint8Array) {
    const buf = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength)
    this.onmessage?.({ data: buf } as MessageEvent)
  }

  emitClose(code = 1006, reason = '', wasClean = false) {
    this.readyState = 3
    this.onclose?.({ code, reason, wasClean } as CloseEvent)
  }
}

/** One sent frame, decoded far enough to assert on. */
interface SentFrame {
  kind: number
  text: string
  json: Record<string, unknown> | null
}

function frames(ws: MockWebSocket): SentFrame[] {
  return ws.sent.map((f) => {
    const text = new TextDecoder().decode(f.subarray(1))
    let json: Record<string, unknown> | null = null
    if (f[0] === FRAME_CONTROL) json = JSON.parse(text)
    return { kind: f[0], text, json }
  })
}

const controls = (ws: MockWebSocket) => frames(ws).filter((f) => f.kind === FRAME_CONTROL)

/**
 * Deliver a control frame from the server, as the daemon frames one.
 *
 * Built here from the raw bytes rather than from a helper the production code
 * shares, so that the JSON on the wire is what this suite asserts against and
 * not a shape both sides agree on by construction. `internal/front/ws_test.go`
 * pins the same two strings from the other end.
 */
function serverControl(ws: MockWebSocket, json: unknown): void {
  const body = new TextEncoder().encode(JSON.stringify(json))
  const frame = new Uint8Array(body.length + 1)
  frame[0] = FRAME_CONTROL
  frame.set(body, 1)
  ws.receive(frame)
}
const data = (ws: MockWebSocket) => frames(ws).filter((f) => f.kind === FRAME_DATA)
const types = (ws: MockWebSocket) => controls(ws).map((f) => f.json?.type)

function memoryStorage(seed: Record<string, string> = {}): PaneStorage & { map: Map<string, string> } {
  const map = new Map(Object.entries(seed))
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => void map.set(k, v),
    removeItem: (k) => void map.delete(k),
  }
}

/**
 * Drain the microtask queue.
 *
 * The probe's result reaches the session through `.catch().then()`, which is
 * two hops past the resolve; a handful of turns is plenty and, unlike a timer,
 * is unaffected by `vi.useFakeTimers`.
 */
async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

/**
 * A presence probe whose answers the test controls.
 *
 * Deliberately never auto-resolving: every existing test in this file runs with
 * an unanswered probe, which is exactly the "the daemon has not said anything
 * yet" case, and proves the reconnect behaviour they pin does not depend on one.
 */
function makeProbe() {
  interface Deferred {
    resolve: (p: SessionPresence) => void
    reject: (e: Error) => void
  }
  const pending: Deferred[] = []
  let calls = 0
  const take = (): Deferred => {
    const next = pending.shift()
    if (!next) throw new Error('no probe is outstanding')
    return next
  }
  return {
    probe: () => {
      calls++
      return new Promise<SessionPresence>((resolve, reject) => pending.push({ resolve, reject }))
    },
    get calls() {
      return calls
    },
    get outstanding() {
      return pending.length
    },
    /** Answer the oldest outstanding probe and let the session react. */
    async answer(presence: SessionPresence) {
      take().resolve(presence)
      await flush()
    },
    /** Reject it instead, as an injected probe with a bug would. */
    async fail() {
      take().reject(new Error('boom'))
      await flush()
    },
  }
}

function makeSession(
  opts: {
    storage?: PaneStorage | null
    onStatus?: (s: TerminalStatus) => void
    probe?: () => Promise<SessionPresence>
    now?: () => number
    host?: () => { contains(node: unknown): boolean } | null
    onData?: (bytes: Uint8Array) => void
  } = {},
) {
  const statuses: TerminalStatus[] = []
  const received: Uint8Array[] = []
  const clipboard: string[] = []
  const lost: string[] = []
  const storage = opts.storage === undefined ? memoryStorage() : opts.storage
  const probe = makeProbe()
  const term = new TerminalSession({
    url: 'ws://localhost/ws?session=work',
    session: 'work',
    paneKey: paneStorageKey('work'),
    onData: (bytes) => {
      received.push(bytes)
      opts.onData?.(bytes)
    },
    onClipboard: (text) => void clipboard.push(text),
    onLostInput: (text) => void lost.push(text),
    onStatus: (s) => {
      statuses.push(s)
      opts.onStatus?.(s)
    },
    storage,
    // Neutral jitter, so delays are exactly the exponential schedule.
    random: () => 0.5,
    // Undefined leaves the session on Date.now, which is what almost every
    // test here wants; the wake tests hand in a clock they can step by hand.
    now: opts.now,
    probe: opts.probe ?? probe.probe,
    host: opts.host,
  })
  return { term, statuses, received, storage, probe, clipboard, lost }
}

/**
 * Deliver PTY bytes from the server, framed as the daemon frames them.
 *
 * Built from the raw bytes for the reason `serverControl` is: the prefix byte
 * is a cross-language contract, and a helper shared with the production code
 * would make both sides agree by construction.
 */
function serverData(ws: MockWebSocket, bytes: Uint8Array): void {
  const frame = new Uint8Array(bytes.length + 1)
  frame[0] = FRAME_DATA
  frame.set(bytes, 1)
  ws.receive(frame)
}

/** An OSC 52 clipboard sequence carrying text, as tmux emits one. */
function osc52(text: string): Uint8Array {
  let binary = ''
  for (const byte of new TextEncoder().encode(text)) binary += String.fromCharCode(byte)
  return new TextEncoder().encode(`\x1b]52;c;${btoa(binary)}\x1b\\`)
}

/** A snapshot row, with only the fields this file cares about spelled out. */
function row(over: Partial<SnapshotRow> & Pick<SnapshotRow, 'sessionName'>): SnapshotRow {
  return {
    // Defaults to the session name, as tmux does for an ungrouped session.
    groupKey: over.sessionName,
    sessionId: '$1',
    paneId: '%1',
    paneIndex: 0,
    appOwned: false,
    label: '',
    // `@N`, derived from the index so that a fixture varying `windowIndex`
    // still describes two *different* windows -- the tree keys on the id.
    windowId: `@${over.windowIndex ?? 0}`,
    windowIndex: 0,
    windowName: 'w',
    paneActive: true,
    command: 'zsh',
    title: 't',
    // No mode: where most panes are, and what the copy-mode control offers
    // to enter from.
    paneMode: '',
    alternateOn: false,
    mouseAnyFlag: false,
    // The pane's working directory, as of the poll; nothing renders it yet.
    path: '/srv/work',
    // Not in a work tree, which is what "" means. Nothing renders it yet.
    branch: '',
    // A shell: the daemon computes no state for it, and "" is not a state.
    agentState: '',
    finishedAt: 0,
    // Nothing reported for this pane and nothing decided its state: "" in
    // both, which is where every pane that is not an agent sits.
    activity: '',
    stateSource: '',
    // Present as a key and undefined as a value: `question` is omitempty on the
    // Go side and the wire contract compares keys.
    question: undefined,
    ...over,
  }
}

/** A `fetch` that answers `/api/snapshot` with this body. */
function snapshotFetch(body: unknown, status = 200) {
  const calls: string[] = []
  const fetchImpl = (url: string) => {
    calls.push(url)
    return Promise.resolve({
      ok: status >= 200 && status < 300,
      status,
      json: () => Promise.resolve(body),
    } as Response)
  }
  return { fetchImpl, calls }
}

beforeEach(() => {
  MockWebSocket.reset()
  vi.stubGlobal('WebSocket', MockWebSocket)
  vi.useFakeTimers()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('pure helpers', () => {
  it('builds a same-origin ws url, upgrading to wss on https', () => {
    expect(terminalUrl('work', { protocol: 'http:', host: 'localhost:7000' })).toBe(
      'ws://localhost:7000/ws?session=work',
    )
    expect(terminalUrl('work', { protocol: 'https:', host: 'tmux.example.com' })).toBe(
      'wss://tmux.example.com/ws?session=work',
    )
  })

  it('escapes the session name into the query', () => {
    expect(terminalUrl('a b&c', { protocol: 'http:', host: 'h' })).toBe(
      'ws://h/ws?session=a%20b%26c',
    )
  })

  it('accepts only tmux pane ids', () => {
    expect(isPaneId('%3')).toBe(true)
    expect(isPaneId('%12')).toBe(true)
    // Each of these exits 0 in tmux and moves the pane the *user* is in.
    expect(isPaneId('work')).toBe(false)
    expect(isPaneId('%')).toBe(false)
    expect(isPaneId('%3a')).toBe(false)
    expect(isPaneId('work:1.0')).toBe(false)
    expect(isPaneId('')).toBe(false)
  })

  it('backs off exponentially, capped', () => {
    const half = () => 0.5 // no jitter
    expect([0, 1, 2, 3, 4, 5, 6, 20].map((n) => backoffDelay(n, half))).toEqual([
      500, 1000, 2000, 4000, 8000, 15000, 15000, 15000,
    ])
  })

  it('keeps every jittered delay inside the bounds', () => {
    for (const r of [0, 0.001, 0.25, 0.5, 0.75, 0.999]) {
      for (const attempt of [0, 1, 2, 3, 4, 5, 9]) {
        const d = backoffDelay(attempt, () => r)
        expect(d).toBeGreaterThanOrEqual(BACKOFF_BASE_MS)
        expect(d).toBeLessThanOrEqual(BACKOFF_MAX_MS)
      }
    }
    // Jitter actually moves the number, or the constant is dead code.
    expect(backoffDelay(2, () => 0.1)).not.toBe(backoffDelay(2, () => 0.9))
  })

  it('reconnects from every close but the daemon deliberate 1000', () => {
    const close = (code: number, reason = '', wasClean = false) => ({ code, reason, wasClean })
    // wsWriteLoop: the PTY reached EOF, the session is over.
    expect(shouldReconnect(close(1000, 'session ended', true))).toBe(false)
    expect(shouldReconnect(close(1006))).toBe(true)
    expect(shouldReconnect(close(1001, 'going away', true))).toBe(true)
    expect(shouldReconnect(close(1005))).toBe(true)
    expect(shouldReconnect(close(1003, 'malformed frame', true))).toBe(true)
    // wsWriteLoop again: a tab that fell behind far enough that the bridge
    // closed its session. tmux is alive, so this one MUST reconnect -- it is
    // the case that used to arrive as 1000 and leave the owner pressing "New
    // session" with his session working. Pinned here because the code is a
    // cross-language contract: internal/front/ws.go picks it, this decides
    // what it means.
    expect(shouldReconnect(close(1013, 'tab fell behind', true))).toBe(true)
  })
})

describe('connecting', () => {
  it('is not ready until the socket opens, and drops what is typed meanwhile', () => {
    const { term, statuses } = makeSession()
    term.start()
    expect(term.status.phase).toBe('connecting')

    expect(term.write('ls\n')).toBe(false)
    expect(term.status.inputDropped).toBe(true)
    expect(statuses.at(-1)?.inputDropped).toBe(true)

    MockWebSocket.last.open()
    expect(term.status.phase).toBe('ready')
    // The crux: nothing typed at a socket that was not ready is replayed.
    expect(data(MockWebSocket.last)).toEqual([])
    expect(term.status.inputDropped).toBe(false)
  })

  it('refuses input on a socket that is open but not yet positioned', () => {
    // Deliberately stricter than "the socket would take it". This state is not
    // reachable through a browser WebSocket, which flips readyState and fires
    // `open` in one task -- it is forced here to pin the gate on *ready*
    // rather than on writability, because "writable" is true a moment before
    // the select that decides which pane those bytes land in.
    const { term } = makeSession()
    term.start()
    const ws = MockWebSocket.last
    ws.readyState = 1
    expect(term.write('ls\n')).toBe(false)
    expect(data(ws)).toEqual([])
    ws.open()
    expect(data(ws)).toEqual([])
  })

  it('sends keystrokes once ready', () => {
    const { term } = makeSession()
    term.start()
    MockWebSocket.last.open()
    expect(term.write('ls\n')).toBe(true)
    expect(data(MockWebSocket.last).map((f) => f.text)).toEqual(['ls\n'])
  })

  it('hands PTY bytes to the terminal', () => {
    const { term, received } = makeSession()
    term.start()
    const ws = MockWebSocket.last
    ws.open()
    ws.receive(new Uint8Array([FRAME_DATA, 0x68, 0x69]))
    expect(received.map((b) => new TextDecoder().decode(b))).toEqual(['hi'])
  })
})

describe('resize', () => {
  it('sends one frame per burst, with the last size, after the debounce', () => {
    const { term } = makeSession()
    term.start()
    const ws = MockWebSocket.last
    ws.open()

    for (const cols of [80, 90, 100, 110]) term.noteResize(cols, 24)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS - 1)
    // tmux sizes a window to its most recently active client: an intermediate
    // size sent here would yank the user's own local attach mid-drag. The
    // `where` is the one control message an open always sends -- see the
    // "where am I" block below -- and is asserted here rather than filtered out
    // so that these tests stay a statement about the whole wire.
    expect(types(ws)).toEqual(['where'])

    vi.advanceTimersByTime(1)
    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'where' },
      { type: 'resize', cols: 110, rows: 24 },
    ])
  })

  it('does not repeat a size the socket already has', () => {
    const { term } = makeSession()
    term.start()
    const ws = MockWebSocket.last
    ws.open()

    term.noteResize(100, 40)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
    term.noteResize(100, 40)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
    // The `where` every open sends, plus one resize.
    expect(types(ws)).toEqual(['where', 'resize'])

    term.noteResize(101, 40)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
    expect(types(ws)).toEqual(['where', 'resize', 'resize'])
  })

  it('never tells tmux a width the grid cannot draw', () => {
    // @wterm/core's WASM grid is GRID_MAX_COLS wide and @wterm/dom reports the
    // column count it derived from its own box, so on a wide screen it reports
    // more columns than it can hold. Measured: at 285 columns the renderer drew
    // 256 of them while tmux had been told 285 -- so a status line was cut, a
    // redraw across the edge flickered, and the wrap column was off-screen.
    const { term } = makeSession()
    term.start()
    const ws = MockWebSocket.last
    ws.open()

    term.noteResize(GRID_MAX_COLS + 29, 50)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'where' },
      { type: 'resize', cols: GRID_MAX_COLS, rows: 50 },
    ])

    // And the clamped size is the size on record: a wider report after it is
    // the same size once clamped, so nothing goes out at all.
    term.noteResize(GRID_MAX_COLS + 1, 50)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
    expect(types(ws)).toEqual(['where', 'resize'])
  })

  it('ignores a zero size, which is a terminal that has not laid out', () => {
    const { term } = makeSession()
    term.start()
    const ws = MockWebSocket.last
    ws.open()
    term.noteResize(0, 0)
    term.noteResize(80, 0)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
    expect(types(ws)).toEqual(['where'])
  })

  it('does not let a zero size overwrite the last real one', () => {
    const { term } = makeSession()
    term.start()
    const first = MockWebSocket.last
    first.open()
    term.noteResize(120, 50)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

    // wterm reports 0x0 while the container is detached -- which is exactly
    // what happens around a re-layout. Taking it would leave the pane at the
    // server's initial 80x24 after the next reconnect.
    term.noteResize(0, 0)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

    first.emitClose(1006)
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    const second = MockWebSocket.last
    second.open()
    expect(controls(second).map((f) => f.json)).toEqual([
      { type: 'resize', cols: 120, rows: 50 },
      { type: 'where' },
    ])
  })

  it('re-sends the size on a new socket, which attaches at 80x24', () => {
    const { term } = makeSession()
    term.start()
    const first = MockWebSocket.last
    first.open()
    term.noteResize(120, 50)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
    expect(controls(first).map((f) => f.json)).toEqual([
      { type: 'where' },
      { type: 'resize', cols: 120, rows: 50 },
    ])

    first.emitClose(1006)
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    const second = MockWebSocket.last
    expect(second).not.toBe(first)
    second.open()
    // The resize goes out from `#opened` here, so it precedes the `where`.
    expect(controls(second).map((f) => f.json)).toEqual([
      { type: 'resize', cols: 120, rows: 50 },
      { type: 'where' },
    ])
  })

  it('re-sends the size chosen while the socket was down', () => {
    // The font size is changed with no socket: the grid gets narrower, and the
    // only record of that is the pair `noteResize` keeps. Nothing can go out
    // until the socket returns, and what goes out then must be the size the
    // user is looking at, not the one from before the change.
    const { term } = makeSession()
    term.start()
    const first = MockWebSocket.last
    first.open()
    term.noteResize(120, 50)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

    first.emitClose(1006)
    term.noteResize(96, 40)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    const second = MockWebSocket.last
    expect(second).not.toBe(first)
    second.open()
    expect(controls(second).map((f) => f.json)).toEqual([
      { type: 'resize', cols: 96, rows: 40 },
      { type: 'where' },
    ])
  })

  it('sends a size measured before the socket opened', () => {
    const { term } = makeSession()
    term.noteResize(90, 30)
    term.start()
    const ws = MockWebSocket.last
    // The debounce fires while the socket is still connecting: the frame is
    // dropped there and has to come back on open, not be lost.
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
    expect(types(ws)).toEqual([])
    ws.open()
    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'resize', cols: 90, rows: 30 },
      { type: 'where' },
    ])
  })
})

/**
 * A stand-in for a focused element: the two members the predicate reads, and
 * nothing else. Plain objects on purpose -- this suite runs under vitest's node
 * environment, where there is no DOM to build one from.
 */
function el(tagName: string, attrs: string[] = []) {
  return { tagName, hasAttribute: (name: string) => attrs.includes(name) }
}

/** The reply box, as the predicate sees it. */
const REPLY_BOX = el('TEXTAREA')

/** A focused control, with the `type` a real input element reports. */
function input(type: string) {
  return { tagName: 'INPUT', type, hasAttribute: () => false }
}

describe('resize suppression', () => {
  it('suppresses on a focused input outside the terminal, and not on one inside it', () => {
    // wterm's own input surface is a focusable element inside the terminal
    // host. The two INPUT rows differ *only* in containment, so this table
    // cannot pass by matching on the tag name alone.
    const inside = el('INPUT')
    const host = { contains: (node: unknown) => node === inside }

    expect(suppressesResize(el('INPUT'), host)).toBe(true)
    expect(suppressesResize(el('TEXTAREA'), host)).toBe(true)
    expect(suppressesResize(el('DIV', ['contenteditable']), host)).toBe(true)

    // The load-bearing row: catching this one would suppress the resize on
    // every ordinary click into the terminal, and never lift.
    expect(suppressesResize(inside, host)).toBe(false)
    expect(suppressesResize(el('BUTTON'), host)).toBe(false)
    expect(suppressesResize(el('BODY'), host)).toBe(false)
    expect(suppressesResize(null, host)).toBe(false)
  })

  it('does not suppress on a control that raises no keyboard', () => {
    // The terminal's settings dialog is a native radio group, and the whole
    // point of this predicate is "a soft keyboard is up and the viewport it
    // shrank is not news for the shared window". A radio, a checkbox or a
    // button raises no keyboard: picking a terminal palette must not hold the
    // next genuine resize -- a rotation, a keyboard -- out of tmux.
    const host = { contains: () => false }
    for (const type of ['radio', 'checkbox', 'button', 'submit', 'reset', 'range', 'color', 'file']) {
      expect(suppressesResize(input(type), host), `${type} suppressed`).toBe(false)
    }
    // And the ones that do raise one still suppress, including an `<input>`
    // with no type at all, which is a text field.
    for (const type of ['text', 'search', 'email', 'password', 'url', 'tel', 'number']) {
      expect(suppressesResize(input(type), host), `${type} did not suppress`).toBe(true)
    }
    expect(suppressesResize(el('INPUT'), host)).toBe(true)
  })

  it('sends no resize while suppressed', () => {
    const { term } = makeSession()
    term.start()
    const ws = MockWebSocket.last
    ws.open()

    // Not true by accident: one resize goes out first, so what follows is a
    // change from a state this test has already seen on the wire.
    term.noteResize(100, 40)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'where' },
      { type: 'resize', cols: 100, rows: 40 },
    ])

    term.noteFocus(REPLY_BOX)
    term.noteResize(100, 20)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS * 10)
    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'where' },
      { type: 'resize', cols: 100, rows: 40 },
    ])
  })

  it('does not suppress on a control inside the terminal host', () => {
    const inside = el('INPUT')
    const { term } = makeSession({ host: () => ({ contains: (node: unknown) => node === inside }) })
    term.start()
    const ws = MockWebSocket.last
    ws.open()

    term.noteFocus(inside)
    term.noteResize(100, 40)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'where' },
      { type: 'resize', cols: 100, rows: 40 },
    ])
  })

  it('sends the CURRENT size once when suppression lifts, not the one it had when suppression began', () => {
    const { term } = makeSession()
    term.start()
    const ws = MockWebSocket.last
    ws.open()

    term.noteResize(100, 40)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

    term.noteFocus(REPLY_BOX)
    term.noteResize(100, 20)
    term.noteResize(100, 18)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

    term.noteFocus(null)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

    // Exactly one frame, carrying the second suppressed size. A version that
    // queued would send two, one that dropped would send none, and one that
    // restored the pre-suppression size would send 100x40 again.
    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'where' },
      { type: 'resize', cols: 100, rows: 40 },
      { type: 'resize', cols: 100, rows: 18 },
    ])
  })

  it('sends nothing on lift when the size did not change while suppressed', () => {
    const { term } = makeSession()
    term.start()
    const ws = MockWebSocket.last
    ws.open()

    term.noteResize(100, 40)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
    term.noteFocus(REPLY_BOX)
    term.noteFocus(null)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'where' },
      { type: 'resize', cols: 100, rows: 40 },
    ])
  })

  it('resizes normally again after the lift', () => {
    const { term } = makeSession()
    term.start()
    const ws = MockWebSocket.last
    ws.open()

    term.noteFocus(REPLY_BOX)
    term.noteFocus(null)
    term.noteResize(90, 30)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'where' },
      { type: 'resize', cols: 90, rows: 30 },
    ])
  })

  it('a reconnect during suppression attaches at the pre-suppression size', () => {
    const { term } = makeSession()
    term.start()
    const first = MockWebSocket.last
    first.open()

    term.noteResize(120, 50)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

    term.noteFocus(REPLY_BOX)
    term.noteResize(120, 30)
    term.noteResize(120, 28)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

    first.emitClose(1006)
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    const second = MockWebSocket.last
    expect(second).not.toBe(first)
    second.open()

    // `#opened` resets the sent size and re-sends, and it does not go through
    // `noteResize`: the size it picks is the one in force before the keyboard
    // opened. Not the shrunk one, which would drag the owner's own terminal to
    // a phone's keyboard-open height, and not nothing, which would leave the
    // attach at the server's 80x24.
    expect(controls(second).map((f) => f.json)).toEqual([
      { type: 'resize', cols: 120, rows: 50 },
      { type: 'where' },
    ])

    term.noteFocus(null)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
    expect(controls(second).map((f) => f.json)).toEqual([
      { type: 'resize', cols: 120, rows: 50 },
      { type: 'where' },
      { type: 'resize', cols: 120, rows: 28 },
    ])
  })

  /**
   * Task 23's ordering problem, and the only genuinely hard thing in it.
   *
   * Suppression exists so a phone's soft keyboard cannot resize a window the
   * owner's laptop is attached to. But the reply box's toggle *also* changes the
   * terminal's size -- on purpose, because the box is a flex sibling now and the
   * terminal gives up the rows -- and the toggle focuses the box, which arms the
   * very suppression that would swallow that resize. React focuses an
   * `autoFocus` element during the commit, before the browser lays out and
   * before `ResizeObserver` fires, so in a real browser the focus arrives
   * *first* and the honest resize arrives into a suppressed session.
   *
   * `noteLayoutChange` is App saying "the next size is one a person asked for".
   * It is one-shot and it expires, which together are what keep it from becoming
   * a hole: the keyboard that rises a moment after the toggle is the *second*
   * resize, and it is held like any other.
   */
  describe('a layout change the user asked for', () => {
    it('sends the toggle s resize even though the box took focus first', () => {
      const { term } = makeSession()
      term.start()
      const ws = MockWebSocket.last
      ws.open()

      term.noteResize(100, 40)
      vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

      // The order a browser produces: App arms, React's autoFocus fires in the
      // commit, and wterm's ResizeObserver reports the shorter terminal after.
      term.noteLayoutChange()
      term.noteFocus(REPLY_BOX)
      term.noteResize(100, 38)
      vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

      expect(
        controls(ws).map((f) => f.json),
        'the toggle shrank the terminal and tmux was never told, so the pane is drawn ' +
          'at rows that are no longer there until something else lifts suppression',
      ).toEqual([
        { type: 'where' },
        { type: 'resize', cols: 100, rows: 40 },
        { type: 'resize', cols: 100, rows: 38 },
      ])
    })

    it('holds the keyboard s resize that follows the toggle s', () => {
      // The distinction, in one test: the same session, the same focused box,
      // two resizes -- and only the first one is the user's. A phone opens the
      // box by tapping the toggle and the keyboard rises a moment later; that
      // second shrink is the one that would drag the owner's terminal down.
      const { term } = makeSession()
      term.start()
      const ws = MockWebSocket.last
      ws.open()

      term.noteResize(100, 40)
      vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

      term.noteLayoutChange()
      term.noteFocus(REPLY_BOX)
      term.noteResize(100, 38)
      vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

      term.noteResize(100, 20)
      vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS * 10)

      expect(
        controls(ws).map((f) => f.json),
        'a keyboard-shrunk size reached tmux: one arming of noteLayoutChange exempted ' +
          'more than the one resize the user asked for',
      ).toEqual([
        { type: 'where' },
        { type: 'resize', cols: 100, rows: 40 },
        { type: 'resize', cols: 100, rows: 38 },
      ])
    })

    it('holds the toggle s own size, so a reconnect attaches at it', () => {
      // The held pair has to move with the exemption. Without that, the socket
      // would come back at the pre-toggle height -- the size the terminal has
      // not been for a while -- and the box would be drawn over rows tmux still
      // thinks are there.
      const { term } = makeSession()
      term.start()
      const first = MockWebSocket.last
      first.open()

      term.noteResize(120, 50)
      vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

      term.noteLayoutChange()
      term.noteFocus(REPLY_BOX)
      term.noteResize(120, 48)
      vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
      term.noteResize(120, 28)
      vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

      first.emitClose(1006)
      vi.advanceTimersByTime(BACKOFF_BASE_MS)
      const second = MockWebSocket.last
      second.open()

      expect(controls(second).map((f) => f.json)).toEqual([
        { type: 'resize', cols: 120, rows: 48 },
        { type: 'where' },
      ])
    })

    it('expires rather than waiting for a resize that never comes', () => {
      // A toggle that changed no rows at all leaves the arming unspent, and an
      // arming with no deadline would sit there until the next resize -- which
      // could be a keyboard, minutes later. The grace is generous next to the
      // frame a layout change takes and short next to anything a person does.
      const { term } = makeSession()
      term.start()
      const ws = MockWebSocket.last
      ws.open()

      term.noteResize(100, 40)
      vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

      term.noteLayoutChange()
      term.noteFocus(REPLY_BOX)
      vi.advanceTimersByTime(LAYOUT_CHANGE_GRACE_MS + 1)
      term.noteResize(100, 20)
      vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS * 10)

      expect(controls(ws).map((f) => f.json)).toEqual([
        { type: 'where' },
        { type: 'resize', cols: 100, rows: 40 },
      ])
    })

    it('changes nothing when no text control has focus', () => {
      // Closing the box is a layout change too, and by then the keyboard is
      // gone: this must be the ordinary path, not a second one.
      const { term } = makeSession()
      term.start()
      const ws = MockWebSocket.last
      ws.open()

      term.noteLayoutChange()
      term.noteResize(90, 30)
      vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

      expect(controls(ws).map((f) => f.json)).toEqual([
        { type: 'where' },
        { type: 'resize', cols: 90, rows: 30 },
      ])
    })
  })

  it('attaches at the current size when suppression began before any size was known', () => {
    // Nothing was ever in force, so there is nothing to hold: a tab restored
    // straight into a focused reply box would otherwise attach at 80x24 and
    // stay there until the box was dismissed.
    const { term } = makeSession()
    term.noteFocus(REPLY_BOX)
    term.noteResize(70, 20)
    term.start()
    const ws = MockWebSocket.last
    ws.open()

    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'resize', cols: 70, rows: 20 },
      { type: 'where' },
    ])
  })
})

describe('position', () => {
  it('remembers the selected pane in storage, as a pane id', () => {
    const storage = memoryStorage()
    const { term } = makeSession({ storage })
    term.start()
    MockWebSocket.last.open()

    expect(term.select('%7')).toBe(true)
    expect(types(MockWebSocket.last)).toEqual(['where', 'select'])
    expect(storage.map.get('tmux-web:pane:work')).toBe('%7')
    expect(term.status.pane).toBe('%7')
  })

  it('refuses a target that is not a pane id', () => {
    const storage = memoryStorage()
    const { term } = makeSession({ storage })
    term.start()
    MockWebSocket.last.open()

    // `tmux select-pane -t work` exits 0 and moves the pane the user is in.
    expect(term.select('work')).toBe(false)
    expect(types(MockWebSocket.last)).toEqual(['where'])
    expect(storage.map.size).toBe(0)
  })

  it('restores the remembered pane on a fresh session object', () => {
    const storage = memoryStorage({ 'tmux-web:pane:work': '%4' })
    const { term } = makeSession({ storage })
    expect(term.status.pane).toBe('%4')
    term.start()
    MockWebSocket.last.open()
    // The select first, then the question -- the order is the contract: asked
    // afterwards, the server's answer accounts for a select that failed.
    expect(controls(MockWebSocket.last).map((f) => f.json)).toEqual([
      { type: 'select', pane: '%4' },
      { type: 'where' },
    ])
  })

  it('ignores a stored value that is not a pane id', () => {
    const storage = memoryStorage({ 'tmux-web:pane:work': 'work:1.0' })
    const { term } = makeSession({ storage })
    expect(term.status.pane).toBeNull()
    term.start()
    MockWebSocket.last.open()
    expect(types(MockWebSocket.last)).toEqual(['where'])
  })

  it('re-selects the remembered pane on every reconnect', () => {
    const { term } = makeSession()
    term.start()
    const first = MockWebSocket.last
    first.open()
    term.select('%9')

    first.emitClose(1006)
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    const second = MockWebSocket.last
    second.open()
    // Without this the tab silently lands on the group's first window after
    // every blip.
    expect(controls(second).map((f) => f.json)).toEqual([
      { type: 'select', pane: '%9' },
      { type: 'where' },
    ])
  })

  it('keeps a pane selected while disconnected and applies it on reopen', () => {
    const { term } = makeSession()
    term.start()
    const first = MockWebSocket.last
    first.open()
    first.emitClose(1006)

    expect(term.select('%5')).toBe(true)
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    const second = MockWebSocket.last
    second.open()
    expect(controls(second).map((f) => f.json)).toEqual([
      { type: 'select', pane: '%5' },
      { type: 'where' },
    ])
  })

  it('puts the select on the wire before any input can be', () => {
    // The whole point of "enable input only after the select". A keystroke that
    // overtook it would be typed into whatever pane the new throwaway session
    // landed on -- someone else's agent.
    let opens = 0
    let wasReady = false
    const { term } = makeSession({
      onStatus: (s) => {
        // Types the instant input is declared live, which is the earliest a
        // real keystroke could arrive.
        const becameReady = s.phase === 'ready' && !wasReady
        wasReady = s.phase === 'ready'
        if (becameReady && ++opens === 2) term.write('rm -rf /\n')
      },
    })
    term.start()
    const first = MockWebSocket.last
    first.open()
    term.select('%2')
    term.noteResize(100, 40)
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)

    first.emitClose(1006)
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    const second = MockWebSocket.last
    second.open()

    expect(frames(second).map((f) => (f.kind === FRAME_CONTROL ? f.json?.type : 'data'))).toEqual([
      'resize',
      'select',
      'where',
      'data',
    ])
  })

  it('sends copy-mode only while ready', () => {
    const { term } = makeSession()
    term.start()
    expect(term.copyMode()).toBe(false)
    const ws = MockWebSocket.last
    ws.open()
    expect(term.copyMode()).toBe(true)
    expect(term.copyMode('%3')).toBe(true)
    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'where' },
      { type: 'copy-mode' },
      { type: 'copy-mode', pane: '%3' },
    ])
  })

  it('sends end-mode with the pane named, and not before the socket is up', () => {
    // The reply box's first frame, and the only way out of copy mode from the
    // browser -- the header offers a way in and, until this, none back. Always
    // named: the server refuses an unnamed pane, unlike `copy-mode`.
    //
    // The `false` below is honestly the Transport's own refusal and not this
    // class's `#phase` check: every close nulls `#transport`, so there is no
    // reachable state with a connected socket and a phase short of `ready`,
    // and no assertion can separate the two guards. Mirrored from `copyMode`
    // for that reason rather than because a test demanded it.
    const { term } = makeSession()
    term.start()
    expect(term.endMode('%3')).toBe(false)
    const ws = MockWebSocket.last
    ws.open()
    expect(term.endMode('%3')).toBe(true)
    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'where' },
      { type: 'end-mode', pane: '%3' },
    ])
  })
})

/**
 * Where the tab is, when nobody has clicked anything.
 *
 * This is the hole these tests exist for: `#pane` used to be written only by
 * `select()`, so a tab that had just attached reported no pane at all -- the
 * sidebar highlighted nothing and the breadcrumb was a session name over a
 * terminal full of somebody's work. The tab cannot work it out for itself
 * either: its own throwaway tmux session has a current window independent of
 * the user's terminal, and no snapshot row names it. So it asks, and this is
 * what it does with the answer.
 */
describe('where am I', () => {
  it('adopts the pane the server says this tab landed on', () => {
    const { term, statuses } = makeSession({ storage: memoryStorage() })
    term.start()
    const ws = MockWebSocket.last
    ws.open()
    // Nothing was clicked and nothing was remembered: this is a fresh tab, and
    // before the answer it has no idea which pane it is showing.
    expect(term.status.pane).toBeNull()
    expect(types(ws)).toEqual(['where'])

    serverControl(ws, { type: 'pane', pane: '%5' })

    expect(term.status.pane).toBe('%5')
    // And the parent is told, or the sidebar and the breadcrumb never repaint.
    expect(statuses.at(-1)?.pane).toBe('%5')
  })

  it('does not disturb a remembered pane that is still alive', () => {
    const storage = memoryStorage({ 'tmux-web:pane:work': '%4' })
    const { term, statuses } = makeSession({ storage })
    term.start()
    const ws = MockWebSocket.last
    ws.open()

    // The select went out first, so this is the server confirming it.
    serverControl(ws, { type: 'pane', pane: '%4' })

    expect(term.status.pane).toBe('%4')
    // Nothing changed, so nothing was announced: a status per poll would be a
    // render per poll.
    expect(statuses.filter((s) => s.phase === 'ready')).toHaveLength(1)
  })

  it('corrects a remembered pane that died while the tab was away', () => {
    const storage = memoryStorage({ 'tmux-web:pane:work': '%4' })
    const { term } = makeSession({ storage })
    term.start()
    const ws = MockWebSocket.last
    ws.open()
    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'select', pane: '%4' },
      { type: 'where' },
    ])

    // %4 is gone: the daemon logged the refusal, tmux left the tab where it
    // attached, and the answer says so. Without adopting it the tab would
    // highlight nothing and print "%4 is gone" over a live pane.
    serverControl(ws, { type: 'pane', pane: '%7' })

    expect(term.status.pane).toBe('%7')
    // Storage still says %4, and deliberately: what is remembered is where the
    // *user* put themselves, and it is worth one failed select per reload to
    // keep it rather than overwriting it with wherever tmux happened to land.
    // The answer above is what makes that failure harmless.
    expect(storage.map.get('tmux-web:pane:work')).toBe('%4')
  })

  it('lets a click that happened while the question was in flight win', () => {
    const { term } = makeSession({ storage: memoryStorage() })
    term.start()
    const ws = MockWebSocket.last
    ws.open()

    // The user clicked a pane in the milliseconds the round trip took. The
    // answer describes the tab as it was before that click.
    expect(term.select('%9')).toBe(true)
    serverControl(ws, { type: 'pane', pane: '%5' })

    expect(term.status.pane, 'the server dragged the tab back off the pane the user just picked').toBe('%9')
    // And the select really did go out, so this is not "the click was lost".
    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'where' },
      { type: 'select', pane: '%9' },
    ])
  })

  it('ignores an answer that does not name a pane', () => {
    for (const bad of [
      { type: 'pane' },
      { type: 'pane', pane: '' },
      // `tmux select-pane -t work` exits 0 and moves the pane the *user* is
      // sitting in front of, so a session name here must never be adopted and
      // then replayed as a select on the next reconnect.
      { type: 'pane', pane: 'work' },
      { type: 'pane', pane: 3 },
      { type: 'resize', cols: 80, rows: 24 },
      'pane',
      null,
    ]) {
      const { term } = makeSession({ storage: memoryStorage() })
      term.start()
      const ws = MockWebSocket.last
      ws.open()
      serverControl(ws, bad)
      expect(term.status.pane, `adopted ${JSON.stringify(bad)}`).toBeNull()
    }
  })

  it('ignores an answer from a socket that has been replaced', () => {
    const { term } = makeSession({ storage: memoryStorage() })
    term.start()
    const first = MockWebSocket.last
    first.open()
    first.emitClose(1006)
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    const second = MockWebSocket.last
    expect(second).not.toBe(first)

    // A reply that raced the drop. It describes a tmux session that has already
    // been destroyed, and the tab is attached through a new one.
    serverControl(first, { type: 'pane', pane: '%5' })

    expect(term.status.pane).toBeNull()
  })

  it('replays the pane it was told about on the next reconnect', () => {
    const { term } = makeSession({ storage: memoryStorage() })
    term.start()
    const first = MockWebSocket.last
    first.open()
    serverControl(first, { type: 'pane', pane: '%5' })

    first.emitClose(1006)
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    const second = MockWebSocket.last
    second.open()

    // A blip must not move the tab. The pane the server named is held the same
    // way a clicked one is -- it is the same field -- so it is replayed before
    // input goes live.
    expect(controls(second).map((f) => f.json)).toEqual([
      { type: 'select', pane: '%5' },
      { type: 'where' },
    ])
  })

  it('accepts one answer per outstanding question and drops every unasked-for one', () => {
    const { term } = makeSession({ storage: memoryStorage() })
    term.start()
    const ws = MockWebSocket.last
    ws.open()

    // One question was asked on open (`#opened` selects nothing here, having
    // nothing remembered, and then asks `where`), so the first answer is
    // adopted.
    serverControl(ws, { type: 'pane', pane: '%5' })
    expect(term.status.pane).toBe('%5')

    // A second, unasked-for answer -- a daemon that decided to announce every
    // move it saw -- must not be able to move the tab behind the user's back.
    // This is what `#awaitingWhere` is for, and it is not a count of sockets:
    // a socket may ask `where` more than once (the wake probe does), and each
    // question gets exactly one answer.
    serverControl(ws, { type: 'pane', pane: '%6' })
    expect(term.status.pane).toBe('%5')
  })

  it('adopts a second answer, because the probe asked a second question', () => {
    let now = 1_000
    const { term } = makeSession({ storage: memoryStorage(), now: () => now })
    term.start()
    const ws = MockWebSocket.last
    ws.open()

    // Question one, asked by `#opened`.
    serverControl(ws, { type: 'pane', pane: '%5' })
    expect(term.status.pane).toBe('%5')

    // Question two, asked by the wake probe on the *same socket*. This is what
    // makes the invariant above honest: it is one answer per outstanding
    // question, and until the probe existed no socket could ask twice, so the
    // test above carried a name only half of which was reachable.
    now += 45_001
    term.wake()
    expect(controls(ws).map((f) => f.json)).toEqual([
      { type: 'where' },
      { type: 'select', pane: '%5' },
      { type: 'where' },
    ])

    serverControl(ws, { type: 'pane', pane: '%9' })
    expect(term.status.pane).toBe('%9')

    // And the third answer is unasked-for again, so it is dropped again.
    serverControl(ws, { type: 'pane', pane: '%3' })
    expect(term.status.pane).toBe('%9')
  })
})

describe('reconnect', () => {
  it('waits out the backoff, then opens exactly one new socket', () => {
    const { term } = makeSession()
    term.start()
    MockWebSocket.last.open()
    MockWebSocket.last.emitClose(1006)
    expect(term.status.phase).toBe('reconnecting')
    expect(term.status.retryDelayMs).toBe(BACKOFF_BASE_MS)

    vi.advanceTimersByTime(BACKOFF_BASE_MS - 1)
    expect(MockWebSocket.instances).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('doubles the delay per consecutive failure and resets it on success', () => {
    const { term } = makeSession()
    term.start()
    const delays: number[] = []
    for (let i = 0; i < 3; i++) {
      MockWebSocket.last.emitClose(1006)
      delays.push(term.status.retryDelayMs)
      vi.advanceTimersByTime(term.status.retryDelayMs)
    }
    expect(delays).toEqual([500, 1000, 2000])
    expect(term.status.attempt).toBe(3)

    MockWebSocket.last.open()
    expect(term.status.attempt).toBe(0)
    MockWebSocket.last.emitClose(1006)
    expect(term.status.retryDelayMs).toBe(BACKOFF_BASE_MS)
  })

  it('does not reconnect after tmux ended the session', () => {
    const { term } = makeSession()
    term.start()
    MockWebSocket.last.open()
    MockWebSocket.last.emitClose(1000, 'session ended', true)

    expect(term.status.phase).toBe('ended')
    vi.advanceTimersByTime(60_000)
    // A reconnect here would quietly create a second tmux session behind a
    // user who just typed `exit`.
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it('reconnects from ended only when the user asks', () => {
    const { term } = makeSession()
    term.start()
    MockWebSocket.last.open()
    MockWebSocket.last.emitClose(1000, 'session ended', true)
    term.retryNow()
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(term.status.phase).toBe('connecting')
  })

  it('retries immediately when asked, without leaving the timer armed', () => {
    const { term } = makeSession()
    term.start()
    MockWebSocket.last.emitClose(1006)
    term.retryNow()
    expect(MockWebSocket.instances).toHaveLength(2)
    vi.advanceTimersByTime(60_000)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('ignores a late close from a socket it already replaced', () => {
    const { term } = makeSession()
    term.start()
    const first = MockWebSocket.last
    first.emitClose(1006)
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    const second = MockWebSocket.last
    second.open()

    // A duplicated reconnect chain means two throwaway tmux sessions racing to
    // be this tab's.
    first.emitClose(1006)
    expect(term.status.phase).toBe('ready')
    // Past any backoff, and short of the watch, which would rightly replace a
    // socket that never says anything.
    vi.advanceTimersByTime(BACKOFF_MAX_MS)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('ignores data from a socket it already replaced', () => {
    const { term, received } = makeSession()
    term.start()
    const first = MockWebSocket.last
    first.emitClose(1006)
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    MockWebSocket.last.open()

    first.readyState = 1
    first.receive(new Uint8Array([FRAME_DATA, 0x78]))
    expect(received).toEqual([])
  })
})

describe('wake', () => {
  // Every test here calls `term.wake()` directly. There is no `document` under
  // this file's node environment, so the two listeners that call it in a
  // browser are asserted in TerminalWake.dom.test.ts and nowhere else.
  //
  // Every duration below is a LITERAL, never `CONNECT_STALL_MS ± 1`. The
  // mutant that retargets the constant to 0 SURVIVES a fixture derived from
  // the constant: `now += CONNECT_STALL_MS - 1` becomes `now += -1`, elapsed
  // is -1ms, and -1 is inside every window there is. Fixture from a literal,
  // assertion against the constant -- never both from the same number.

  it('case (a): a pending backoff timer is cancelled and the connect happens now', () => {
    const { term } = makeSession()
    term.start()
    MockWebSocket.last.emitClose(1006)
    expect(term.status.phase).toBe('reconnecting')
    // The fixture must not already satisfy the assertion: one socket so far.
    expect(MockWebSocket.instances).toHaveLength(1)

    term.wake()
    expect(MockWebSocket.instances).toHaveLength(2)

    // And the cancelled timer must not later open a third. This is the half a
    // test written as "wake reconnects" would miss, and `retryNow` only gets it
    // right because it calls `#clearTimers`.
    vi.advanceTimersByTime(BACKOFF_MAX_MS * 2)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('case (c): a socket stuck in CONNECTING past CONNECT_STALL_MS is dropped and replaced', () => {
    let now = 1_000
    const { term } = makeSession({ now: () => now })
    term.start()

    // A prior failed attempt, so the attempt assertion at the end is a RESET
    // and not the value the fixture already had. `term.start()` alone leaves
    // attempt at 0, which makes `toBe(0)` true before the action -- the
    // "fixture true by accident" shape, and this is where it hides.
    MockWebSocket.last.emitClose(1006)
    expect(term.status.attempt).toBe(1)
    // Let the backoff open the socket this test is about, keeping the injected
    // clock in step with the fake timers so `connectStartedAt` is coherent.
    now += BACKOFF_MAX_MS
    vi.advanceTimersByTime(BACKOFF_MAX_MS)
    expect(MockWebSocket.instances).toHaveLength(2)

    const stalled = MockWebSocket.last
    // Never opened: readyState stays 0, which is CONNECTING.
    expect(stalled.readyState).toBe(0)
    expect(stalled.closedWith).toBeNull()

    now += 10_001
    term.wake()

    expect(stalled.closedWith).toEqual({ code: 4001, reason: 'socket did not answer' })
    expect(MockWebSocket.instances).toHaveLength(3)
    // Reset from 1 to 0, so the pill says "connecting" rather than climbing the
    // ladder from wherever it was.
    expect(term.status.attempt).toBe(0)
    expect(term.status.phase).toBe('connecting')

    // Nothing is left armed behind the discard.
    vi.advanceTimersByTime(BACKOFF_MAX_MS * 2)
    expect(MockWebSocket.instances).toHaveLength(3)
  })

  it('case (c), the negative control: a CONNECTING socket inside the window is left alone', () => {
    let now = 1_000
    const { term } = makeSession({ now: () => now })
    term.start()
    const first = MockWebSocket.last

    now += 9_999
    term.wake()

    expect(first.closedWith).toBeNull()
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it('case (c), the boundary: exactly CONNECT_STALL_MS is inside the window', () => {
    let now = 1_000
    const { term } = makeSession({ now: () => now })
    term.start()
    const first = MockWebSocket.last

    now += 10_000
    term.wake()

    // `<=` and `<` agree everywhere except here, which is the only place the
    // operator mutant can be caught.
    expect(first.closedWith).toBeNull()
    expect(MockWebSocket.instances).toHaveLength(1)
  })


  /**
   * A socket that is OPEN, has answered `where` with `%5`, and has then been
   * silent for longer than the slack: the exact state case (b) exists for.
   *
   * The silence is a literal, for the reason at the top of this block, and
   * `before` is the frame count at the moment of the wake so that every
   * assertion below is about what the *probe* sent and not about what opening
   * the socket sent.
   */
  function staleOpenSocket() {
    let now = 1_000
    const session = makeSession({ storage: memoryStorage(), now: () => now })
    session.term.start()
    const ws = MockWebSocket.last
    ws.open()
    serverControl(ws, { type: 'pane', pane: '%5' })
    const before = controls(ws).length
    const timersBefore = vi.getTimerCount()
    now += 45_001
    return { term: session.term, ws, before, timersBefore }
  }

  it('case (b): a quiet OPEN socket is probed with select-then-where, in that order', () => {
    const { term, ws, before } = staleOpenSocket()

    term.wake()

    // Order is the assertion, not just presence. A refactor that drops the
    // select "because the answer is what we wanted anyway" puts the
    // badge-clearing bug straight back, and only the ordering catches it.
    expect(controls(ws).slice(before).map((f) => f.json)).toEqual([
      { type: 'select', pane: '%5' },
      { type: 'where' },
    ])
  })

  it('case (b): the answer is adopted, because the tab asked the question', () => {
    const { term, ws } = staleOpenSocket()
    term.wake()

    serverControl(ws, { type: 'pane', pane: '%5' })

    expect(term.status.pane).toBe('%5')
  })

  it('case (b), the negative control: an answer naming a different pane is followed', () => {
    const { term, ws } = staleOpenSocket()
    // The fixture must not already satisfy the assertion.
    expect(term.status.pane).toBe('%5')

    term.wake()
    // The server's "your pane is gone, you are here now" -- the same thing a
    // reconnect hears when the remembered pane died, and it is followed for the
    // same reason. A probe that discarded its answer (revision 2's design)
    // passes the test above and fails this one.
    serverControl(ws, { type: 'pane', pane: '%9' })

    expect(term.status.pane).toBe('%9')
  })

  it('does not probe a socket that has been talking', () => {
    // The positive control for the whole feature: without it, a handler that
    // always probes passes every other test here.
    let now = 1_000
    const { term } = makeSession({ storage: memoryStorage(), now: () => now })
    term.start()
    const ws = MockWebSocket.last
    ws.open()
    serverControl(ws, { type: 'pane', pane: '%5' })

    // Long enough that the socket would be stale if the clock were read
    // against the connect rather than against the last frame.
    now += 60_000
    ws.receive(new Uint8Array([FRAME_DATA, 0x78]))
    const before = controls(ws).length
    const timersBefore = vi.getTimerCount()

    // A LITERAL 1_000 since that frame, and the mutation table is the authority
    // on that: the mutant this test exists to kill retargets LIVENESS_SLACK_MS
    // to 0, and a fixture derived from the constant moves with it
    // (`0 - 1` is silence of -1ms, which is under every threshold there is).
    now += 1_000
    term.wake()

    expect(controls(ws)).toHaveLength(before)
    expect(vi.getTimerCount()).toBe(timersBefore)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it('case (b), the boundary: exactly LIVENESS_SLACK_MS of silence is not stale', () => {
    let now = 1_000
    const { term } = makeSession({ storage: memoryStorage(), now: () => now })
    term.start()
    const ws = MockWebSocket.last
    ws.open()
    serverControl(ws, { type: 'pane', pane: '%5' })
    const before = controls(ws).length

    now += 45_000
    term.wake()

    // `<=` and `<` agree everywhere except here, which is the only place the
    // operator mutant can be caught.
    expect(controls(ws)).toHaveLength(before)
  })

  it('does not probe a socket that is not open', () => {
    let now = 1_000
    const { term } = makeSession({ storage: memoryStorage(), now: () => now })
    term.start()
    const ws = MockWebSocket.last
    ws.open()
    serverControl(ws, { type: 'pane', pane: '%5' })
    const before = controls(ws).length
    const timersBefore = vi.getTimerCount()

    // The socket is gone and its close event has not been delivered yet.
    // `Transport.state` calls this 'closed' -- as it does, ahead of any
    // readyState test, for a socket the caller closed -- so a guard written as
    // "anything that is not connecting" would probe it: frames into a socket
    // that is going away, and then a timer that would discard whatever
    // replaced it.
    ws.readyState = 3

    now += 45_001
    term.wake()

    expect(controls(ws)).toHaveLength(before)
    expect(vi.getTimerCount()).toBe(timersBefore)
    // Nothing was armed, so nothing fires and nothing is replaced.
    vi.advanceTimersByTime(5_000 * 3)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it('is idempotent on an OPEN stale socket: one probe frame and one deadline', () => {
    const { term, ws, before, timersBefore } = staleOpenSocket()

    // The pair this handler is explicitly written to tolerate: a bfcache
    // restore can fire `pageshow` and `visibilitychange` both.
    term.wake()
    term.wake()

    // ONE probe: a select and a where, not two of each. Counting connect
    // attempts here -- which is what revision 2 specified -- passes with two
    // probes and two timers and notices nothing.
    expect(controls(ws).slice(before).map((f) => f.json)).toEqual([
      { type: 'select', pane: '%5' },
      { type: 'where' },
    ])
    // Against a baseline, so the count is about the probe rather than about
    // whatever else the fixture left pending. Two: the deadline, and the wait
    // before the user is told that the link is being checked.
    expect(vi.getTimerCount()).toBe(timersBefore + 2)

    // ONE timer: let the answer land, then run the clock well past the timeout
    // and assert no orphan fired a reconnect.
    serverControl(ws, { type: 'pane', pane: '%5' })
    vi.advanceTimersByTime(5_000 * 3)
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(ws.closedWith).toBeNull()
  })

  it('a data frame answers the probe as well as a control frame does', () => {
    const { term, ws } = staleOpenSocket()
    term.wake()

    // The question the probe asks is "is anyone there", and PTY bytes answer
    // it. A cancel wired only to the control path would reconnect a socket that
    // is visibly painting the terminal.
    ws.receive(new Uint8Array([FRAME_DATA, 0x78]))

    vi.advanceTimersByTime(5_000 * 3)
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(ws.closedWith).toBeNull()
  })

  it('reconnects when nobody answers within PROBE_TIMEOUT_MS', () => {
    const { term, ws } = staleOpenSocket()
    term.wake()

    // The boundary sibling: one millisecond short, and nothing has happened.
    vi.advanceTimersByTime(4_999)
    expect(ws.closedWith).toBeNull()
    expect(MockWebSocket.instances).toHaveLength(1)

    vi.advanceTimersByTime(1)
    // `retryNow()` here instead of the discard would be a no-op -- it returns
    // early while a transport exists -- so both halves matter.
    expect(ws.closedWith).toEqual({ code: 4001, reason: 'socket did not answer' })
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  // The two teardown tests. Neither is about the probe working; both are about
  // the timer not outliving the thing it was armed for, and nothing else in
  // this suite can see either failure because both need a probe to be in
  // flight at the moment the session ends.

  it('a stop() during a probe does not later open a socket on a stopped session', () => {
    const { term } = staleOpenSocket()
    term.wake()

    term.stop()
    const socketsAtStop = MockWebSocket.instances.length
    vi.advanceTimersByTime(5_000 * 3)

    // Not "no reconnect" -- no SOCKET. `#discard()` calls `#connect()`, and a
    // connect after stop() is a new attach and a new throwaway tmux session
    // that nothing is left alive to close.
    expect(MockWebSocket.instances).toHaveLength(socketsAtStop)
  })

  it('a close during a probe does not discard the socket the backoff opened', () => {
    const { term, ws } = staleOpenSocket()
    term.wake()

    ws.emitClose(1006)
    expect(MockWebSocket.instances).toHaveLength(1)

    // Past the backoff AND past the probe timeout -- the backoff is the
    // shorter of the two, so the orphan would fire onto the socket it opened.
    vi.advanceTimersByTime(Math.max(BACKOFF_MAX_MS, 5_000) * 3)

    // Exactly one new socket: the backoff's. A surviving probe timer would
    // discard that one and open a third.
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('does nothing once stopped, or from ended, or from gone', async () => {
    const stopped = makeSession()
    stopped.term.start()
    MockWebSocket.last.open()
    stopped.term.stop()
    MockWebSocket.reset()
    stopped.term.wake()
    expect(MockWebSocket.instances).toHaveLength(0)

    const ended = makeSession()
    ended.term.start()
    MockWebSocket.last.open()
    MockWebSocket.last.emitClose(1000, 'session ended', true)
    expect(ended.term.status.phase).toBe('ended')
    MockWebSocket.reset()
    ended.term.wake()
    expect(MockWebSocket.instances).toHaveLength(0)

    // `gone` in particular: `retryNow()` is deliberately allowed from `gone`
    // because the user asked. A wake is not the user asking.
    const gone = makeSession()
    gone.term.start()
    MockWebSocket.last.emitClose(1006)
    await gone.probe.answer('gone')
    expect(gone.term.status.phase).toBe('gone')
    MockWebSocket.reset()
    gone.term.wake()
    expect(MockWebSocket.instances).toHaveLength(0)
  })
})

// The same frozen socket as above, met by somebody who never looked away: no
// visibilitychange is coming. Durations are literals here too.
describe('a link that dies while it is being watched', () => {
  const wheres = (ws: MockWebSocket) => types(ws).filter((t) => t === 'where').length

  function watching() {
    vi.useFakeTimers()
    const made = makeSession()
    made.term.start()
    const ws = MockWebSocket.last
    ws.open()
    serverControl(ws, { type: 'pane', pane: '%1' })
    return { ...made, ws }
  }

  it('replaces an idle socket that stops answering, and not before 50s', () => {
    const { ws, term } = watching()
    vi.advanceTimersByTime(19_000)
    expect(wheres(ws)).toBe(1)
    vi.advanceTimersByTime(30_000)
    expect(wheres(ws)).toBe(3)
    expect(MockWebSocket.instances).toHaveLength(1)
    vi.advanceTimersByTime(6_000)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(ws.closedWith?.code).toBe(4001)
    term.stop()
  })

  it('asks sooner when input has gone unanswered, and gives that text back safely', () => {
    const { ws, term } = watching()
    vi.advanceTimersByTime(1_000)
    term.write('hola')
    vi.advanceTimersByTime(4_500)
    expect(wheres(ws)).toBe(1)
    vi.advanceTimersByTime(5_000)
    expect(wheres(ws)).toBe(2)
    vi.advanceTimersByTime(30_000)
    const second = MockWebSocket.last
    expect(second).not.toBe(ws)
    second.open()
    serverControl(second, { type: 'pane', pane: '%1' })
    expect(data(second).map((f) => f.text)).toEqual(['hola'])
    term.stop()
  })

  it.each([
    ['output', (ws: MockWebSocket) => serverData(ws, new Uint8Array([65]))],
    ['an answer', (ws: MockWebSocket) => serverControl(ws, { type: 'pane', pane: '%1' })],
  ])('keeps a slow link that comes back with %s after 28s', (_, speak) => {
    const { ws, term } = watching()
    vi.advanceTimersByTime(20_000)
    expect(wheres(ws)).toBe(2)
    vi.advanceTimersByTime(28_000)
    speak(ws)
    vi.advanceTimersByTime(19_000)
    expect(MockWebSocket.instances).toHaveLength(1)
    term.stop()
  })

  it('says it is checking until the link answers, and only if it is late', () => {
    const { ws, term } = watching()
    vi.advanceTimersByTime(21_900)
    expect(term.status.checking).toBe(false)
    vi.advanceTimersByTime(200)
    expect(term.status).toMatchObject({ phase: 'ready', checking: true })
    serverData(ws, new Uint8Array([65]))
    expect(term.status.checking).toBe(false)
    // An answer inside the two seconds, which is every one on a live link.
    vi.advanceTimersByTime(20_000)
    serverControl(ws, { type: 'pane', pane: '%1' })
    vi.advanceTimersByTime(4_000)
    expect(term.status.checking).toBe(false)
    term.stop()
  })

  it('stops saying so once it reconnects, or the page is hidden', () => {
    const { term } = watching()
    vi.advanceTimersByTime(56_000)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(term.status.checking).toBe(false)
    term.stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('asks nothing while output is flowing', () => {
    const { ws, term } = watching()
    for (let i = 0; i < 20; i++) {
      vi.advanceTimersByTime(10_000)
      serverData(ws, new Uint8Array([65]))
    }
    expect(wheres(ws)).toBe(1)
    term.stop()
  })

  it('neither selects a pane nor adopts the one it is told', () => {
    const { ws, term } = watching()
    term.select('%2')
    const selects = types(ws).filter((t) => t === 'select').length
    vi.advanceTimersByTime(20_000)
    expect(wheres(ws)).toBe(2)
    serverControl(ws, { type: 'pane', pane: '%9' })
    expect(term.status.pane).toBe('%2')
    expect(types(ws).filter((t) => t === 'select')).toHaveLength(selects)
    term.stop()
  })

  // Its late answer predates the select a wake sends, so it says where the tab
  // was, not where it is.
  it('leaves nothing for a later wake to adopt by mistake', () => {
    const { ws, term } = watching()
    vi.advanceTimersByTime(46_000)
    term.wake()
    serverControl(ws, { type: 'pane', pane: '%9' })
    expect(term.status.pane).toBe('%1')
    term.stop()
  })

  // The daemon sends nothing at all when its tmux command fails. A socket that
  // painted but never answered is that, not a dead link; reconnecting on it
  // would go round for ever.
  it('does not reconnect because `where` cannot be answered', () => {
    vi.useFakeTimers()
    const { term } = makeSession()
    term.start()
    const ws = MockWebSocket.last
    ws.open()
    serverData(ws, new Uint8Array([65]))
    vi.advanceTimersByTime(300_000)
    expect(MockWebSocket.instances).toHaveLength(1)
    expect(wheres(ws)).toBe(1)
    // Input is acknowledged whatever tmux says, so that silence still counts.
    term.write('hola')
    vi.advanceTimersByTime(45_000)
    expect(MockWebSocket.instances).toHaveLength(2)
    term.stop()
  })

  it('gives up on a socket that opened and never said a word', () => {
    vi.useFakeTimers()
    const { term } = makeSession()
    term.start()
    MockWebSocket.last.open()
    vi.advanceTimersByTime(56_000)
    expect(MockWebSocket.instances).toHaveLength(2)
    term.stop()
  })

  it('leaves no timer behind on stop, or between sockets', () => {
    const { term } = watching()
    term.stop()
    expect(vi.getTimerCount()).toBe(0)
    const next = watching()
    next.ws.emitClose(1006)
    // The backoff, and nothing else.
    expect(vi.getTimerCount()).toBe(1)
    next.term.stop()
  })
})

describe('session presence probe', () => {
  it('matches the live session name, never the frozen group key', () => {
    // tmux keeps session_group at the group's *pre-rename* name forever, so a
    // group whose namesake died still carries rows keyed "work" -- the app's
    // own `_web-` members. `has-session -t =work` fails against exactly that,
    // so reading the group key here would report a dead session as present and
    // leave the tab retrying against a 404 for good.
    const rows = [row({ sessionName: '_web-abcd', groupKey: 'work', appOwned: true })]
    expect(snapshotHasSession(rows, 'work')).toBe(false)
    expect(snapshotHasSession(rows, '_web-abcd')).toBe(true)
  })

  it('answers about the session id the socket now carries', () => {
    // `?session=` carries the session *id*, because the group key is frozen at
    // the pre-rename name and 404s. The probe has to ask the same question the
    // daemon asks in `ServeHTTP` -- which now resolves an id as an id and a
    // name as an exact name -- or a live session reads as gone and the tab
    // parks on "pick another in the sidebar" with nothing wrong.
    const rows = [row({ sessionName: 'api', groupKey: 'work3', sessionId: '$4' })]
    expect(snapshotHasSession(rows, '$4')).toBe(true)
    expect(snapshotHasSession(rows, 'api')).toBe(true) // a hand-typed ?session=
    expect(snapshotHasSession(rows, 'work3')).toBe(false) // the group key is not an address
    // Ids are matched whole: "$4" must not answer for "$40", the way a prefix
    // would.
    expect(snapshotHasSession(rows, '$40')).toBe(false)
  })

  it('finds the session among other groups', () => {
    const rows = [row({ sessionName: '0' }), row({ sessionName: 'work' })]
    expect(snapshotHasSession(rows, 'work')).toBe(true)
    expect(snapshotHasSession(rows, 'wor')).toBe(false) // no prefix matching, as `=` pins
    expect(snapshotHasSession([], 'work')).toBe(false)
  })

  it('reads a fresh snapshot as present or gone', async () => {
    const present = snapshotFetch({ panes: [row({ sessionName: 'work' })], stale: false })
    await expect(probeSession('work', present.fetchImpl)).resolves.toBe('present')
    expect(present.calls).toEqual([SNAPSHOT_URL])

    const gone = snapshotFetch({ panes: [row({ sessionName: '0' })], stale: false })
    await expect(probeSession('work', gone.fetchImpl)).resolves.toBe('gone')
  })

  it('refuses to condemn a session on a stale snapshot', async () => {
    // Stale means the daemon's own poll of tmux failed and it is serving the
    // last good rows -- possibly for the same reason the socket dropped.
    const { fetchImpl } = snapshotFetch({ panes: [row({ sessionName: '0' })], stale: true })
    await expect(probeSession('work', fetchImpl)).resolves.toBe('unknown')
  })

  it('answers unknown for every way of not knowing', async () => {
    const rejecting = () => Promise.reject(new Error('network down'))
    await expect(probeSession('work', rejecting)).resolves.toBe('unknown')

    // 401: the device cookie expired. Not a dead tmux session.
    const unauthorized = snapshotFetch({}, 401)
    await expect(probeSession('work', unauthorized.fetchImpl)).resolves.toBe('unknown')

    const nonsense = snapshotFetch({ panes: 'not-a-list' })
    await expect(probeSession('work', nonsense.fetchImpl)).resolves.toBe('unknown')

    const throwing = () => {
      throw new Error('sync throw')
    }
    await expect(probeSession('work', throwing)).resolves.toBe('unknown')
  })

  it('abandons a request that never settles', async () => {
    let aborted = false
    const hanging = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          aborted = true
          reject(new Error('AbortError'))
        })
      })

    const result = probeSession('work', hanging)
    vi.advanceTimersByTime(SESSION_PROBE_TIMEOUT_MS)
    await expect(result).resolves.toBe('unknown')
    expect(aborted).toBe(true)
  })
})

describe('the session is gone', () => {
  it('stops retrying, cancelling the retry that was already scheduled', async () => {
    const { term, statuses, probe } = makeSession()
    term.start()
    MockWebSocket.last.open()
    MockWebSocket.last.emitClose(1006)
    expect(term.status.phase).toBe('reconnecting')

    await probe.answer('gone')
    expect(term.status.phase).toBe('gone')
    expect(term.status.retryDelayMs).toBe(0)
    // Announced, not merely readable: the pill and the sidebar only ever learn
    // about this through onStatus, so a transition that does not emit is a
    // terminal that dims and says nothing.
    expect(statuses.at(-1)?.phase).toBe('gone')

    vi.advanceTimersByTime(60_000)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it('keeps retrying after an ordinary drop', async () => {
    // The worse of the two failures: a tab that stops reconnecting after a wifi
    // handover looks exactly like a dead agent and needs a reload to recover.
    const { term, probe } = makeSession()
    term.start()
    MockWebSocket.last.open()
    MockWebSocket.last.emitClose(1006)

    await probe.answer('present')
    expect(term.status.phase).toBe('reconnecting')
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('keeps retrying when the probe could not find out', async () => {
    const { term, probe } = makeSession()
    term.start()
    MockWebSocket.last.emitClose(1006)

    await probe.answer('unknown')
    expect(term.status.phase).toBe('reconnecting')
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('keeps retrying when the probe itself throws', async () => {
    const { term, probe } = makeSession()
    term.start()
    MockWebSocket.last.emitClose(1006)

    await probe.fail()
    expect(term.status.phase).toBe('reconnecting')
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('does not wait for the probe before reconnecting', async () => {
    // The probe runs beside the backoff, not in front of it, so a blip
    // reconnects on exactly the schedule it did before any of this existed.
    const { term } = makeSession()
    term.start()
    MockWebSocket.last.emitClose(1006)
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(term.status.phase).toBe('reconnecting')
  })

  it('closes a socket the backoff already opened', async () => {
    const { term, probe } = makeSession()
    term.start()
    MockWebSocket.last.emitClose(1006)
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    const second = MockWebSocket.last
    expect(MockWebSocket.instances).toHaveLength(2)

    // The answer lands while the second socket is still handshaking. Left open
    // it would be refused by the daemon, and that refusal would arrive as a
    // fresh close and start the loop over.
    await probe.answer('gone')
    expect(term.status.phase).toBe('gone')
    expect(second.closedWith).toEqual({ code: 1000, reason: 'session gone' })
    vi.advanceTimersByTime(60_000)
    expect(MockWebSocket.instances).toHaveLength(2)
  })

  it('discards an answer that lost the race to a socket opening', async () => {
    // An open is proof: the daemon runs `has-session` before it upgrades. A
    // snapshot taken before the session came back must not strand a live tab.
    const { term, probe } = makeSession()
    term.start()
    MockWebSocket.last.emitClose(1006)
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    MockWebSocket.last.open()
    expect(term.status.phase).toBe('ready')

    await probe.answer('gone')
    expect(term.status.phase).toBe('ready')
    expect(term.write('x')).toBe(true)
  })

  it('upgrades a clean "session ended" close to gone', async () => {
    // Killing the base session's last window destroys the whole group, so the
    // tab sees the same 1000 it sees when the user typed `exit`. Only the probe
    // tells those apart, and they deserve different words and a different button.
    const { term, probe } = makeSession()
    term.start()
    MockWebSocket.last.open()
    MockWebSocket.last.emitClose(1000, 'session ended', true)
    expect(term.status.phase).toBe('ended')

    await probe.answer('gone')
    expect(term.status.phase).toBe('gone')
  })

  it('leaves a plain exit as ended', async () => {
    const { term, probe } = makeSession()
    term.start()
    MockWebSocket.last.open()
    MockWebSocket.last.emitClose(1000, 'session ended', true)

    await probe.answer('present')
    expect(term.status.phase).toBe('ended')
  })

  it('refuses input while gone', async () => {
    const { term, probe } = makeSession()
    term.start()
    MockWebSocket.last.open()
    MockWebSocket.last.emitClose(1006)
    await probe.answer('gone')

    expect(term.write('x')).toBe(false)
    expect(term.status.inputDropped).toBe(true)
  })

  it('reconnects from gone when the user asks, and can go gone again', async () => {
    // A tmux session name can be reused, so this state has to be escapable --
    // and having escaped it, the tab has to be able to re-enter it.
    const { term, probe } = makeSession()
    term.start()
    MockWebSocket.last.emitClose(1006)
    await probe.answer('gone')
    expect(term.status.phase).toBe('gone')

    term.retryNow()
    expect(MockWebSocket.instances).toHaveLength(2)
    expect(term.status.phase).toBe('connecting')
    MockWebSocket.last.open()
    expect(term.status.phase).toBe('ready')

    MockWebSocket.last.emitClose(1006)
    expect(probe.calls).toBe(2)
    await probe.answer('gone')
    expect(term.status.phase).toBe('gone')
  })

  it('keeps only one probe in flight while a socket flaps', async () => {
    const { term, probe } = makeSession()
    term.start()
    MockWebSocket.last.emitClose(1006)
    vi.advanceTimersByTime(BACKOFF_BASE_MS)
    MockWebSocket.last.emitClose(1006)
    vi.advanceTimersByTime(BACKOFF_BASE_MS * 2)
    MockWebSocket.last.emitClose(1006)

    expect(probe.calls).toBe(1)
    expect(probe.outstanding).toBe(1)
    await probe.answer('unknown')

    // ...and the next drop asks again, rather than never asking twice.
    vi.advanceTimersByTime(60_000)
    MockWebSocket.last.emitClose(1006)
    expect(probe.calls).toBe(2)
    await probe.answer('gone')
    expect(term.status.phase).toBe('gone')
  })

  it('ignores an answer that arrives after stop', async () => {
    const { term, probe } = makeSession()
    term.start()
    MockWebSocket.last.emitClose(1006)
    term.stop()

    await probe.answer('gone')
    expect(term.status.phase).toBe('closed')
  })

  it('wires the default probe to /api/snapshot, asking about its own session', async () => {
    // No `probe` option: this is the wiring the app actually ships, and the one
    // place the session *name* has to reach the snapshot query. Both directions
    // are asserted, because a probe that asked about the wrong name -- or about
    // nothing at all -- would still answer "gone" for a snapshot that happens
    // not to contain it, and would look correct from the failing side alone.
    const dropAndProbe = async (panes: SnapshotRow[]) => {
      const { fetchImpl, calls } = snapshotFetch({ panes, stale: false })
      vi.stubGlobal('fetch', fetchImpl)
      const term = new TerminalSession({
        url: 'ws://localhost/ws?session=work',
        session: 'work',
        paneKey: paneStorageKey('work'),
        onData: () => {},
        onStatus: () => {},
        storage: null,
        random: () => 0.5,
      })
      term.start()
      MockWebSocket.last.emitClose(1006)
      await flush()
      expect(calls).toEqual([SNAPSHOT_URL])
      return term
    }

    const gone = await dropAndProbe([row({ sessionName: '0' })])
    expect(gone.status.phase).toBe('gone')
    gone.stop()

    const alive = await dropAndProbe([row({ sessionName: '0' }), row({ sessionName: 'work' })])
    expect(alive.status.phase).toBe('reconnecting')
    alive.stop()
  })
})

describe('the pill', () => {
  const pill = (status: Partial<TerminalStatus>, session = 'work') =>
    renderToStaticMarkup(
      <ConnectionPill
        status={{
          phase: 'connecting',
          attempt: 0,
          retryDelayMs: 0,
          pane: null,
          inputDropped: false,
          checking: false,
          ...status,
        }}
        session={session}
        onRetry={() => {}}
      />,
    )

  it('names the session and points at the sidebar when it is gone', () => {
    const html = pill({ phase: 'gone' }, 'work')
    expect(html).toContain('Session &quot;work&quot; is gone')
    expect(html).toContain('sidebar')
    // Not "Reconnecting": the whole point is that this tab stopped.
    expect(html).not.toContain('Reconnecting')
    // Still a way back, because the name can be reused.
    expect(html).toContain('Try again')
  })

  it('does not pulse a dot at a session that will not come back', () => {
    expect(pill({ phase: 'gone' })).not.toContain('animate-pulse')
    expect(pill({ phase: 'reconnecting', attempt: 2 })).toContain('animate-pulse')
  })

  it('says a live link is being checked, and offers nothing to press', () => {
    const html = pill({ phase: 'ready', checking: true })
    expect(html).toContain('checking the connection')
    expect(html).not.toContain('<button')
    expect(pill({ phase: 'ready' })).toBe('')
  })

  it('still says the other phases', () => {
    expect(pill({ phase: 'ended' })).toContain('Session ended')
    expect(pill({ phase: 'reconnecting', attempt: 2 })).toContain('Reconnecting (2)')
    expect(pill({ phase: 'ready' })).toBe('')
  })
})

describe('stop', () => {
  it('closes the socket and never reconnects', () => {
    const { term } = makeSession()
    term.start()
    const ws = MockWebSocket.last
    ws.open()
    term.stop()

    expect(ws.closedWith?.code).toBe(1000)
    expect(term.status.phase).toBe('closed')
    ws.emitClose(1006)
    vi.advanceTimersByTime(60_000)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it('cancels a pending reconnect', () => {
    const { term } = makeSession()
    term.start()
    MockWebSocket.last.emitClose(1006)
    term.stop()
    vi.advanceTimersByTime(60_000)
    expect(MockWebSocket.instances).toHaveLength(1)
  })

  it('cancels a pending resize', () => {
    const { term } = makeSession()
    term.start()
    const ws = MockWebSocket.last
    ws.open()
    term.noteResize(120, 50)
    term.stop()
    vi.advanceTimersByTime(RESIZE_DEBOUNCE_MS)
    expect(types(ws)).toEqual(['where'])
  })

  it('refuses input after stopping', () => {
    const { term } = makeSession()
    term.start()
    MockWebSocket.last.open()
    term.stop()
    expect(term.write('x')).toBe(false)
  })
})

describe('storage failures', () => {
  it('works with no storage at all', () => {
    const { term } = makeSession({ storage: null })
    term.start()
    MockWebSocket.last.open()
    expect(term.select('%3')).toBe(true)
    expect(term.status.pane).toBe('%3')
  })

  it('survives a storage that throws, as a private window does', () => {
    const throwing: PaneStorage = {
      getItem() {
        throw new Error('SecurityError')
      },
      setItem() {
        throw new Error('QuotaExceededError')
      },
      removeItem() {},
    }
    const { term } = makeSession({ storage: throwing })
    expect(term.status.pane).toBeNull()
    term.start()
    MockWebSocket.last.open()
    expect(term.select('%3')).toBe(true)
  })
})

describe('the clipboard', () => {
  // The wiring, not the decode: `lib/osc52.test.ts` owns the format. What is
  // only observable here is that the scanner is fed at all, that it is fed the
  // bytes the socket delivered, and that feeding it does not consume them.
  it('hands tmux a copy through to the clipboard sink', async () => {
    const { term, clipboard, received } = makeSession()
    term.start()
    MockWebSocket.last.open()
    await flush()

    serverData(MockWebSocket.last, osc52('selected in a pane'))
    expect(clipboard).toEqual(['selected in a pane'])

    // Observe, never rewrite: the terminal still gets the bytes as they
    // arrived, sequence included. Painting a stripped stream would mean
    // rebuilding every buffer that contains one, for nothing.
    const painted = received.map((b) => new TextDecoder().decode(b)).join('')
    expect(painted).toContain('\x1b]52;c;')
  })

  it('copies a sequence that arrived in pieces', async () => {
    const { term, clipboard } = makeSession()
    term.start()
    MockWebSocket.last.open()
    await flush()

    const seq = osc52('split across frames')
    const cut = Math.floor(seq.length / 2)
    serverData(MockWebSocket.last, seq.subarray(0, cut))
    expect(clipboard).toEqual([])
    serverData(MockWebSocket.last, seq.subarray(cut))
    expect(clipboard).toEqual(['split across frames'])
  })

  // The scanner belongs to the socket. A body half-read by a socket that died
  // must not be finished by the next socket's bytes: the two halves would
  // decode to text that was never on anybody's clipboard, and this app
  // reconnects onto a NEW throwaway tmux session, so the second half would
  // come from a different pane.
  it('does not finish a sequence across a reconnect', async () => {
    const { term, clipboard } = makeSession()
    term.start()
    const first = MockWebSocket.last
    first.open()
    await flush()

    const seq = osc52('never completed')
    const cut = Math.floor(seq.length / 2)
    serverData(first, seq.subarray(0, cut))
    first.emitClose(1006, '', false)
    await flush()
    await vi.advanceTimersByTimeAsync(60_000)
    await flush()

    const second = MockWebSocket.last
    expect(second).not.toBe(first)
    second.open()
    await flush()
    serverData(second, seq.subarray(cut))
    expect(clipboard).toEqual([])
  })
})

// --- input that never reached tmux ------------------------------------------
//
// WHY THIS EXISTS. From the daemon's log, on a connection that died while the
// owner was typing into an agent's prompt: frames_in=289 bytes_in=2219 (7.7
// bytes a frame -- keystrokes), slowest_write=0s, killed by a pong that never
// came back. The browser had handed those keystrokes to a socket that was still
// OPEN on a stalled link, so every `send` returned true and they died in the
// socket's own buffer.
//
// The transport can now say which of its bytes were never acknowledged. What
// lives HERE is the dangerous half: deciding whether sending them again is
// safe. A reconnect lands on the group's first window, so bytes typed at one
// agent's prompt can arrive at another agent's shell -- `transport.test.ts`
// still has the test that spells the hazard out as `rm -rf /\r`.

describe('input that never reached tmux', () => {
  /** Open a socket and let the tab learn which pane it is on. */
  function openOn(pane: string) {
    const ws = MockWebSocket.last
    ws.open()
    serverControl(ws, { type: 'pane', pane })
    return ws
  }

  const sent = (ws: MockWebSocket) => data(ws).map((f) => f.text)

  it('is sent again when the new socket confirms the same pane', () => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')
    expect(term.write('hola')).toBe(true)

    first.emitClose(1006)
    vi.advanceTimersByTime(60_000)
    const second = openOn('%1')

    expect(sent(second)).toContain('hola')
    expect(lost).toEqual([])
  })

  it('is handed back rather than typed into a pane it was not meant for', () => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')
    term.write('hola')

    first.emitClose(1006)
    vi.advanceTimersByTime(60_000)
    // tmux left this tab somewhere else -- the group's first window, which is
    // where a fresh throwaway session lands.
    const second = openOn('%9')

    expect(sent(second)).not.toContain('hola')
    expect(lost).toEqual(['hola'])
  })

  // Order, which matters more than recovery: the replay goes in front of
  // whatever is typed next, and once the user has started typing there is no
  // longer a safe place to put it.
  it('is handed back once something has been typed on the new socket', () => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')
    term.write('hola')

    first.emitClose(1006)
    vi.advanceTimersByTime(60_000)
    const second = MockWebSocket.last
    second.open()
    term.write('impatient')
    serverControl(second, { type: 'pane', pane: '%1' })

    expect(sent(second)).toEqual(['impatient'])
    expect(lost).toEqual(['hola'])
  })

  it('is forgotten once the daemon says it arrived', () => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')
    term.write('hola')
    serverControl(first, { type: 'ack', bytes: 4 })

    first.emitClose(1006)
    vi.advanceTimersByTime(60_000)
    const second = openOn('%1')

    expect(sent(second)).toEqual([])
    expect(lost).toEqual([])
  })

  it('is partly forgotten when only part of it arrived', () => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')
    term.write('hola')
    serverControl(first, { type: 'ack', bytes: 2 })

    first.emitClose(1006)
    vi.advanceTimersByTime(60_000)
    const second = openOn('%1')

    expect(sent(second)).toEqual(['la'])
    expect(lost).toEqual([])
  })

  // Nothing is coming to confirm a pane, so holding it would be holding it
  // forever.
  it('is handed back at once when the session has ended for good', () => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')
    term.write('hola')

    first.emitClose(1000, 'session ended', true)

    expect(lost).toEqual(['hola'])
  })

  // A fragment of a command is a different command. Replaying the tail of a
  // truncated journal could run something nobody typed.
  it('is never replayed when the journal had to drop part of it', () => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')
    term.write('x'.repeat(UNACKED_LIMIT_BYTES + 5))

    first.emitClose(1006)
    vi.advanceTimersByTime(60_000)
    const second = openOn('%1')

    expect(sent(second)).toEqual([])
    expect(lost).toHaveLength(1)
    expect(lost[0]).toHaveLength(UNACKED_LIMIT_BYTES)
  })

  // A flaky link does not fail once. The second socket here opens, is typed
  // into, and dies before anything confirms a pane -- so both losses have to
  // end up in one replay, in the order they were typed.
  it('gathers what two successive sockets lost, in order', () => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')
    term.write('uno')
    first.emitClose(1006)

    vi.advanceTimersByTime(60_000)
    const second = MockWebSocket.last
    second.open() // ready, but never told which pane
    term.write('dos')
    second.emitClose(1006)

    vi.advanceTimersByTime(60_000)
    const third = openOn('%1')

    expect(sent(third)).toContain('unodos')
    expect(lost).toEqual([])
  })

  // The bug the end-to-end test caught and no unit test could have: every
  // attach makes the terminal write on its own. tmux asks its size with
  // `CSI 14 t` and the terminal answers, synchronously, inside the delivery of
  // the server's bytes and before the pane is confirmed. Counting that as
  // typing refused every replay there would ever be.
  it('is still replayed although the terminal answered the daemon first', () => {
    vi.useFakeTimers()
    const answer = '\x1b[4;732;1000t'
    let replyOnce = true
    const { term, lost } = makeSession({
      // What @wterm does: given server bytes, it writes back. Done from inside
      // onData because that is where it really happens.
      onData: () => {
        if (!replyOnce) return
        replyOnce = false
        term.write(answer)
      },
    })
    term.start()
    const first = openOn('%1')
    term.write('hola')
    first.emitClose(1006)

    vi.advanceTimersByTime(60_000)
    const second = MockWebSocket.last
    second.open()
    // The server says something, and the terminal answers it unprompted.
    serverData(second, new TextEncoder().encode('prompt$ '))
    expect(sent(second)).toContain(answer)
    serverControl(second, { type: 'pane', pane: '%1' })

    expect(sent(second)).toContain('hola')
    expect(lost).toEqual([])
  })

  it('says nothing when there was nothing outstanding', () => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')

    first.emitClose(1006)
    vi.advanceTimersByTime(60_000)
    openOn('%1')

    expect(lost).toEqual([])
  })

  /** Lose a socket and let the backoff open the next one. */
  function drop(ws: MockWebSocket) {
    ws.emitClose(1006)
    vi.advanceTimersByTime(20_000)
    return MockWebSocket.last
  }

  // An ack can die on the link its input survived, so a resend may be a second
  // delivery. Twice "hola" is a typo; twice "yes\r" is a second answer.
  it.each(['yes\r', 'a\nb', '\x03', '\x1b[A', '\t', '\x7f'])(
    'hands %j back rather than sending it twice',
    (typed) => {
      vi.useFakeTimers()
      const { term, lost } = makeSession()
      term.start()
      const first = openOn('%1')
      term.write(typed)

      drop(first)
      const second = openOn('%1')

      expect(sent(second)).toEqual([])
      expect(lost).toEqual([typed])
    },
  )

  it('hands a paste back without the brackets the terminal put round it', () => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')
    term.write('\x1b[200~pasted\x1b[201~')
    drop(first)
    openOn('%1')
    expect(lost).toEqual(['pasted'])
  })

  // The stall is invisible, so the natural thing to do is tap another pane.
  it.each([['%2'], ['%2', '%1']])(
    'does not follow the user to another pane (%s %s)',
    (...taps: string[]) => {
      vi.useFakeTimers()
      const { term, lost } = makeSession()
      term.start()
      const first = openOn('%1')
      term.write('hola')
      for (const pane of taps) term.select(pane)

      drop(first)
      const second = openOn(taps.at(-1) ?? '')

      expect(sent(second)).toEqual([])
      expect(lost).toEqual(['hola'])
    },
  )

  it('is still replayed after a move, when what preceded the move had arrived', () => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')
    term.write('hola')
    serverControl(first, { type: 'ack', bytes: 4 })
    term.select('%2')
    term.write('dos')

    drop(first)
    expect(sent(openOn('%2'))).toEqual(['dos'])
    expect(lost).toEqual([])
  })

  // The second socket dies holding only what the terminal wrote by itself,
  // which used to be enough to refile the first one's text under the new pane.
  it('does not follow a tap made while the socket was down, through a second loss', () => {
    vi.useFakeTimers()
    const { term, lost } = makeSession({ onData: () => void term.write('\x1b[4;732;1000t') })
    term.start()
    const first = openOn('%1')
    term.write('uno')
    first.emitClose(1006)
    term.select('%2')
    expect(lost).toEqual(['uno'])

    vi.advanceTimersByTime(20_000)
    const second = MockWebSocket.last
    second.open()
    serverData(second, new TextEncoder().encode('x'))
    drop(second)
    expect(sent(openOn('%2'))).toEqual([])
    expect(lost).toEqual(['uno'])
  })

  // The tap makes the pending `where` answer inert, and that answer was the
  // only thing that would ever have settled it.
  it.each(['%1', '%2'])('is handed back by a tap on %s before the pane is confirmed', (pane) => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')
    term.write('hola')
    const second = drop(first)
    second.open()
    term.select(pane)
    expect(lost).toEqual(['hola'])

    serverControl(second, { type: 'pane', pane })
    drop(second)
    expect(sent(openOn(pane))).toEqual([])
    expect(lost).toEqual(['hola'])
  })

  it('is handed back when nothing ever confirms the pane', () => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')
    term.write('hola')
    const second = drop(first)
    second.open()
    vi.advanceTimersByTime(ORPHAN_WAIT_MS - 1)
    expect(lost).toEqual([])
    vi.advanceTimersByTime(1)
    expect(lost).toEqual(['hola'])

    serverControl(second, { type: 'pane', pane: '%1' })
    expect(sent(second)).toEqual([])
  })

  it('is handed back when the session turns out to be gone', async () => {
    vi.useFakeTimers()
    const { term, lost, probe } = makeSession()
    term.start()
    const first = openOn('%1')
    term.write('hola')
    first.emitClose(1006)
    await probe.answer('gone')
    expect(lost).toEqual(['hola'])
  })

  it('is handed back when the tab leaves the session, on or between sockets', () => {
    vi.useFakeTimers()
    const live = makeSession()
    live.term.start()
    openOn('%1')
    live.term.write('hola')
    live.term.stop()
    expect(live.lost).toEqual(['hola'])

    const down = makeSession()
    down.term.start()
    const ws = openOn('%1')
    down.term.write('hola')
    ws.emitClose(1006)
    down.term.stop()
    expect(down.lost).toEqual(['hola'])
  })

  // `focus-events on` makes wterm write these on every tab switch, and a swipe
  // writes the mouse ones, all through the same callback as a keystroke.
  const REPORTS = ['\x1b[I', '\x1b[O', '\x1b[<64;10;20M', '\x1b[<0;10;20m']

  it.each(REPORTS)('is not what the report %j is', (report) => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')
    expect(term.write(report)).toBe(true)
    expect(sent(first)).toEqual([report])

    first.emitClose(1006)
    expect(term.write(report)).toBe(false)
    expect(term.status.inputDropped).toBe(false)
    vi.advanceTimersByTime(20_000)
    expect(sent(openOn('%1'))).toEqual([])
    expect(lost).toEqual([])
  })

  it.each(REPORTS)('is still replayed past the report %j on the new socket', (report) => {
    vi.useFakeTimers()
    const { term, lost } = makeSession()
    term.start()
    const first = openOn('%1')
    term.write(report)
    term.write('hola')
    const second = drop(first)
    second.open()
    term.write(report)
    serverControl(second, { type: 'pane', pane: '%1' })
    expect(sent(second)).toEqual([report, 'hola'])
    expect(lost).toEqual([])
  })

  it('does not include what the terminal answered by itself', () => {
    vi.useFakeTimers()
    const { term, lost } = makeSession({ onData: () => void term.write('\x1b[4;732;1000t') })
    term.start()
    const first = openOn('%1')
    serverData(first, new TextEncoder().encode('x'))
    term.write('hola\r')
    drop(first)
    openOn('%1')
    expect(lost).toEqual(['hola\r'])
  })
})

describe('visibleInput', () => {
  it('makes a lost Return or arrow readable, and leaves text and line breaks alone', () => {
    expect(visibleInput('yes\r')).toBe('yes⏎')
    expect(visibleInput('\x1b[A\x03\x7f')).toBe('␛[A␃␡')
    expect(visibleInput('año\n\tb')).toBe('año\n\tb')
  })
})

// --- the nudge that makes wterm re-measure its cell -------------------------

describe('nudgeRemeasure', () => {
  /** An element whose only interesting part is the one property this touches. */
  function host() {
    return { style: { paddingRight: '' } } as unknown as HTMLElement
  }

  /** A `requestAnimationFrame` whose frame the test fires by hand. */
  function frames() {
    const queue: (() => void)[] = []
    return {
      raf: (cb: () => void) => void queue.push(cb),
      get pending() {
        return queue.length
      },
      run() {
        for (const cb of queue.splice(0)) cb()
      },
    }
  }

  it('holds the 1px for a whole frame before taking it back off', () => {
    // MEASURED, in Chromium, with the revert one frame earlier than this: the
    // font reached the element (--term-font-size: 20px, 24px rows, a 12px cell
    // in a 1320px box = 110 columns) and tmux stayed at 165. A ResizeObserver
    // is broadcast AFTER every animation-frame callback of the same frame, so
    // a padding reverted in the next frame's callback is reverted before the
    // observer has ever seen it: net zero change, no notification, no
    // re-measure. The shrink needs a frame of its own to be observed in.
    const el = host()
    const f = frames()
    nudgeRemeasure(el, null, f.raf)

    expect(el.style.paddingRight).toBe('1px')
    expect(f.pending).toBe(1)

    // Frame one: the observer sees the narrower box. Nothing is undone yet.
    f.run()
    expect(el.style.paddingRight).toBe('1px')
    expect(f.pending).toBe(1)

    // Frame two: back to the real width, which the observer sees in its turn.
    f.run()
    expect(el.style.paddingRight).toBe('')
    expect(f.pending).toBe(0)
  })

  it('arms the layout change before the first delivery, and exactly once', () => {
    // @wterm/dom calls `onResize` only when the column or row count actually
    // CHANGED (`wterm.js`: `if (newCols !== this.cols || newRows !== this.rows)`).
    // A font size moves both, so the delivery that fires is the one for the
    // SHRUNK box; by the time the padding is back the counts usually match what
    // it already has and nothing is delivered at all.
    //
    // So the arming goes on before the box moves. Armed after the restore it
    // would be spent on a resize that never comes and left standing for the
    // whole of LAYOUT_CHANGE_GRACE_MS -- a second in which the next resize, a
    // phone's keyboard rising, would be pushed to a window the owner's own
    // client is attached to. That is the failure suppression exists to prevent.
    const el = host()
    const f = frames()
    const session = { noteLayoutChange: vi.fn() }

    nudgeRemeasure(el, session, f.raf)
    expect(session.noteLayoutChange).toHaveBeenCalledTimes(1)

    // And never a second time: one nudge is one layout change.
    f.run()
    f.run()
    expect(session.noteLayoutChange).toHaveBeenCalledTimes(1)
  })

  it('does nothing without a host', () => {
    const f = frames()
    const session = { noteLayoutChange: vi.fn() }
    expect(() => nudgeRemeasure(null, session, f.raf)).not.toThrow()
    // No box to nudge means no resize is coming, so the one-shot is not spent.
    expect(f.pending).toBe(0)
    expect(session.noteLayoutChange).not.toHaveBeenCalled()
  })

  it('survives a session that is gone by the time the frame runs', () => {
    // The terminal can unmount between the change and the frames -- the dialog
    // is open over it, and closing the tab's session closes the socket.
    const el = host()
    const f = frames()
    nudgeRemeasure(el, null, f.raf)
    expect(() => {
      f.run()
      f.run()
    }).not.toThrow()
    expect(el.style.paddingRight).toBe('')
  })
})
