/**
 * The shell: sidebar on the left, one terminal on the right.
 *
 * ## Who owns what
 *
 * The tree comes from `useSnapshot` (the daemon's cached `tmux list-panes`),
 * the current pane comes from `<Terminal>`, and this component owns exactly one
 * piece of state neither of them can: **which base session this tab is attached
 * to**. That is a prop of the socket -- `/ws?session=work` -- so changing it
 * replaces the WebSocket and the throwaway tmux session behind it, which is
 * why it is not something a click should do casually.
 *
 * It matters because a pane can only be selected from a socket whose session is
 * in the same group as that pane's window. `select-window -t '=<throwaway>:@7'`
 * against a window belonging to another group fails; the daemon logs it and
 * carries on, so a naive sidebar would silently do nothing. Clicking a pane in
 * another session therefore re-attaches first and replays the selection once
 * the new socket is ready.
 *
 * ## What the header says
 *
 * The breadcrumb is `session › window › command`, resolved from the snapshot
 * for the pane the terminal reports, and on a phone it is the only thing up
 * there that cannot be worked out from somewhere else -- which is why the
 * controls beside it shrink to glyphs and the socket's state is not repeated
 * here at all. It used to end in a dot, and every state that dot could show is
 * said louder elsewhere: `ConnectionPill` over the terminal for connecting,
 * reconnecting, ended, gone and dropped input, the `NoSession` panel instead of
 * a terminal when there is nothing to attach to, and the sidebar's footer in
 * words for all of them.
 */

import { BellRing, CopySlash, MessageSquare, Plus, Search } from 'lucide-react'
import { ThemeProvider } from 'next-themes'
import { useCallback, useEffect, useReducer, useRef, useState } from 'react'
import { toast } from 'sonner'

import { AppSidebar } from '@/components/AppSidebar'
import { CapturePanel } from '@/components/CapturePanel'
import { KILL_CLOSED, KillDialog, canKill, killDialogReducer } from '@/components/KillDialog'
import { PALETTE_CHORD_LABEL, Palette } from '@/components/Palette'
import {
  PROMPT_CLOSED,
  PromptDialog,
  promptAction,
  promptDialogReducer,
} from '@/components/PromptDialog'
import {
  ReplyBox,
  dispatchReply,
  focusesOnOpen,
  readReplyOpen,
  replyToggleLabel,
  showReplyBox,
  writeReplyOpen,
} from '@/components/ReplyBox'
import type { ReplyFrame } from '@/components/ReplyBox'
import { Terminal } from '@/components/Terminal'
import { TouchBar } from '@/components/TouchBar'
import type { TerminalHandle, TerminalStatus } from '@/components/Terminal'
import { Separator } from '@/components/ui/separator'
import { SidebarInset, SidebarProvider, SidebarTrigger } from '@/components/ui/sidebar'
import { Toaster } from '@/components/ui/sonner'
import { copyControl, copyControlState } from '@/lib/copyMode'
import { onHeaderSettingsChange, useHeaderSettings } from '@/lib/headerSettings'
import type { CopyFlip } from '@/lib/copyMode'
import { installKeyboardInset } from '@/lib/keyboardInset'
import { newSessionPrompt, runManage } from '@/lib/manage'
import { reportScrollTarget, scrollTargetFor } from '@/lib/scrollGain'
import type { ManageAction, MenuIntent } from '@/lib/manage'
import { deviceStorage } from '@/lib/storage'
import { useTabBadge } from '@/lib/tabBadge'
import { touchOnly } from '@/lib/touchKeys'
import { answersFor, waitingAgents } from '@/lib/waiting'
import type { Answer } from '@/lib/waiting'
import {
  attachTarget,
  findPane,
  isSessionId,
  parseRememberedTarget,
  landedLabel,
  pinHolds,
  resolveSession,
  succeedPane,
  useSeenPanes,
  useSnapshot,
} from '@/lib/useSnapshot'
import type { PaneLocation, RememberedTarget } from '@/lib/useSnapshot'

/** Where this tab remembers its base session, so a reload lands where it was. */
const SESSION_KEY = 'tmux-web:session'

/**
 * Where it remembers the *address* of that session, which is not the same value.
 *
 * The key above is `session_group`, an identity; this is the `$N` the socket
 * actually attached with. Kept so the first mount after a reload is already
 * right -- see `attachTarget`, which explains what the second address costs.
 * Written as one JSON object rather than a second bare key so a memory can
 * never be read against the wrong session: the two halves arrive together or
 * not at all.
 */
const TARGET_KEY = 'tmux-web:target'

function readStoredSession(): string | null {
  try {
    return globalThis.sessionStorage?.getItem(SESSION_KEY) ?? null
  } catch {
    // Disabled storage costs the tab its session across a reload, nothing more.
    return null
  }
}

function storeSession(session: string): void {
  try {
    globalThis.sessionStorage?.setItem(SESSION_KEY, session)
  } catch {
    /* see above */
  }
}

/**
 * The address this tab last attached with, or null. The checking is in
 * `parseRememberedTarget`, where it can be tested without a browser.
 */
function readStoredTarget(): RememberedTarget | null {
  try {
    return parseRememberedTarget(globalThis.sessionStorage?.getItem(TARGET_KEY) ?? null)
  } catch {
    // Storage refused. The tab attaches by key, as it did before this existed.
    return null
  }
}

function storeTarget(remembered: RememberedTarget): void {
  try {
    globalThis.sessionStorage?.setItem(TARGET_KEY, JSON.stringify(remembered))
  } catch {
    /* see above */
  }
}

/**
 * `?session=` pins the tab to a base session by hand. It is also an escape
 * hatch: a tab started this way is never moved by the resolver below, so a
 * session the snapshot cannot see -- because the whole poll is failing -- can
 * still be attached to. The resolver, and not the person: clicking a pane of
 * another session goes there and ends the pin.
 */
function forcedSession(): string | null {
  return new URLSearchParams(window.location.search).get('session')
}

/**
 * This page's address with the pin taken off, for a click that left it. While
 * the parameter is there a reload would go back, over everything the tab
 * remembers.
 */
export function unpinnedUrl(href: string): string {
  const url = new URL(href)
  url.searchParams.delete('session')
  return url.href
}

/** What a caller of `handleSelectPane` can ask for beyond the pane itself. */
export interface SelectPaneOptions {
  /**
   * Hand the terminal the keyboard after the selection lands. Defaults to
   * true; see `focusAfterSelect` for who says otherwise and why.
   */
  focus?: boolean
}

/**
 * Whether a selection should end by focusing the terminal.
 *
 * True unless a caller says otherwise, and the default is the load-bearing
 * half: the desktop sidebar row wants it, for the reasons written beside the
 * call. The callers that pass `false` are the Radix modals -- focus moving to
 * the terminal from inside one is dragged back by the focus scope. The palette
 * and the phone's drawer therefore focus the terminal themselves as they close
 * (`onFocusTerminal`). The capture panel stays open and never does: the
 * terminal's input taking focus *inside a tap gesture* is a soft keyboard
 * rising in the full-screen dialog that exists to be read without one.
 *
 * A predicate rather than an inline `opts?.focus !== false` because that
 * expression is the whole of the decision and this suite is `react-dom/server`
 * in node: there is no other way to pin both directions of it, and pinning only
 * one leaves `=== true` -- the sidebar silently no longer focusing anything --
 * alive.
 */
export function focusAfterSelect(opts?: SelectPaneOptions): boolean {
  return opts?.focus !== false
}

/**
 * What is left to do about a cross-session click, given what the terminal now
 * says. The rule behind the effect in `App`, out here where it can be tested:
 * everything else that effect does needs a live socket and a ref.
 *
 * `pendingPane` is an *optimistic* answer to "which pane is this tab on". It is
 * written the instant a pane in another session is clicked -- before the socket
 * that could select it exists -- so that the highlight and the breadcrumb
 * answer the click now rather than a reconnect later. Something has to end it,
 * and this is that something:
 *
 *  - **hold** -- the replacement socket is not live, so the override is still
 *    the only answer anything has. This is the state the whole mechanism exists
 *    for, and it is why "not ready" is checked before the pane is looked at:
 *    `TerminalSession` reports the pane it remembers for that session from the
 *    moment it is constructed, and a value read out of `sessionStorage` is not
 *    a socket that has selected anything.
 *  - **replay** -- the socket is live and on some other pane: send it the
 *    selection it could not receive when it was clicked.
 *  - **landed** -- the terminal reports the clicked pane itself. The override
 *    is now a second copy of `status.pane` and the caller must drop it.
 *
 * Dropping it exactly there is what makes the hand-off invisible: `activePane`
 * is `pendingPane ?? status.pane`, and `landed` is the one state in which the
 * fallback already reads the same pane, so nothing on screen moves as the
 * override goes away. Dropping it any earlier un-acknowledges the click --
 * `activePane` would fall back to the pane of the socket that was just thrown
 * away, and then to null. Never dropping it is worse and is what this rule was
 * written for: an optimistic override held past its landing is a *pin*, and it
 * pins `activePane` to that id for the life of the tab. Nothing shows until the
 * pane dies, and then everything does -- the successor effect stands down while
 * a switch is in flight, so there is no successor and no toast, the breadcrumb
 * settles on "%N is gone" over a live terminal, and every later reconnect's
 * `where` answer is masked by an id from a click made minutes ago.
 */
export type PendingStep = 'hold' | 'replay' | 'landed'

export function pendingStep(pending: string, status: TerminalStatus | null): PendingStep {
  if (status?.phase !== 'ready') return 'hold'
  return status.pane === pending ? 'landed' : 'replay'
}

export default function App() {
  const snapshot = useSnapshot()
  const term = useRef<TerminalHandle>(null)
  const [status, setStatus] = useState<TerminalStatus | null>(null)

  // Read once. `?session=` also disables the resolver below, so a tab pinned by
  // hand is never moved by a snapshot that cannot see its session. Only
  // `handleSelectPane` clears it.
  const [forced, setForced] = useState(forcedSession)
  const [picked, setPicked] = useState<string | null>(() => forced ?? readStoredSession())

  // Read once, for the same reason `forced` is: this is what the *first* render
  // attaches with, and a value that arrived later would be a value that arrived
  // after the socket it exists to address.
  const [remembered] = useState(readStoredTarget)

  /**
   * A pane clicked in a session this tab is not attached to. It drives the
   * highlight immediately, so the click is acknowledged now rather than when
   * the replacement socket comes up, and it is what the effect below replays.
   */
  const [pendingPane, setPendingPane] = useState<string | null>(null)
  /** That click's own answer to `focusAfterSelect`, for the replay to honour. */
  const pendingFocus = useRef(true)

  /** The command palette, opened by the header button or by Ctrl+Alt+K. */
  const [paletteOpen, setPaletteOpen] = useState(false)

  /**
   * The scrollback panel. Read-only, and the reason not to put a pane into
   * copy mode to read back through it -- which is worth more to the reply box
   * than anything in the panel itself.
   */
  const [captureOpen, setCaptureOpen] = useState(false)

  /**
   * The reply box, and this browser's memory of whether it wants one.
   *
   * Off unless this device has said otherwise, on every device: on a desktop
   * the pane already *is* the text box, and a second one costs rows of a window
   * the owner's own tmux client shares. The store is read once, on the first
   * render, for the same reason the remembered session is -- a value that
   * arrived later would arrive after the layout it decides.
   */
  const [replyStore] = useState(deviceStorage)
  const [replyOpen, setReplyOpen] = useState(() => readReplyOpen(replyStore))
  /**
   * Whether the box takes the keyboard when it mounts. A box that is open
   * because this browser last left it open has not been asked for by anybody
   * yet; see `focusesOnOpen`.
   */
  const [replyFocus, setReplyFocus] = useState(() => focusesOnOpen('restore'))
  /**
   * The box's textarea, for the one caller that cannot use `autoFocus`: the
   * palette's row opens the box while the palette's own focus scope is still
   * up, so the keyboard has to be handed over as that dialog lets go. See
   * `keepFocus` in Palette.tsx.
   */
  const replyInput = useRef<HTMLTextAreaElement>(null)
  const focusReply = useCallback(() => replyInput.current?.focus(), [])
  /**
   * The caret after navigating, for the modals as they close too (see
   * `focusAfterSelect`). Not on a touch screen: there it raises the keyboard
   * over the pane, and arriving at one is more often to read than to type. A
   * tap on the terminal is how a phone says it wants to.
   */
  const focusTerminal = useCallback(() => {
    if (!touchOnly()) term.current?.focus()
  }, [])

  /** The terminal's place in the column, and the terminal in it. */
  const terminalFrame = useRef<HTMLDivElement>(null)
  const terminalBox = useRef<HTMLDivElement>(null)
  const touchBar = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const [frame, box, bar] = [terminalFrame.current, terminalBox.current, touchBar.current]
    const shell = frame?.closest<HTMLElement>('[data-slot="sidebar-inset"]')
    return frame && box && bar && shell ? installKeyboardInset(shell, frame, box, bar) : undefined
  }, [])

  const { groups, loaded } = snapshot

  // Task 20's placeholder guessed "main", which the daemon answers with a 404
  // on the socket -- surfacing as a terminal that reconnects forever. The rules
  // behind this live in the lib, where they can be tested.
  //
  // `session` is the group key: an identity, and the vocabulary everything in
  // this component speaks -- the sidebar highlight, the click handler, what the
  // tab remembers across a reload. It is not an address, and handing it to the
  // socket is what made a renamed session unreachable: tmux freezes
  // `session_group` at the name the group was created under, and this app
  // creates the group itself on its first attach.
  const session = resolveSession(groups, { picked, forced, loaded })

  // What `/ws?session=` carries: the session id, or a hand-typed name passed
  // through. Derived here and nowhere else, so there is exactly one place where
  // identity becomes an address.
  const target = attachTarget(groups, session, remembered)

  // And the third thing the key is not: a display name. The header has to say
  // what the sidebar says, and both read the live `session_name` off the group
  // -- a breadcrumb printing the key would go on naming a renamed session by
  // the name it no longer has. The raw value is the fallback for a `?session=`
  // the snapshot has never heard of, where it is all there is to print.
  const sessionName = groups.find((g) => g.key === session)?.name ?? session

  useEffect(() => {
    if (session) storeSession(session)
    // Only an id is worth remembering. `target` is the session key passed
    // through whenever the snapshot has no address for it -- storing that would
    // remember the value this exists to replace, and the next load would attach
    // by name all over again.
    if (session && target && isSessionId(target)) storeTarget({ key: session, id: target })
  }, [session, target])

  /**
   * Replay a cross-session click once the new socket is up, and let the
   * override go once it has landed. `select` on a socket that is not ready
   * would be remembered by the *old* TerminalSession, which the switch threw
   * away.
   *
   * `status.pane` is what ends this: `select` records the pane locally whether
   * or not tmux honours it, so a pane that died in between still settles rather
   * than being re-sent on every status change -- and settling is what hands the
   * answer back to the terminal. See `pendingStep` for why the hand-off happens
   * there and not a moment before or after.
   */
  useEffect(() => {
    if (!pendingPane) return
    switch (pendingStep(pendingPane, status)) {
      case 'replay':
        term.current?.select(pendingPane)
        if (pendingFocus.current) focusTerminal()
        break
      case 'landed':
        // The one setState in an effect that oxlint would rather not see, and
        // it is not derivable during render: what it records is that the
        // terminal has caught up with a click, which is an event, not a
        // function of this render's props. It converges immediately --
        // `activePane` reads the same pane either way -- and runs once per
        // cross-session click.
        setPendingPane(null)
        break
    }
  }, [pendingPane, status, focusTerminal])

  const handleSelectPane = useCallback(
    (paneId: string, groupKey: string, opts?: SelectPaneOptions) => {
      if (groupKey !== session && !pinHolds(groups, forced, groupKey)) {
        if (forced) {
          setForced(null)
          window.history.replaceState(window.history.state, '', unpinnedUrl(window.location.href))
        }
        pendingFocus.current = focusAfterSelect(opts)
        setPendingPane(paneId)
        setPicked(groupKey)
        return
      }
      setPendingPane(null)
      // False means the id was not a pane id, which from a snapshot-derived
      // row means the wire contract moved under us. Saying nothing would look
      // exactly like a click that worked.
      if (!term.current?.select(paneId)) {
        console.error('sidebar: the terminal refused to select', paneId)
        return
      }
      // Navigating means "I want to work in that pane", so the keyboard has to
      // follow: a clicked sidebar button keeps focus for itself, so without
      // this you land on a pane and cannot type into it until you click the
      // terminal. The modal callers opt out, because focus taken under their
      // trap does not stick; the palette and the phone's drawer hand it over as
      // they close instead. See `focusAfterSelect`.
      if (focusAfterSelect(opts)) focusTerminal()
    },
    [session, groups, forced, focusTerminal],
  )

  // The pane the sidebar highlights and the breadcrumb describes: what the
  // terminal says it is on, with an optimistic override while a cross-session
  // switch is in flight.
  //
  // Never `paneActive`, and never it combined with a window: those are per
  // *session*, the snapshot is deduplicated to one row per pane with the user's
  // own session preferred, and this tab is attached through a throwaway session
  // whose current window is deliberately its own. Reading the snapshot that way
  // would highlight whatever the local terminal is looking at -- confidently,
  // and up to 1.5s late. The terminal asks its own socket instead; see
  // `TerminalSession`.
  const activePane = pendingPane ?? status?.pane ?? null
  const located = findPane(groups, activePane)

  /**
   * The last place the terminal was known to be.
   *
   * Remembered because `located` is null from the instant the pane dies, which
   * is exactly the moment its *window* is needed: the successor rule wants to
   * put the user back in the window they were working in, and by then the
   * snapshot no longer says which one that was.
   */
  const lastLocated = useRef<PaneLocation | null>(null)
  useEffect(() => {
    if (located) lastLocated.current = located
  }, [located])

  /**
   * The pane died under the selection. Follow tmux to whatever succeeded it.
   *
   * This app's record of where the tab is pointing is only ever written by
   * `select`: `TerminalSession` remembers the last pane it asked for and
   * nothing corrects it. tmux, meanwhile, has already moved the client to
   * another pane and taken the keyboard with it -- so with no correction the
   * user reads and types into one pane while the breadcrumb names another, the
   * sidebar highlights that other one, and `useSeenPanes` clears the badge on a
   * pane that no longer exists instead of the one being read.
   *
   * Re-pinning is what makes the app agree with the screen again. It is not the
   * whole answer, though: the user did lose their place and is owed the reason,
   * so the move is announced rather than performed silently.
   *
   * Focus is deliberately not taken. Navigating on purpose moves the keyboard
   * (see `handleSelectPane`) because the click came from outside the terminal;
   * this move did not, the caret is wherever the user left it, and yanking it
   * out of an open palette would be its own bug.
   *
   * ## The death that takes the session with it
   *
   * Closing the last tab of a session destroys the session, and this tab is
   * attached through a throwaway session in its group, so that goes too. It does
   * not end there: `resolveSession` has already moved the tab to another session
   * and the terminal comes back on a live pane of that one. The successor
   * therefore has to be allowed to cross a session boundary -- `session`, below,
   * is what lets it -- and until it was, this case ended with the app pointing
   * into a session that no longer existed: no row highlighted, a breadcrumb with
   * only a session name in it, and a user looking at a live terminal with
   * nothing anywhere saying which pane it was.
   *
   * The `activePane` guard survives that, and the reason is worth writing down
   * because it does not look like it should. `<Terminal>` is rebuilt around the
   * new address on the same render, and the pane it remembers is filed *per
   * address*, so the status it reports next has no pane in it at all. But that
   * status is a `setState` from a child effect: it is queued, not applied, and
   * the effect here still runs against the status committed before the switch --
   * which still names the pane that died. By the render where `activePane` would
   * be null, the move has happened and `located` ends this effect one line
   * earlier. Guarding on `lastLocated` alone instead was tried and changes
   * nothing that any test can see, while giving every *other* reason the
   * terminal's address can change -- a group key resolving to a `$N` on the
   * first poll, say -- a way to yank a tab off a perfectly good pane.
   *
   * Two of the guards are load-bearing. `lastLocated` having to still describe
   * `activePane` is what keeps this to one move per death: after the `select`
   * the remembered location is the successor, so the next poll falls straight
   * through. And a null successor -- an empty snapshot from a failed daemon
   * poll, a `?session=` tab pinned to a session that is wholly gone, a tab
   * reloaded onto a pane that had already died -- leaves the tab exactly where
   * it is, and the breadcrumb goes on saying the pane is gone, because then that
   * is the whole of what is known.
   */
  useEffect(() => {
    if (!loaded || !activePane || located || pendingPane) return
    const was = lastLocated.current
    if (!was || was.pane.paneId !== activePane) return
    // `session` and not `was.session.key`: where the tab is attached *now*, so
    // that a session destroyed under it can still be succeeded by the one the
    // socket has already moved to.
    const to = succeedPane(groups, was, session)
    if (!to || !term.current?.select(to.pane.paneId)) return
    lastLocated.current = to
    toast(`${was.pane.command} closed`, {
      description: `${activePane} is gone. Moved to ${landedLabel(to, was)}.`,
    })
  }, [loaded, activePane, located, pendingPane, groups, session])

  // This device's memory of which finished runs it has already been shown, and
  // the write that clears one: looking at a pane is what marks it seen. It is
  // read here rather than inside the sidebar because the tab badge counts the
  // same `done` panes -- two copies of the map would each clear their own half,
  // and the badge would keep counting a pane you are looking at.
  const seen = useSeenPanes(snapshot.serverStart, activePane, snapshot.rows)

  // `(2) tmux-web` and a dot on the favicon while an agent is blocked or has
  // finished unseen. Both are late while the tab is in the background and stop
  // entirely on a locked phone -- the accepted cost of a badge over push, which
  // the module header spells out.
  useTabBadge(snapshot.rows, snapshot.serverStart, seen)

  // The two dialogs management needs, and the reducers behind them. Both state
  // machines live in their own files, where the rules that matter -- a
  // dismissal disarming the kill, a prompt opening on the *current* name --
  // are testable without a renderer.
  const [kill, dispatchKill] = useReducer(killDialogReducer, KILL_CLOSED)
  const [prompt, dispatchPrompt] = useReducer(promptDialogReducer, PROMPT_CLOSED)

  const { refresh } = snapshot

  /**
   * Send one management call.
   *
   * The failure path is `runManage`'s: a toast naming what was attempted and
   * tmux's own words about why not, and a refresh either way so the sidebar
   * catches up now rather than in 1.5s. Nothing is retried -- a failed kill
   * that silently succeeded on a retry is worse than one that failed.
   */
  const send = useCallback(
    (action: ManageAction) =>
      runManage(action, {
        notify: ({ title, description }) => toast.error(title, { description }),
        refresh,
      }),
    [refresh],
  )

  /** A menu entry was chosen, from the sidebar or from the palette. */
  const handleIntent = useCallback(
    (intent: MenuIntent) => {
      if (intent.kind === 'run') {
        void send(intent.action)
      } else if (intent.kind === 'prompt') {
        dispatchPrompt({ type: 'open', spec: intent.prompt })
      } else {
        dispatchKill({ type: 'open', plan: intent.plan })
      }
    },
    [send],
  )

  const submitPrompt = useCallback(() => {
    const action = promptAction(prompt)
    if (!action) return
    dispatchPrompt({ type: 'send' })
    // Closed on success, held open on a refusal. What the daemon refuses here
    // is the *name* -- a ":", a leading "-", the length cap -- and that is
    // fixable in the field it was typed in, so closing would only mean typing
    // it all again.
    void send(action).then((result) =>
      dispatchPrompt(result.ok ? { type: 'dismiss' } : { type: 'settle' }),
    )
  }, [prompt, send])

  const confirmKill = useCallback(() => {
    // The same rule the red button's `disabled` is drawn from, rather than a
    // second spelling of it here: a handler that trusted the button would kill
    // on an Enter that reached it some other way.
    if (!canKill(kill) || !kill.plan) return
    dispatchKill({ type: 'send' })
    // Closed either way, unlike the prompt: a kill fails because the id it
    // named is already gone, and there is nothing in this dialog to correct.
    // The toast says what happened and the sidebar has already refreshed.
    void send(kill.plan.action).finally(() => dispatchKill({ type: 'dismiss' }))
  }, [kill, send])

  /**
   * The copy-mode control: one button, and one palette row, whose label and
   * action follow the mode the attached pane is actually in.
   *
   * The mode comes off the snapshot -- `#{pane_mode}` for this tab's pane --
   * which is up to 1.5s behind, hence `copyFlip`: what the last click asked
   * for, held until the poll confirms it or a deadline passes. Everything about
   * that is in `copyControl`; `Date.now()` is read here so the rule stays a
   * function of its arguments.
   *
   * The pane's mode is shared with every client attached to it, so this label
   * also follows a mode the owner entered at their own terminal.
   */
  const [copyFlip, setCopyFlip] = useState<CopyFlip | null>(null)
  const copy = copyControl(located?.pane.paneMode ?? '', activePane, copyFlip, Date.now())

  /**
   * Which of the three the header does with that control. The way *in* is not
   * here at all -- the wheel and the swipe already enter copy mode in a shell
   * pane, and in an agent pane they go to the application instead -- so this is
   * the way out, present only when there is a mode to leave. See
   * `copyControlState`.
   */
  const copyState = copyControlState(copy.inCopy, status?.phase === 'ready')

  /**
   * Which optional controls this device wants in the header. Named
   * `headerControls` and not `header` because `showReply` below is a callback
   * and `headerControls.showReply` is a flag: one of them puts the box away,
   * the other decides whether there is a button for it.
   */
  const headerControls = useHeaderSettings()

  /**
   * Tell the swipe how far one wheel notch goes in the attached pane.
   *
   * Reported from here because this is where both halves are: the pane's two
   * tmux facts, and the copy mode this app has DECIDED it is in -- which the
   * snapshot cannot know yet, since the poll is up to 1.5s behind the button
   * above. `scrollTargetFor` is the rule, and says what each half is for.
   *
   * `copy` is one of two frozen objects returned by reference, so `copy.inCopy`
   * is stable from render to render and this effect runs when the pane does.
   */
  useEffect(() => {
    reportScrollTarget(scrollTargetFor(located?.pane ?? null, copy.inCopy))
  }, [located, copy.inCopy])

  /**
   * Take that action, and flip the label without waiting for the poll.
   *
   * False means the socket is not ready or there is no pane to name, which the
   * palette reports rather than closing on a command that did nothing. The
   * header button is disabled in that state, so it never gets there.
   *
   * The flip is recorded only when the command was accepted, and the refresh is
   * what usually ends it: the daemon forces its own poll as soon as the mode
   * changes (see `settle` in ws.go), so this re-read normally comes back
   * already agreeing. When it does not -- a `cancel` tmux refused, because the
   * pane left copy mode between the poll and the click -- the flip expires and
   * the poll's answer wins. See `COPY_FLIP_MS`.
   */
  const toggleCopy = useCallback(() => {
    // Read off the control rather than re-derived: what it says and what it
    // does have to come from the same decision, or the button sends one message
    // while its label promises the other.
    const entering = copy.action === 'copy-mode'
    let ok: boolean
    if (entering) {
      ok = term.current?.copyMode() ?? false
      // The focus that used to be here moved to the palette's own
      // `afterClose`. Copy mode is driven from the keyboard and useless without
      // one, but entering is only ever asked for from the palette now, and a
      // focus call made here is undone a moment later: Radix restores focus as
      // that dialog closes, onto `<body>`, because wterm has replaced the node
      // it saved. See `AfterClose` in Palette.tsx.
    } else {
      // Always named, unlike the way in: the daemon refuses an end-mode with no
      // pane rather than aiming it at whatever is current.
      ok = activePane ? (term.current?.endMode(activePane) ?? false) : false
    }
    if (ok) {
      setCopyFlip({ paneId: activePane, copy: entering, at: Date.now() })
      refresh()
    }
    return ok
  }, [copy.action, activePane, refresh])

  /**
   * Show or hide the reply box, and remember which for next time.
   *
   * Two things have to happen around the state change, in this order.
   *
   * `noteLayoutChange` goes *first*, before React is told anything. The box is a
   * flex sibling, so opening it shrinks the terminal and that resize has to
   * reach tmux -- but the box also takes the keyboard, and a focused text
   * control is exactly what `suppressesResize` holds resizes for. React focuses
   * an `autoFocus` element during the commit, ahead of the browser's layout and
   * of wterm's ResizeObserver, so the arming has to be in place before either.
   * See `TerminalSession.noteLayoutChange` for why one arming is not a hole in
   * the phone-keyboard protection.
   *
   * And closing hands the keyboard back to the pane. The caret is in a box that
   * is about to stop existing, and leaving it on `<body>` is the state where
   * nothing the user types goes anywhere -- the defect `focusTerminal` in the
   * e2e harness exists to work around. Except on a touch screen, where it would
   * raise the keyboard just put away.
   */
  const showReply = useCallback(
    (open: boolean) => {
      term.current?.noteLayoutChange()
      setReplyOpen(open)
      setReplyFocus(open && focusesOnOpen('toggle'))
      writeReplyOpen(replyStore, open)
      if (!open) focusTerminal()
    },
    [replyStore, focusTerminal],
  )

  /**
   * Turning the reply box's control off puts the box away with it.
   *
   * The box has no close of its own: it is closed by the header button or by
   * the palette's row. So hiding the button over an open box would leave the
   * box standing, and with the magnifier switched off too there would be
   * nothing left on that device that could close it.
   *
   * Through `showReply`, not `setReplyOpen`, because that is the path that arms
   * `noteLayoutChange` before React is told.
   *
   * And through `onHeaderSettingsChange` rather than an effect watching the
   * flag, so that the arming really is before React rather than after the
   * commit that already unmounted the box. **Measured honestly: swapping this
   * for an effect passes the e2e.** It has to, and not because the test is
   * weak: the switch is flipped from a dropdown, so the focused element is a
   * `menuitemcheckbox`, and `suppressesResize` only holds resizes for a *text*
   * control -- nothing is suppressed in this path either way. What the
   * subscriber buys is that `showReply`'s documented ordering holds for any
   * caller of the flag rather than only for the one that happens to run with
   * the keyboard somewhere harmless. The ordering itself is pinned in
   * `headerSettings.test.ts`.
   *
   * Guarded on the box actually being open, and that guard is not tidiness:
   * `showReply(false)` ends by focusing the terminal, and focusing the terminal
   * from inside an open menu is a soft keyboard rising on a phone for a switch
   * that was already off.
   *
   * Two clauses, and the first is a *transition* rather than a state. The
   * listener is called for a change to either flag, so "the reply flag is
   * false" was true of a box opened from the palette on a device whose header
   * never carried the button -- and then flipping the magnifier, in either
   * direction, unmounted that box and discarded whatever was half-typed in it.
   *
   * The second clause is the design's first anti-goal, held deliberately rather
   * than by accident: the reply flag already off, a box opened from the palette
   * row, and the magnifier then switched off too leaves a device with nothing
   * on it that can close the box.
   */
  useEffect(
    () =>
      onHeaderSettingsChange((next, prev) => {
        if (!replyOpen) return
        if (prev.showReply && !next.showReply) showReply(false)
        else if (!next.showReply && !next.showJump) showReply(false)
      }),
    [replyOpen, showReply],
  )

  /**
   * The reply box's frames, onto the wire in the array's order.
   *
   * `term.current` is the sink, and its `send` is `TerminalSession.write` --
   * the transport. See the note on `TerminalHandle.send`; that one binding is
   * the whole feature, and no vitest assertion can see it.
   */
  const sendReply = useCallback((frames: ReplyFrame[]) => {
    dispatchReply(frames, term.current)
  }, [])

  const waiting = waitingAgents(groups, activePane)
  const answers = answersFor(located?.pane ?? null)
  const [answering, setAnswering] = useState(false)
  const sendAnswer = async (answer: Answer) => {
    const pane = located?.pane
    if (!pane?.question) return
    setAnswering(true)
    await send({
      verb: 'answer',
      pane: pane.paneId,
      question: pane.question.text,
      choice: answer.text,
      number: answer.number,
    })
    setAnswering(false)
  }

  return (
    // One theme for the app and the terminal at once -- both are CSS custom
    // properties -- so the provider wraps everything, and the class it writes on
    // <html> is what `@custom-variant dark` in index.css keys off.
    <ThemeProvider attribute="class" defaultTheme="system" enableSystem disableTransitionOnChange>
      <SidebarProvider>
        <AppSidebar
          snapshot={snapshot}
          seen={seen}
          activePane={activePane}
          activeSession={session}
          onSelectPane={handleSelectPane}
          onFocusTerminal={focusTerminal}
          onRefresh={snapshot.refresh}
          onIntent={handleIntent}
          connection={status?.phase ?? null}
        />
        {/*
          `h-svh` and not `min-h-svh`: a floor with no ceiling is what made the
          terminal grow on full-screen and never shrink back.

          The column below is `flex-1 min-h-0`, which can only shrink if its
          parent has a height that does not come from its own content. Under
          `min-h-svh` the parent's height *was* its content: once the terminal
          had laid out, say, 54 rows, those rows were 986px of content inside an
          800px viewport, the shell grew to 986px, and `flex-1` then resolved
          against 986px on every later pass. Widening worked because the shell
          has always been bounded horizontally; narrowing the viewport left the
          rows where they were, so tmux was told a height that had never come
          back down. See `e2e/sizing.spec.ts`.

          `overflow-hidden` keeps that a layout invariant rather than a
          coincidence: the shell is exactly one viewport and the page never
          scrolls, so nothing inside can push a height back into it. Menus,
          dialogs and toasts are unaffected -- every one of them portals to
          <body>, outside this element.
        */}
        <SidebarInset className="h-svh overflow-hidden">
          <header className="flex h-11 shrink-0 items-center gap-2 border-b px-2">
            <SidebarTrigger className="touch-target pointer-coarse:size-9" />
            <Separator orientation="vertical" className="mr-1 !h-4 self-center!" />
            <Breadcrumb
              session={sessionName}
              located={located}
              activePane={activePane}
              loaded={loaded}
            />
            <div className="ml-auto flex items-center gap-2">
              {/*
                The question this app exists to answer, where a phone can see it:
                the sidebar that also says so is a closed drawer there, and the
                tab's title is not on screen.
              */}
              {waiting.next && (
                <button
                  type="button"
                  onClick={() => handleSelectPane(waiting.next!.paneId, waiting.next!.groupKey)}
                  aria-label={`${waiting.count} ${waiting.count === 1 ? 'agent needs' : 'agents need'} an answer: go to the next`}
                  title="Go to the next agent waiting for an answer"
                  className="touch-target flex h-6 items-center justify-center gap-1 rounded-md bg-amber-500 px-2 text-xs font-semibold text-black tabular-nums hover:bg-amber-400 pointer-coarse:h-9 pointer-coarse:min-w-9"
                >
                  <BellRing className="size-3.5" aria-hidden />
                  {waiting.count}
                </button>
              )}
              {headerControls.showJump && (
                <button
                  type="button"
                  onClick={() => setPaletteOpen(true)}
                  aria-label="Jump to…"
                  className="hover:bg-accent hover:text-accent-foreground touch-target flex items-center justify-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium pointer-coarse:min-h-9 pointer-coarse:min-w-9"
                  title={`Jump to a pane or run a command (${PALETTE_CHORD_LABEL})`}
                >
                  <Search className="size-3" aria-hidden />
                  <span className="hidden sm:inline">Jump to…</span>
                  <kbd className="text-muted-foreground hidden font-mono text-[10px] md:inline">
                    {PALETTE_CHORD_LABEL}
                  </kbd>
                </button>
              )}
              {/*
                One button for one idea. It said "Copy mode" and "End mode"
                side by side until the owner asked what the second one meant --
                which is the answer: the same action must not have two names,
                and a control that is already done should offer the way back
                rather than sit there greyed out. The label follows the pane's
                own mode, so it also follows a copy mode the owner entered at
                their terminal rather than here.

                Disabled on a socket that is not ready and nothing else. The
                way *out* needs a pane to name, but the label only says so
                because a pane's row said it was in copy mode, so there is one.

                No `aria-pressed`, unlike the reply toggle next door, and the
                difference is the changing label: a toggle button carries its
                state in that attribute and keeps ONE name, so a control that
                renames itself as well would announce the state twice and
                disagree with itself the moment the two got out of step. The
                name is the state here.
              */}
              {copyState !== 'absent' && (
                <button
                  type="button"
                  onClick={() => toggleCopy()}
                  disabled={copyState === 'disabled'}
                  aria-label={copy.label}
                  className="hover:bg-accent hover:text-accent-foreground touch-target flex items-center justify-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium pointer-coarse:min-h-9 pointer-coarse:min-w-9 disabled:opacity-50"
                  title={copy.title}
                >
                  <CopySlash className="size-3" aria-hidden />
                  <span className="hidden sm:inline">{copy.label}</span>
                </button>
              )}
              {/*
                Off by default and driven by this button, its palette row and
                now a switch in the user menu: still no `pointer: coarse` branch
                and no viewport-width one. Which device wants a second text box
                is a question the person holding it can answer -- the owner
                answered it with "en desktop la reply box no la uso jamas" --
                and `aria-pressed` is what says the button is a switch rather
                than an action.

                The switch hides this button, not the box: the palette's row
                still opens one on a device whose header does not carry a
                button, because wanting no button is not the same as wanting no
                feature. Turning it off over an open box closes it; see the
                subscriber above.
              */}
              {headerControls.showReply && (
                <button
                  type="button"
                  onClick={() => showReply(!replyOpen)}
                  aria-pressed={replyOpen}
                  disabled={!target}
                  aria-label="Reply box"
                  className="hover:bg-accent hover:text-accent-foreground touch-target flex items-center justify-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium pointer-coarse:min-h-9 pointer-coarse:min-w-9 disabled:opacity-50 aria-pressed:bg-accent"
                  title={replyToggleLabel(replyOpen)}
                >
                  <MessageSquare className="size-3" aria-hidden />
                  <span className="hidden sm:inline">Reply box</span>
                </button>
              )}
            </div>
          </header>
          {/*
            A column, and the reply box is a sibling of the terminal rather than
            a strip lying over it. Task 21 had it overlaid so that opening it
            could not change the terminal's height -- the height goes to tmux as
            a resize of a window the owner's own local client is attached to --
            and the owner rejected the trade: the two rows it covered are, on a
            settled pane, the prompt and the agent's question, which is exactly
            what you are reading while you type the answer. So the box takes its
            own space and the terminal gives up the rows.

            The size the owner shares is protected by the two rules in
            `Terminal.tsx` instead, which between them tell a resize a person
            asked for from one a soft keyboard caused: `suppressesResize` holds
            every resize while a text control outside the terminal has focus,
            and `noteLayoutChange` -- armed by `showReply`, above -- lets exactly
            the toggle's own resize through.
          */}
          <div className="flex min-h-0 flex-1 flex-col">
            {/* Two boxes, so a soft keyboard can shorten the outer one and leave
                the terminal its size. See `lib/keyboardInset.ts`. */}
            <div ref={terminalFrame} className="relative min-h-0 flex-1 overflow-hidden">
              <div ref={terminalBox} className="absolute inset-x-0 top-0 h-full">
                {target ? (
                  <Terminal
                    session={target}
                    label={sessionName ?? target}
                    onStatusChange={setStatus}
                    ref={term}
                  />
                ) : (
                  <NoSession
                    loaded={loaded}
                    onNewSession={() =>
                      dispatchPrompt({ type: 'open', spec: newSessionPrompt() })
                    }
                  />
                )}
              </div>
              <TouchBar
                ref={touchBar}
                answers={answers}
                busy={answering}
                onAnswer={(answer) => void sendAnswer(answer)}
                onKey={(bytes) => term.current?.send(bytes)}
              />
            </div>
            {/*
              There when the user has asked for it, and never because of what
              the agent is doing: the rule takes the pane's agent state and
              ignores it, deliberately. See `showReplyBox`. It is passed the
              same `activePane` the breadcrumb and the sidebar highlight are
              drawn from, so the pane it names is the pane on screen.
            */}
            {showReplyBox({
              attached: target !== null,
              agentState: located?.pane.agentState ?? '',
              open: replyOpen,
            }) && (
              <ReplyBox
                pane={activePane}
                onSend={sendReply}
                onClose={() => showReply(false)}
                autoFocus={replyFocus}
                inputRef={replyInput}
              />
            )}
          </div>
        </SidebarInset>

        <Palette
          open={paletteOpen}
          onOpenChange={setPaletteOpen}
          groups={groups}
          activePane={activePane}
          activeSession={session}
          onSelectPane={handleSelectPane}
          copy={copy}
          onToggleCopy={toggleCopy}
          replyOpen={replyOpen}
          onToggleReply={() => showReply(!replyOpen)}
          onFocusReply={focusReply}
          onFocusTerminal={focusTerminal}
          onOpenCapture={() => setCaptureOpen(true)}
          onIntent={handleIntent}
        />

        {/*
          One capture, on demand. It is mounted always and gated on `open` so
          the fetch is the dialog's own effect rather than something App has to
          sequence; nothing is captured until it is opened.

          Its pane selector is `handleSelectPane`, the same call the sidebar row
          and the palette make -- so the panel has no pane of its own and cannot
          come to name a different one than the breadcrumb, the sidebar or (from
          Phase D) the reply box. `{ focus: false }` is the panel's business and
          is passed there rather than here; see `focusAfterSelect`.
        */}
        <CapturePanel
          open={captureOpen}
          onOpenChange={setCaptureOpen}
          paneId={activePane}
          groups={groups}
          activeSession={session}
          onSelectPane={handleSelectPane}
        />

        <PromptDialog
          state={prompt}
          onDismiss={() => dispatchPrompt({ type: 'dismiss' })}
          onChange={(field, value) => dispatchPrompt({ type: 'set', field, value })}
          onSubmit={submitPrompt}
        />
        <KillDialog
          state={kill}
          onDismiss={() => dispatchKill({ type: 'dismiss' })}
          onArmedChange={(armed) => dispatchKill({ type: 'arm', armed })}
          onConfirm={confirmKill}
        />
        {/*
          Where a failed management call lands: what was attempted, and tmux's
          own sentence about why not. Mounted here rather than beside each
          caller so there is one of it -- sonner renders a single region and a
          second `<Toaster>` would double every toast.
        */}
        <Toaster position="bottom-right" closeButton />
      </SidebarProvider>
    </ThemeProvider>
  )
}

/**
 * `work › 2: api › claude`.
 *
 * A pane the snapshot cannot find is still named rather than hidden, but this
 * is now the *last* resort and not the first. A pane that dies under the
 * selection is normally succeeded within a poll -- see the `succeedPane` effect
 * in `App` -- and the breadcrumb then describes the pane the terminal actually
 * moved to, which is the question it exists to answer.
 *
 * What is left here is the case where nothing better is known. Not the session
 * going: that is followed too, into whichever session the tab was moved to. Nor
 * a tab loading onto a pane that had already died: the socket now answers with
 * the pane it actually landed on, so what is remembered being gone is corrected
 * rather than printed. It is a pane that dies in the gap between the socket
 * answering and the snapshot catching up, and a `?session=` tab pinned to a
 * session that has died, which must stay pinned rather than wander. Naming the
 * dead pane is then the honest reading, because it is all the tab has.
 */
function Breadcrumb({
  session,
  located,
  activePane,
  loaded,
}: {
  session: string | null
  located: ReturnType<typeof findPane>
  activePane: string | null
  loaded: boolean
}) {
  const sep = <span className="text-muted-foreground/50 px-1.5">›</span>
  return (
    <nav aria-label="Location" className="flex min-w-0 items-center text-sm">
      <span className="text-muted-foreground truncate">{session ?? '—'}</span>
      {located ? (
        <>
          {sep}
          <span className="text-muted-foreground truncate">
            {located.window.index}: {located.window.name}
          </span>
          {sep}
          <span className="truncate font-medium">{located.pane.command}</span>
        </>
      ) : (
        activePane &&
        loaded && (
          <>
            {sep}
            <span className="text-muted-foreground truncate italic">{activePane} is gone</span>
          </>
        )
      )}
    </nav>
  )
}

/**
 * No terminal, because there is no session to attach to yet.
 *
 * v1 could only explain how to start one over SSH: it had no session-creating
 * endpoint, and a button that cannot work is worse than a sentence that does.
 * It has one now, so this is a button -- and this is the case the design points
 * at, a phone with no shell on this host and an empty tmux server.
 */
function NoSession({ loaded, onNewSession }: { loaded: boolean; onNewSession: () => void }) {
  return (
    <div className="text-muted-foreground flex h-full items-center justify-center p-6 text-center text-sm">
      {loaded ? (
        <div className="max-w-sm space-y-3">
          <p>
            There is no tmux session to attach to. Start one here, or on the host with{' '}
            <code className="font-mono">tmux new -s work</code>.
          </p>
          <button
            type="button"
            onClick={onNewSession}
            className="hover:bg-accent hover:text-accent-foreground inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 font-medium"
          >
            <Plus className="size-3.5" aria-hidden />
            New session
          </button>
        </div>
      ) : (
        <p>Looking for tmux…</p>
      )}
    </div>
  )
}
