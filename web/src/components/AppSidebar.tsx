/**
 * The navigation tree: every tmux session, window and pane the daemon can see,
 * refreshed from `useSnapshot` and clicked to move this tab.
 *
 * ## Shape
 *
 * `SidebarGroup` per session group, `SidebarMenu` of windows inside it, and
 * `SidebarMenuSub` of panes **only when a window has more than one**. A window
 * with a single pane is the pane, and rendering a lone child under it would add
 * a row and a disclosure to say nothing.
 *
 * ## What a pane row says, and on which line
 *
 * `paneText` picks one of a blocked question, a label, an activity, a title or
 * `pane_current_command` -- and *where* it goes follows from which one won. A
 * command is a program's name: one short word, and it keeps the monospaced
 * capsule it has always had, on the same line as the window name. The other
 * four are prose, routinely longer than the sidebar is wide, and they get **a
 * second line of their own** -- no capsule, a step smaller and a step dimmer
 * than the name above, cut with an ellipsis and scrolled on hover (see
 * `.row-line` in `index.css`).
 *
 * A title is **what this pane is**, not what it is doing. That it was the
 * latter was v2's premise and it collapsed: Claude Code generates its title on
 * the first turn and then freezes it -- held byte-identical across three turns
 * with unrelated prompts, and stale while the agent sits blocked -- opencode
 * derives its from the first message and never revises it, and pi's is
 * `π - <cwd basename>`, which never mentions the task at all. What an agent is
 * doing *now* can only come from the agent, and does: `SnapshotRow.activity`,
 * written to `@tmux_web_agent` by its own integration. It sits above the title for
 * exactly that reason.
 *
 * One row can say two things at once. A labelled pane with an activity puts the
 * **label on the first line beside the name** and keeps the activity on the
 * second: the label still wins the precedence -- it is a name the user gave
 * this pane on purpose -- but a row has two lines and spending both on the same
 * question throws away one of the two answers. Identity above, description
 * below. See `PaneText.label`.
 *
 * That split is the point. Cramming a sentence into the capsule that held `zsh`
 * squeezed the window name it sat beside, and cut both; giving every `zsh` row
 * a second line to say `zsh` on would cost a line per row to say nothing. Only
 * the rows with something to say grow.
 *
 * A title also arrives with the agent's own branding on the front of it -- `✳ `,
 * `OC | `, `π - ` -- which the row is already saying in the mark beside it, so
 * one recognised prefix comes off before the title is shown. That is display
 * only and it is per agent: see `AGENT_TITLE_PREFIXES`.
 *
 * ## A window named after its shell
 *
 * `automatic-rename off` is a deliberate setting -- it stops tmux overwriting a
 * name you chose -- and its side effect is that a window you never named by
 * hand keeps the name of the shell that created it for good. So the row whose
 * job is to identify a window running Claude reads `0: zsh`, spending its first
 * line on the least informative string available. `windowDisplay` puts the
 * window's own pane command there instead, and only there: the name tmux holds
 * is untouched, and every rename, kill and menu heading goes on reading it off
 * the node. See `SHELL_WINDOW_NAMES` for how narrow that rule is and why.
 *
 * ## Blocks
 *
 * A session group is ruled off from the one above it. A rule is 1px of height
 * and no width at all, which is what makes it affordable on a phone -- indents
 * and gutters are not -- and it survives into the collapsed icon rail, where
 * the groups are otherwise a single column of undifferentiated glyphs.
 *
 * ## Which one needs you
 *
 * An agent pane carries its agent's mark and a state dot; an editor pane
 * carries a mark and **no dot at all** -- see `paneMark`, and `EditorIcon` for
 * why that is a second table rather than two more agents. A window and a
 * session carry the most urgent state under them, `blocked > done > working >
 * idle`, so the question is answerable without expanding anything. A pane the
 * daemon computed no state for carries neither -- a shell is not idle, it is a
 * shell. `done` is the one state this browser works out for itself, by
 * comparing the daemon's `finishedAt` with what it remembers being shown -- see
 * `useSeenPanes`, which App calls and passes in as `seen`.
 *
 * **How the daemon decided is not part of how the row looks.** `stateSource`
 * says which authority settled the state -- `"event"` for the agent's own
 * report, `"screen"` for the classifier reading the pane -- and it is on the
 * wire so that tests can tell the two apart, not so that a row can. Two
 * visibly different kinds of state dot would teach a user to trust one and
 * ignore the other, which is the badge-integrity failure this whole design is
 * about, arriving through a third door. A tooltip saying which would be fine; a
 * class is not. `AppSidebar.test.tsx` renders a row both ways and compares the
 * markup, because a prohibition with no test is one that gets violated
 * silently.
 *
 * A session row shows the **live session name**, never the group key it is
 * identified by: tmux freezes `session_group` at the pre-rename name, so a
 * sidebar labelled on it makes renaming look like it did nothing.
 *
 * ## Responsiveness is shadcn's, not ours
 *
 * `Sidebar` collapses to icons on desktop and swaps itself for a `Sheet` drawer
 * below the mobile breakpoint on its own. Nothing here reimplements that: the
 * design's "phone as a bonus" decision is only cheap while there is exactly one
 * layout to maintain.
 *
 * ## Where the highlight comes from
 *
 * Not from `paneActive`. That field is tmux's active pane *per window*, shared
 * by every session in the group and up to 1.5s out of date, so it answers "what
 * would this window show if you opened it", not "what is this tab looking at".
 * The highlight is the pane the `<Terminal>` says it is pinned to, passed down
 * as `activePane` -- see App.tsx.
 */

import { Columns2, EllipsisVertical, Plus, RefreshCw, SquareTerminal, TriangleAlert } from 'lucide-react'
import { Fragment, useRef } from 'react'
import type { ReactNode } from 'react'

import { AGENT_MARKS, AgentIcon } from '@/components/AgentIcon'
import { EDITOR_MARKS, EditorIcon } from '@/components/EditorIcon'
import { UserMenu } from '@/components/UserMenu'
import { Badge } from '@/components/ui/badge'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import {
  Sidebar,
  SidebarContent,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
  SidebarMenuSub,
  SidebarMenuSubButton,
  SidebarMenuSubItem,
  SidebarRail,
  useSidebar,
} from '@/components/ui/sidebar'
import { TooltipProvider } from '@/components/ui/tooltip'
import type { TerminalPhase } from '@/components/Terminal'
import { newSessionPrompt, newWindowAction, rowMenu, rowTargetForWindow } from '@/lib/manage'
import type { MenuIntent, RowTarget } from '@/lib/manage'
import { cn } from '@/lib/utils'
import { paneState, sessionState, windowState, windowTarget } from '@/lib/useSnapshot'
import type {
  DisplayState,
  PaneNode,
  SeenMap,
  SessionNode,
  SnapshotQuestion,
  SnapshotState,
  WindowNode,
} from '@/lib/useSnapshot'


export interface AppSidebarProps {
  /** Everything `useSnapshot` knows, including why it might be out of date. */
  snapshot: SnapshotState
  /**
   * This device's memory of which finished runs it has already been shown --
   * `useSeenPanes`, called in App.
   *
   * A prop rather than a hook call here because the tab badge counts the same
   * `done` panes one level up: two copies of the map would each clear their own
   * half, and the badge would go on counting the pane you are looking at.
   */
  seen: SeenMap
  /** The pane this tab is pinned to, from the terminal's status. */
  activePane: string | null
  /** The base session this tab is attached to. */
  activeSession: string | null
  /**
   * A pane row was clicked. The group key comes with it because a pane in
   * another session group cannot be selected from this tab's socket -- the
   * window is not in its group -- so the caller has to re-attach first.
   *
   * `focus: false` from the phone's drawer, which is a modal: see `navigate`.
   */
  onSelectPane: (paneId: string, groupKey: string, opts?: { focus?: boolean }) => void
  /** Put the caret in the terminal, as the drawer closes over a chosen pane. */
  onFocusTerminal: () => void
  /** Poll now: the Retry button on the failed and empty states. */
  onRefresh: () => void
  /**
   * A management entry was chosen -- from a row's context menu, from the
   * long-press that opens the same menu on touch, or from one of the `+`
   * buttons.
   *
   * The sidebar decides *what is offered* (that is `rowMenu`, over the row that
   * was clicked) and nothing about what happens next: a rename opens a prompt,
   * a kill opens the two-step dialog, and a split is sent immediately. All
   * three live in App, which owns the dialogs and the refresh.
   */
  onIntent: (intent: MenuIntent) => void
  /**
   * The socket's phase, for the footer's second line. Passed down rather than
   * read here: the terminal owns it, and the sidebar is not on that path.
   */
  connection?: TerminalPhase | null
}

export function AppSidebar({
  snapshot,
  seen,
  activePane,
  activeSession,
  onSelectPane,
  onFocusTerminal,
  onRefresh,
  onIntent,
  connection = null,
}: AppSidebarProps) {
  const { groups, loaded, serverStart } = snapshot
  const { isMobile, setOpenMobile } = useSidebar()
  /** The drawer is closing because a pane was chosen. Cleared as it is read. */
  const navigated = useRef(false)

  /**
   * A row was chosen. On a phone the tree is a drawer lying over the terminal,
   * so arriving means closing it. The caret waits for that: the drawer is a
   * focus trap, and a focus taken while it is up is dragged straight back.
   */
  function navigate(paneId: string, groupKey: string) {
    if (!isMobile) {
      onSelectPane(paneId, groupKey)
      return
    }
    navigated.current = true
    onSelectPane(paneId, groupKey, { focus: false })
    setOpenMobile(false)
  }

  return (
    // The tooltips on the collapsed rail are this component's, so the provider
    // is too: `SidebarMenuButton tooltip=` renders a Radix `Tooltip`, which
    // throws outright without one in scope. shadcn's `SidebarProvider` does not
    // supply it in this version. Task 22: tooltips outside this subtree need
    // their own provider, or move this one up to App.
    <TooltipProvider>
      <Sidebar
        collapsible="icon"
        onCloseAutoFocus={(event) => {
          if (!navigated.current) return
          navigated.current = false
          event.preventDefault()
          onFocusTerminal()
        }}
      >
        <SidebarHeader>
          <div className="flex items-center gap-2 px-2 py-1">
            <SquareTerminal className="size-4 shrink-0" aria-hidden />
            <span className="truncate font-medium group-data-[collapsible=icon]:hidden">
              tmux-web
            </span>
            {/*
              The one affordance that cannot live on a row: with no tmux server
              running there are no rows, nothing to right-click, and v1 could
              not fix that from the browser at all. It sits in the header so it
              is in the same place whether the tree is empty or full.
            */}
            <NewButton
              label="New session"
              className="ml-auto group-data-[collapsible=icon]:hidden"
              onClick={() => onIntent({ kind: 'prompt', prompt: newSessionPrompt() })}
            />
          </div>
        </SidebarHeader>

        <SidebarContent>
          {groups.map((session) => (
            // The block separator. `first:` rather than a gap or a margin so
            // the rule only ever appears *between* groups, and 1px of height
            // is the whole cost -- a phone loses no width to it.
            <SidebarGroup
              key={session.key}
              className="border-sidebar-border border-t first:border-t-0"
            >
              <RowMenu
                target={{ kind: 'session', session }}
                activeSession={activeSession}
                onIntent={onIntent}
              >
                <SidebarGroupLabel
                  className={cn(
                    'pointer-coarse:h-11',
                    session.key === activeSession && 'text-sidebar-foreground',
                  )}
                >
                  {/*
                    The roll-up: the most urgent state anywhere under this
                    session. Visible only while the sidebar is expanded --
                    shadcn fades group labels out in the icon rail -- so the
                    window rows below carry their own, on their icons, for the
                    collapsed case.
                  */}
                  <StateDot state={sessionState(session, serverStart, seen)} className="mr-1.5" />
                  {/*
                    The live session name, never `session.key`. tmux freezes
                    session_group at the name the group was created under, so a
                    sidebar keyed and labelled on it shows the pre-rename name
                    forever -- which makes renaming from the browser look like it
                    did nothing. The key is still the identity: it is the React
                    key and what a click carries -- but never an address.
                    `?session=` carries the session id instead: the group key is
                    frozen at the name the group was created under, so attaching
                    by it 404s the moment somebody renames. See `attachTarget`.
                  */}
                  <span className="truncate">{session.name}</span>
                  {session.appOnly && (
                    // The user's own session under this group name is gone; its
                    // windows are only still alive because a browser tab is holding
                    // the group open. Worth saying, because attaching to it by name
                    // is exactly what the daemon will refuse.
                    <span className="text-sidebar-foreground/50 ml-1 truncate text-[10px] font-normal">
                      (orphaned)
                    </span>
                  )}
                  {/*
                    The session row's own `+`. A new window is what a session
                    row can create -- the row is the session -- and it opens in
                    the working directory of the pane that window would show,
                    which the daemon resolves from the pane id.
                  */}
                  {!session.appOnly && (
                    <NewButton
                      label={`New window in "${session.name}"`}
                      className="ml-auto"
                      onClick={() =>
                        onIntent({
                          kind: 'run',
                          action: newWindowAction({ kind: 'session', session }),
                        })
                      }
                    />
                  )}
                  {!session.appOnly && session.key === activeSession && (
                    <MoreButton label={`Manage session "${session.name}"`} className="-mr-2" />
                  )}
                </SidebarGroupLabel>
              </RowMenu>
              <SidebarGroupContent>
                {/*
                  shadcn ships this list at `gap-0`, which was fine while every
                  row was one line: the rows were the rhythm. A two-line row is
                  a block, and blocks that touch read as one list again.
                */}
                <SidebarMenu className="gap-0.5">
                  {session.windows.map((window) => (
                    <WindowItem
                      key={window.key}
                      window={window}
                      session={session}
                      activePane={activePane}
                      activeSession={activeSession}
                      onSelectPane={navigate}
                      onIntent={onIntent}
                      serverStart={serverStart}
                      seen={seen}
                      // An orphaned group has no session of its own left to
                      // attach to, so a click could only start a socket the
                      // daemon answers with 404 -- and it would drop a working
                      // one to do it. Unless this tab is already inside that
                      // group, in which case its own socket can still select
                      // these panes and nothing is out of reach.
                      reachable={!session.appOnly || session.key === activeSession}
                    />
                  ))}
                </SidebarMenu>
              </SidebarGroupContent>
            </SidebarGroup>
          ))}

          <SidebarStatus
            snapshot={snapshot}
            onRefresh={onRefresh}
            onIntent={onIntent}
            hasTree={loaded && groups.length > 0}
          />
        </SidebarContent>

        <SidebarFooter>
          <UserMenu connection={connection} />
        </SidebarFooter>

        <SidebarRail />
      </Sidebar>
    </TooltipProvider>
  )
}

/**
 * One window, with its panes underneath when there is more than one.
 *
 * Clicking the window row selects the window's own active pane, so the row does
 * what `select-window` alone would do rather than silently landing on pane 0.
 * Right-clicking it -- or holding it down on a touch screen -- offers what can
 * be done to that window; the pane rows offer what can be done to a pane.
 */
function WindowItem({
  window,
  session,
  activePane,
  activeSession,
  onSelectPane,
  onIntent,
  reachable,
  serverStart,
  seen,
}: {
  window: WindowNode
  session: SessionNode
  activePane: string | null
  activeSession: string | null
  onSelectPane: (paneId: string, groupKey: string) => void
  onIntent: (intent: MenuIntent) => void
  reachable: boolean
  serverStart: string
  seen: SeenMap
}) {
  const sessionKey = session.key
  const split = window.panes.length > 1
  const target = windowTarget(window)
  const holdsActive = window.panes.some((p) => p.paneId === activePane)
  // The name, or what the window is running where tmux only ever wrote down a
  // shell. Display only -- `window.name` is what everything else addresses.
  const shown = windowDisplay(window)
  const label = `${window.index}: ${shown.name}`
  // The window's own roll-up. On a single-pane window that is the pane's state,
  // which is why the pane below it gets no second dot of its own.
  const state = windowState(window, serverStart, seen)
  const lone = split ? undefined : window.panes[0]
  const loneMark = lone ? paneMark(lone.command) : null
  const unreachable = reachable
    ? undefined
    : 'This session was killed; its panes are only alive because a tab is holding the group open'

  // On a single-pane window this row *is* the pane, and its menu is the pane's
  // too -- the rule is `rowTargetForWindow`'s, where it can be tested.
  const rowTarget = rowTargetForWindow(session, window)

  return (
    <SidebarMenuItem>
      <RowMenu target={rowTarget} activeSession={activeSession} onIntent={onIntent}>
        <div className="flex items-center">
          <SidebarMenuButton
            // A split window is "active" when the tab is in one of its panes, but
            // the pane row below carries the highlight; marking both would read as
            // two selections.
            isActive={holdsActive && !split}
            tooltip={label}
            disabled={!reachable}
            title={unreachable}
            onClick={() => target && onSelectPane(target, sessionKey)}
            className={cn(
              // `h-auto` rather than shadcn's `size="lg"`: lg is a fixed h-12,
              // which would make every one-line row 48px tall to accommodate
              // the rows that have a title, and it also sets `p-0` in the icon
              // rail -- which shifts the glyph 8px left of every other row's.
              // Growing only when there is a second line keeps the tree as
              // short as it was and leaves the rail untouched, because the
              // `size-8!` that clips it there is still the one in force.
              'row-hover h-auto min-h-8 pointer-coarse:min-h-11',
              holdsActive && split ? 'text-sidebar-accent-foreground' : undefined,
            )}
          >
            <RowIcon
              state={state}
              icon={
                split ? (
                  <Columns2 aria-hidden />
                ) : (
                  // A mark says more than a generic terminal glyph, and on a
                  // single-pane window this row *is* the pane. A pane running
                  // something nothing has a mark for keeps the glyph.
                  (loneMark ?? <SquareTerminal aria-hidden />)
                )
              }
            />
            {lone ? (
              <PaneLines
                pane={lone}
                name={label}
                commandWidth="max-w-32"
                pairWidth="max-w-32"
                // The capsule says which program this is. Where the name above
                // has just borrowed that same word, saying it twice on one line
                // is the row repeating itself -- see `windowDisplay`.
                nameCommand={shown.command}
              />
            ) : (
              // A split window has no pane of its own to describe, so it is the
              // row it always was: one line, one name.
              <span className="truncate">{label}</span>
            )}
          </SidebarMenuButton>
          {holdsActive && reachable && <MoreButton label={`Manage ${label}`} />}
        </div>
      </RowMenu>

      {split && (
        <SidebarMenuSub>
          {window.panes.map((pane) => (
            <SidebarMenuSubItem key={pane.paneId}>
              <RowMenu
                target={{ kind: 'pane', session, window, pane }}
                activeSession={activeSession}
                onIntent={onIntent}
              >
                <div className="flex items-center">
                  <SidebarMenuSubButton
                    asChild
                    isActive={pane.paneId === activePane}
                    // `title` rather than a tooltip: sub-items are hidden in the
                    // icon-collapsed rail, so there is nothing for a tooltip to
                    // hang off, and the pane id is the thing a user debugging a
                    // selection actually wants to read.
                    title={unreachable ?? `${pane.paneId} · pane ${pane.paneIndex}`}
                    // `h-auto` for the same reason as the window row above,
                    // against this button's own fixed `h-7`. `w-full` because a
                    // `<button>` is shrink-to-fit and shadcn does not set it
                    // here: without it the second line is only as wide as the
                    // words above it, which is the cramping this rework is
                    // about. It also puts the command capsule on the right-hand
                    // edge, where the window rows have always had it.
                    className="row-hover h-auto min-h-7 w-full pointer-coarse:min-h-11"
                  >
                    <button
                      type="button"
                      disabled={!reachable}
                      onClick={() => onSelectPane(pane.paneId, sessionKey)}
                    >
                      <RowIcon
                        state={paneState(pane, serverStart, seen)}
                        // `paneMark` answers null rather than an <AgentIcon>
                        // that renders nothing: an element returning null is
                        // still an element, and RowIcon would reserve 16px of
                        // gutter for it on every shell row.
                        icon={paneMark(pane.command)}
                      />
                      <PaneLines
                        pane={pane}
                        name={`pane ${pane.paneIndex}`}
                        commandWidth="max-w-24"
                        pairWidth="max-w-20"
                        afterName={
                          pane.active && (
                            <span
                              className="bg-sidebar-foreground/40 size-1.5 shrink-0 rounded-full"
                              title="tmux's current pane in this window"
                              // role="img" is what gives an empty span a name a
                              // screen reader will read; aria-label alone on a
                              // generic element is ignored.
                              role="img"
                              aria-label="current in tmux"
                            />
                          )
                        }
                      />
                    </button>
                  </SidebarMenuSubButton>
                  {pane.paneId === activePane && reachable && (
                    <MoreButton label={`Manage pane ${pane.paneIndex}`} />
                  )}
                </div>
              </RowMenu>
            </SidebarMenuSubItem>
          ))}
        </SidebarMenuSub>
      )}
    </SidebarMenuItem>
  )
}

/**
 * The management menu for one row: right-click, or hold it down on a touch
 * screen.
 *
 * Radix's trigger runs a 700ms timer on a touch or pen pointerdown and opens
 * the same menu from it, so the long-press the design asks for is the same code
 * as the right-click rather than a second gesture to maintain.
 *
 * What is offered is `rowMenu`'s answer and nothing else -- this renders it.
 * When a row has nothing to offer (an app-owned group, which the daemon refuses
 * to touch) the children are returned bare, so no menu opens on a row where
 * every entry would be disabled.
 */
function RowMenu({
  target,
  activeSession,
  onIntent,
  children,
}: {
  target: RowTarget
  activeSession: string | null
  onIntent: (intent: MenuIntent) => void
  children: ReactNode
}) {
  const entries = rowMenu(target, activeSession)
  if (entries.length === 0) return <>{children}</>
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuLabel>{menuHeading(target)}</ContextMenuLabel>
        {entries.map((entry) => (
          <Fragment key={entry.id}>
            {/*
              The kill is the only `danger` entry, and the rule is the design's:
              it is separated from everything above it, so the destructive item
              is never the one under a thumb that meant to hit the item above.
            */}
            {entry.danger && <ContextMenuSeparator />}
            <ContextMenuItem
              variant={entry.danger ? 'destructive' : 'default'}
              onSelect={() => onIntent(entry.intent)}
            >
              <span>{entry.label}</span>
              {entry.hint && (
                // Rendered rather than hidden in a tooltip: this is the line
                // saying zoom moves the terminal on the host too, and a phone
                // has no hover to reveal it with.
                <span className="text-muted-foreground text-xs">{entry.hint}</span>
              )}
            </ContextMenuItem>
          </Fragment>
        ))}
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** What the menu says it is acting on, so a mis-aimed right-click is obvious. */
function menuHeading(target: RowTarget): string {
  switch (target.kind) {
    case 'session':
      return `session "${target.session.name}"`
    case 'window':
      return `window ${target.window.index}: ${target.window.name}`
    case 'pane':
      return `pane ${target.pane.paneIndex} · ${target.pane.paneId}`
  }
}

/**
 * The row's menu for a finger that does not know about holding the row down.
 *
 * On the rows of the pane on screen only: on every row it would be a column of
 * dots down a list whose job is to be scanned.
 */
function MoreButton({ label, className }: { label: string; className?: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      aria-haspopup="menu"
      onClick={(event) => {
        // Radix opens this menu on a context menu event and offers no other way
        // in, so this is one, at the button.
        // The right edge, because the menu opens to whichever side has more room
        // and is no wider than it.
        const { right, bottom } = event.currentTarget.getBoundingClientRect()
        event.currentTarget.dispatchEvent(
          new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: right, clientY: bottom }),
        )
      }}
      className={cn(
        'touch-target active:bg-sidebar-accent hidden size-9 shrink-0 items-center justify-center rounded-md group-data-[collapsible=icon]:hidden pointer-coarse:flex',
        className,
      )}
    >
      <EllipsisVertical className="size-4" aria-hidden />
    </button>
  )
}

/** A small `+`, named for a screen reader and for the hover it gets on desktop. */
function NewButton({
  label,
  onClick,
  className,
}: {
  label: string
  onClick: () => void
  className?: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      className={cn(
        'touch-target hover:bg-sidebar-accent hover:text-sidebar-accent-foreground flex size-5 shrink-0 items-center justify-center rounded-md pointer-coarse:size-9',
        className,
      )}
    >
      <Plus className="size-3.5" aria-hidden />
    </button>
  )
}

/**
 * Everything the tree cannot say for itself: the first load, the three ways of
 * having nothing to show, and a quiet note when what is shown is old.
 *
 * The distinction that matters is between *no panes* and *no answer*. An empty
 * tmux server is a 200 with zero rows and is not a fault; a failed poll with
 * rows behind it must leave those rows alone; a failed poll with nothing behind
 * it is the only case where the sidebar has genuinely nothing to render.
 */
function SidebarStatus({
  snapshot,
  onRefresh,
  onIntent,
  hasTree,
}: {
  snapshot: SnapshotState
  onRefresh: () => void
  onIntent: (intent: MenuIntent) => void
  hasTree: boolean
}) {
  const { loaded, stale, error, unauthorized } = snapshot

  // Hidden in the collapsed rail: none of it fits in 3rem, and the tree beside
  // it is reduced to icons anyway.
  const box = 'px-3 py-2 text-xs group-data-[collapsible=icon]:hidden'

  if (unauthorized) {
    return (
      <div className={box} role="status">
        <p className="text-sidebar-foreground font-medium">This device is no longer enrolled</p>
        <p className="text-sidebar-foreground/70 mt-1">
          Its access was revoked, or the cookie expired. Enroll again from the host with{' '}
          <code className="font-mono">tmux-web enroll</code>.
        </p>
      </div>
    )
  }

  if (!loaded) {
    return error ? (
      <div className={box} role="status">
        <p className="text-sidebar-foreground flex items-center gap-1.5 font-medium">
          <TriangleAlert className="size-3.5" aria-hidden />
          Cannot read tmux
        </p>
        <p className="text-sidebar-foreground/70 mt-1 break-words">{error}</p>
        <RetryButton onRefresh={onRefresh} />
      </div>
    ) : (
      // First load. Skeletons rather than "Loading…" because the tree they
      // stand in for arrives within one poll.
      <div className="px-2 py-1" aria-hidden>
        <SidebarMenu>
          {[0, 1, 2].map((i) => (
            <SidebarMenuItem key={i}>
              <SidebarMenuSkeleton showIcon />
            </SidebarMenuItem>
          ))}
        </SidebarMenu>
      </div>
    )
  }

  if (!hasTree) {
    return (
      <div className={box} role="status">
        <p className="text-sidebar-foreground font-medium">No tmux session</p>
        {/*
          v1 could only tell you to go and start one over SSH, because it had no
          endpoint that could. It has one now, and this is the case the design
          calls out as the one with nothing to right-click: an empty tmux
          server, reachable from a phone that has no shell on this host at all.
        */}
        <p className="text-sidebar-foreground/70 mt-1">
          Nothing is running on this host yet. Start one here, or over SSH with{' '}
          <code className="font-mono">tmux new -s work</code>.
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => onIntent({ kind: 'prompt', prompt: newSessionPrompt() })}
            className="hover:bg-sidebar-accent hover:text-sidebar-accent-foreground mt-2 inline-flex items-center gap-1.5 rounded-md border px-2 py-1 font-medium"
          >
            <Plus className="size-3" aria-hidden />
            New session
          </button>
          <RetryButton onRefresh={onRefresh} />
        </div>
      </div>
    )
  }

  if (stale) {
    return (
      <div className={`${box} text-sidebar-foreground/70`} role="status">
        <p className="flex items-center gap-1.5">
          <TriangleAlert className="size-3.5 shrink-0" aria-hidden />
          <span>Showing the last good state — tmux is not answering.</span>
        </p>
        {error && <p className="mt-1 break-words">{error}</p>}
      </div>
    )
  }

  return null
}

function RetryButton({ onRefresh }: { onRefresh: () => void }) {
  return (
    <button
      type="button"
      onClick={onRefresh}
      className="hover:bg-sidebar-accent hover:text-sidebar-accent-foreground mt-2 inline-flex items-center gap-1.5 rounded-md border px-2 py-1 font-medium"
    >
      <RefreshCw className="size-3" aria-hidden />
      Retry now
    </button>
  )
}

/**
 * The mark a row draws for what a pane is running, or null when nothing has one.
 *
 * Two tables, asked in order, and the order is not an accident: **an agent's
 * mark comes with a state dot and an editor's must not.** `AGENT_MARKS` is a
 * subset of Go's `tmux.Agents` -- the one list that gates capture, state and
 * logo together -- so a mark drawn from it sits beside a dot the daemon
 * computed. `EDITOR_MARKS` is disjoint from that list by construction and by
 * test: the daemon never classifies a vim pane, `agentState` is `""` for it,
 * and `RowIcon` therefore renders the mark with no dot and no corner to hang
 * one in. Identity, and nothing about who needs you. See `EditorIcon`.
 *
 * `Object.hasOwn` rather than `in` for both: `in` walks the prototype, so a
 * pane whose command happened to be `toString` would take the branch and be
 * handed a function to draw.
 *
 * Null, not an empty element, for everything else -- a shell is a shell, and
 * `RowIcon` reserves no gutter for a mark that is not there.
 */
function paneMark(command: string): ReactNode {
  if (Object.hasOwn(AGENT_MARKS, command)) return <AgentIcon command={command} />
  if (Object.hasOwn(EDITOR_MARKS, command)) return <EditorIcon command={command} />
  return null
}

/**
 * The window names tmux hands out for free, which identify nothing.
 *
 * tmux names a new window after the command that created it, and with
 * `automatic-rename off` -- a common, deliberate setting, since it is what
 * stops tmux overwriting a name you *did* choose -- that first name is the name
 * forever. Every window started from a shell and never renamed therefore reads
 * `zsh`, whatever has been running in it since.
 *
 * **Exact, case-sensitive, untrimmed equality against this set, and nothing
 * looser.** Not `includes`, not a prefix, not a lowercased compare: a false
 * positive silently replaces a name somebody chose on purpose, and `zsh-notes`,
 * `fish tank` and `Zsh` are all names somebody chose. The cost of the rule
 * being too narrow is a row that looks exactly as it does today.
 *
 * Conservative for the same reason: the eight below are the shells a login
 * shell realistically is. A shell wrapper, a `-zsh` login spelling or anything
 * else can be added when it is *seen*, not because it is plausible.
 *
 * **The one case this cannot tell apart** is a window a human deliberately
 * named `zsh`. tmux keeps no record of who set a window name, so nothing here
 * can distinguish it, and it loses the name it was given. Accepted rather than
 * worked around: the machinery to tell the two apart does not exist on either
 * side of the wire, and the row it costs is one rename away from being right.
 */
const SHELL_WINDOW_NAMES = new Set(['zsh', 'bash', 'fish', 'sh', 'dash', 'ksh', 'tcsh', 'csh'])

/**
 * What a window row's first line calls this window, and whether it had to
 * borrow the answer.
 *
 * The name tmux holds, unless that name is nothing but a shell's -- in which
 * case the row shows the **command of the pane a click on it would land in**,
 * which for the single-pane window this mostly happens to is exactly what the
 * window is.
 *
 * A split window shows that same pane's command and not a list of all of them:
 * the panes have rows of their own directly underneath, so listing them here
 * prints that list twice, and no summary of two programs fits in the width a
 * name has. The row and the click agreeing is worth more than either
 * alternative -- which is why the pane is looked up by the id `windowTarget`
 * answers with, the very call the click sends, rather than by re-deriving
 * "tmux's active pane, else the first" a second time beside it. Two spellings
 * of that rule is one more than can ever disagree.
 *
 * Deliberately *not* the activity or the title. Both already have a line of
 * their own on the row below the name, and the agent's mark beside it already
 * says which agent this is; the first line's job is identity, and the command
 * is the one piece of identity nothing else on the row is carrying.
 *
 * **`command` is set only when the name was actually replaced**, which is what
 * suppresses the duplicate capsule -- and why a window named `zsh` that really
 * is running `zsh` renders exactly as it always has: there is nothing new to
 * say, so nothing changes. An empty command is nothing new either.
 *
 * Display only, and keyed on nothing but the name in this poll: rename the
 * window and the very next snapshot drops the fallback, with no memory to
 * clear. What the menus, the kill dialog and the palette act on is
 * `window.name` off the node, which this never touches -- so a window renamed
 * *to* `zsh` is still renameable, and renaming it targets `zsh`.
 */
function windowDisplay(window: WindowNode): { name: string; command?: string } {
  if (!SHELL_WINDOW_NAMES.has(window.name)) return { name: window.name }
  const clicked = windowTarget(window)
  const command = window.panes.find((p) => p.paneId === clicked)?.command.trim() ?? ''
  if (command === '' || command === window.name) return { name: window.name }
  return { name: command, command }
}

/**
 * A pane title that is only a hostname: one token of the characters a hostname
 * is made of, and nothing else.
 *
 * tmux gives every pane the machine's hostname as its title and leaves it there
 * until something sets one, so a sidebar that showed titles unconditionally
 * would print the same word down every shell row -- the field would cost a row
 * of width to say where you already know you are. Nothing else about a title
 * distinguishes the default from a real one; it is not empty and it is not the
 * command.
 *
 * Narrow on purpose: it suppresses `laptop` and `build-box.local` but not
 * `~/devel/tmux-web` or `✳ Thinking`, so the only titles it can lose are
 * single bare words, and losing one costs the command that was there before.
 */
const HOSTNAME_LIKE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

/**
 * Each agent's own branding, at the head of the titles it writes.
 *
 * The row already says which agent this is: `AgentIcon` draws the project's own
 * mark a few pixels to the left of this text. Saying it again in words spends
 * the *front* of a 16rem line repeating the icon -- and the front of the line is
 * the half that survives the ellipsis, so the redundant characters are the ones
 * that always show and the useful ones are what gets cut.
 *
 * Keyed by `pane_current_command`, and a subset of Go's `tmux.Agents` exactly as
 * `AGENT_MARKS` is: a pane that is not a known agent has its title left alone.
 * That is not a formality. A shell sitting where an agent last ran keeps the
 * agent's title -- `zsh` titled `π - browsers` is an observed row, not a
 * hypothetical -- and that row has no mark beside it, so there is nothing there
 * for the branding to be redundant with.
 *
 * Each entry is the branding *without* its trailing space; the separator is the
 * matching rule's, not the table's, so that a title trimmed down to nothing but
 * its branding still matches. See `withoutAgentPrefix`.
 *
 * ## Where each entry came from
 *
 * Every string below was read out of the binary that writes it and checked
 * against the bytes of a live pane title, because a prefix table that is a
 * little bit wrong either does nothing or eats a word.
 *
 * **claude** -- `claude.exe` is Bun-compiled but its JS is literal inside, and
 * it builds the title as `` `${frame} ${text}` `` out of
 * `var eD=["◐","◑"],tD="✳"`: `tD` when it is holding still, `eD[n]` when it is
 * animating, a frame every 960ms. Under a multiplexer the animation is gated
 * off and the title holds at `✳` -- which is what sampling the live panes gave,
 * 1500 reads of `#{pane_title}` over ten minutes with both claude panes mid-run
 * and `✳` every time. That gate is a feature flag, so the two animated frames
 * are listed anyway: the prefix coming back the moment an agent starts working
 * is precisely the moment it is being looked at.
 *
 * The rest -- `· ✢ ✶ ✻ ✽` -- are the frames of the *in-pane* spinner in the
 * same binary (three arrays of them, one per terminal). That is where the
 * `✻ ✽ ✳ ✶` set in the report comes from; whether a build ever drove the title
 * off it or the report is reading the glyph on the `Ruminating…` line instead,
 * this file has no evidence either way, and it does not need any: five strings
 * cost nothing and make the entry version-proof in both directions. Note the
 * design doc's own correction on the same glyph -- a `✳` that is *assumed* to
 * animate has already been wrong here once, so the safe move is to cover the
 * set and pin it.
 *
 * Not `*`. The same spinner has an ASCII-asterisk frame for terminals that are
 * not ghostty, and it has never been a title glyph. A line of prose that opens
 * `* ` is ordinary; a line that opens `✻ ` is not. It is the one candidate that
 * could take a word off a real title, and it buys nothing observable.
 *
 * **opencode** -- `` setTerminalTitle(`OC | ${title}`) ``, an ASCII pipe, which
 * is what the live pane's title bytes say too (`4f 43 20 7c 20`). The report
 * quotes it with a box-drawing `│`; nothing ships that today, but one extra
 * string makes sure a font that draws `|` like `│` cannot turn a mis-read into
 * a bug.
 *
 * **pi** -- `APP_TITLE` is `"π"` and the title is `` `${APP_TITLE} - ${cwd}` ``,
 * so `π -` (live bytes `cf 80 20 2d 20`). `APP_TITLE` becomes the *configured*
 * name when pi is renamed in its config, and that name is unknowable from here,
 * so a renamed pi keeps its whole title. Showing a prefix is a much smaller
 * failure than guessing at one.
 */
export const AGENT_TITLE_PREFIXES: Record<string, readonly string[]> = {
  claude: ['✳', '◐', '◑', '·', '✢', '✶', '✻', '✽'],
  opencode: ['OC |', 'OC │'],
  pi: ['π -'],
}

/**
 * A title with its agent's branding taken off the front, or the title unchanged.
 *
 * **One prefix, matched literally, only for the agent that writes it, and only
 * where a space or the end of the title follows it.** No character class and no
 * repetition: `✳ ✻ done` loses the `✳` and keeps the `✻`, `✱ done` keeps its
 * glyph because `✱` is not `✳`, `✳done` keeps its because nothing separates the
 * two, and `π - x` on a claude pane keeps its because claude does not write it.
 * Getting a redundant glyph off the front of a row is worth a little; taking the
 * first word off a real title is worth a good deal less than nothing, and a rule
 * loose enough to do the first is loose enough to do the second.
 *
 * "Or the end of the title" is what makes `π - `, whose caller has already
 * trimmed it to `π -`, come back as the empty string rather than as itself --
 * which is the answer `paneText` needs in order to fall back rather than render
 * a blank line.
 *
 * `Object.hasOwn` rather than a bare lookup: a command is whatever binary the
 * user happened to run, and `constructor` is a legal filename.
 */
function withoutAgentPrefix(title: string, command: string): string {
  if (!Object.hasOwn(AGENT_TITLE_PREFIXES, command)) return title
  for (const prefix of AGENT_TITLE_PREFIXES[command]) {
    if (!title.startsWith(prefix)) continue
    const rest = title.slice(prefix.length)
    if (rest === '') return ''
    if (rest.startsWith(' ')) return rest.trim()
  }
  return title
}

/** What a pane row says about itself, and which line it says it on. */
interface PaneText {
  text: string
  /**
   * A user label to sit beside the row's name on the first line.
   *
   * Set only when the label and the agent's activity both exist: the label
   * wins the *precedence* -- it is a name the user gave this pane on purpose --
   * but the row has two lines, and making the label take the second one would
   * throw away the activity readout that is the whole point of the feature.
   * Identity on the first line, description on the second.
   */
  label?: string
  /**
   * The native tooltip, when the row has more to say than it shows. A blocked
   * agent's question always does -- its choices are what you need in order to
   * decide whether it is worth switching to -- and a title does whenever it is
   * cut, which the row cannot know and does not have to: the attribute costs
   * nothing when the text happens to fit.
   */
  tooltip?: string
  /**
   * The text is `pane_current_command` -- a program name, not prose someone
   * wrote. That is what decides the whole layout of the row: it keeps the
   * monospaced capsule, on the same line as the name, and gets no tooltip of
   * its own -- a command is one short word, and on a pane row what the row's
   * own `title=` already says (the pane id and index) is more use than
   * repeating it.
   */
  fromCommand: boolean
}

/**
 * What a pane row says: **question, else label, else activity, else title, else
 * command** -- and, when a label and an activity both exist, both of them.
 *
 * The label is a name the user gave this pane and wins outright, including over
 * a title a program is rewriting underneath it and over the activity an agent
 * is reporting -- that is the whole point of having one. (Nothing sets a label
 * from the browser until the rename task; `tmux set -p @tmux_web_label` already
 * does, and the field is already on the wire, so the order is honoured now
 * rather than left as a field that is read and ignored.) But winning the
 * precedence is not the same as taking the second line: where there is an
 * activity to show, the label rides beside the name instead and the activity
 * keeps the line below it. Nothing is dropped, which is what the precedence on
 * its own did to whichever of the two lost.
 *
 * The activity is the agent's own account of what it is doing right now, from
 * its integration -- and it outranks the title because the title is not that.
 * All three agents write a title once and leave it; see the note at the top of
 * this file. An activity that is blank or all whitespace is not an activity:
 * it falls straight through to the title, because a dim, empty second line is
 * a worse row than no second line.
 *
 * A title has to earn the row. Claude Code sets it to what it is working on,
 * which is far better than three rows all reading `claude`, but two kinds of
 * title say nothing the row does not already say: the hostname every untouched
 * pane carries, and a title that is just the command again. Both fall through
 * to the command, so those rows look exactly as they did before this existed --
 * one line, one capsule -- and only the rows with something to say grow one.
 *
 * ## Earned on the raw title, shown without the branding
 *
 * A title that earns the row then loses its agent's own prefix -- see
 * `AGENT_TITLE_PREFIXES`. Both of the tests above are made against the title
 * tmux reported, deliberately, and only the *display* is stripped: `π - master`
 * earns its row because `π - master` has a space in it, and re-testing the
 * `master` that is left would fail the hostname rule and drop the row back to a
 * `pi` capsule -- losing the one word it had to say to a rule written for
 * `laptop`.
 *
 * The one thing stripping may not do is empty the row. A title that is nothing
 * but branding -- `π - `, a pi with no session yet -- has nothing left once the
 * branding goes, so it falls through to the command, the same fallback the
 * hostname and the echoed command already take. A dim, empty second line would
 * be a worse row than the glyph was.
 *
 * Nothing else on the way in is touched. A label is the user's own words and a
 * blocked question is the agent's own, quoted; neither is branding, and neither
 * is something this may edit.
 */
function paneText(
  pane: Pick<PaneNode, 'command' | 'title' | 'label' | 'activity' | 'agentState' | 'question'>,
): PaneText {
  // A blocked agent's own words outrank both. The whole app exists to answer
  // "which one needs me, and for what", and once one of them is asking, the
  // question is the answer -- the identity is still in the window row above it
  // and in the agent's mark beside it. Only when the daemon actually read the
  // dialog: detection and extraction are separate, so a restyled approval box
  // costs the quote and keeps the state.
  if (pane.agentState === 'blocked' && pane.question && pane.question.text.trim() !== '') {
    const text = pane.question.text.trim()
    return {
      text,
      fromCommand: false,
      tooltip: questionTooltip(text, pane.question),
    }
  }

  const label = pane.label.trim()
  const activity = pane.activity.trim()

  // The label outranks the activity, and takes the first line rather than the
  // second when there is an activity to put there. `undefined` rather than `''`
  // for the lone-activity case: a row with no label must render no label
  // element at all, not an empty one beside the name.
  if (activity !== '')
    return {
      text: activity,
      label: label === '' ? undefined : label,
      fromCommand: false,
      tooltip: activity,
    }
  if (label !== '') return { text: label, fromCommand: false, tooltip: label }

  const title = pane.title.trim()
  const command = pane.command.trim()
  if (title !== '' && !HOSTNAME_LIKE.test(title) && title.toLowerCase() !== command.toLowerCase()) {
    const text = withoutAgentPrefix(title, command)
    if (text !== '') return { text, fromCommand: false, tooltip: text }
  }
  return { text: pane.command, fromCommand: true }
}

/**
 * A pane row's text: the name, and what the pane is doing under it.
 *
 * One line or two, decided by `paneText` and by nothing else. A command shares
 * the first line with the name, in the capsule it has always had; a title takes
 * a second line to itself.
 *
 * The two lines are one column so that the name truncates against the same edge
 * the title does, and so the row's leading icon centres against the pair rather
 * than against the first line. `min-w-0` on both is what lets either of them
 * truncate at all: a flex item's floor is its content, so without it a long
 * title would push the row wider than the sidebar instead of being cut.
 */
function PaneLines({
  pane,
  name,
  commandWidth,
  pairWidth,
  afterName,
  nameCommand,
}: {
  pane: PaneNode
  name: string
  /** How much of the first line the capsule may take, before the name gives way. */
  commandWidth: string
  /**
   * How much of the first line the capsule and the branch may take *between
   * them*.
   *
   * The row's, not the chips': a pane that is its own window sits one nesting
   * level up and has roughly 49px more line than a pane inside a split, so the
   * two depths cannot share one number. On the deeper row this is the binding
   * constraint; on the shallower one it is the capsule's own `max-w-32` again,
   * which is to say it adds nothing until there is a branch to share with.
   */
  pairWidth: string
  /** The tmux-active marker, on a split window's pane rows. */
  afterName?: ReactNode
  /**
   * The command the row's *name* has already borrowed, when the window was
   * named after a shell -- see `windowDisplay`. The capsule is dropped when it
   * would be that same word again, and only then: the two are otherwise
   * different answers and both are worth their space.
   */
  nameCommand?: string
}) {
  const { text, label, fromCommand, tooltip } = paneText(pane)
  const showCommand = fromCommand && text !== nameCommand
  // The branch is a fact about the pane's directory and is drawn whenever there
  // is one, on nothing else. Not "where the capsule did not": `paneText` takes
  // its top rung exactly when the agent is blocked, so a chip filling the
  // capsule's gap would appear the moment an un-integrated agent asked a
  // question and vanish when the block cleared -- a row element moving on agent
  // state, and worse, on *which authority* is reporting it. The chip changes
  // when the pane changes directory and at no other time.
  const branch = pane.branch.trim()
  return (
    <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
      {/* `gap-1.5` rather than the `gap-2` the line had when the capsule was
          the only thing on its right: three gaps at 8px cost 6px the name floor
          needs once there are two chips. See the pair below. */}
      <span data-row-top className="flex min-w-0 items-center gap-1.5">
        <span className="truncate">{name}</span>
        {label !== undefined && (
          // Identity, beside the identity above it -- the second line is the
          // activity's. Quieter than the window name so that the tree still
          // reads by scanning the names, and `truncate` so that a long label
          // is cut here rather than widening the sidebar.
          <span
            data-row-label
            className="text-sidebar-foreground/70 truncate text-xs font-normal"
            title={label}
          >
            {label}
          </span>
        )}
        {afterName}
        {(showCommand || branch !== '') && (
          // One capped box rather than two chips each holding a `max-w` the row
          // cannot pay: a split window's first line is about 150px all in, and
          // two `max-w-24` chips want 192 of it. Capping the *pair* is what
          // makes them trade against each other; without it each child keeps
          // its own width, the row overflows, and `SidebarMenuSubButton`'s
          // `overflow-hidden` silently eats whichever chip is outermost.
          //
          // `shrink` on the children is load-bearing for the same reason:
          // `Badge`'s base class string is `shrink-0`, so a cap on this box
          // would otherwise constrain nothing at all.
          <span data-row-chips className={cn('ml-auto flex min-w-0 items-center gap-1', pairWidth)}>
            {showCommand && (
              // Unchanged, deliberately: a command is a program's name, and a
              // row running `zsh` should go on looking exactly like a row
              // running `zsh`. The distinction between "this is a process" and
              // "this is what an agent is doing" is carried by the shape of the
              // row.
              <Badge
                variant="secondary"
                className={cn('min-w-0 shrink justify-start font-mono', commandWidth)}
              >
                <span className="truncate">{text}</span>
              </Badge>
            )}
            {branch !== '' && (
              // `outline` rather than the capsule's `secondary`: the two sit
              // side by side and answer different questions, and two filled
              // chips on one line read as one wrapped value. Outermost, because
              // the row is clipped from its right edge and the branch is the
              // half a cramped row can best afford to lose.
              //
              // `max-w-16` is four-fifths of the pair, so a long branch cannot
              // squeeze the capsule out of existence; `commandWidth` stops
              // binding once the pair's cap does.
              <Badge
                data-row-branch
                variant="outline"
                className="min-w-8 max-w-16 shrink-[999] justify-start font-mono"
                title={branch}
              >
                {/* Inside, because the badge is a flex box and cuts its text at
                    both ends without an ellipsis. */}
                <span className="truncate">{branch}</span>
              </Badge>
            )}
          </span>
        )}
      </span>
      {!fromCommand && (
        <span
          // `.row-line` is the clip, the ellipsis and the hover marquee, all of
          // which are CSS -- see index.css. Dimmer *and* a step smaller than the
          // name above: the name is the identity and this is the description,
          // and the tree is read by scanning the names.
          className="row-line text-sidebar-foreground/60 text-xs leading-tight font-normal"
          title={tooltip}
        >
          {/* The element the marquee moves. It has to be a child of the clip:
              one box cannot both hide its overflow and slide inside itself. */}
          <span>{text}</span>
        </span>
      )}
    </span>
  )
}

/**
 * The choices, under the question, in the one tooltip the second line can carry.
 *
 * A native `title` is what the rest of this file already uses for the overflow
 * of a truncated line, and it is the only tooltip a row can have without
 * fighting the `title=` the row itself sets. Newlines are honoured by every
 * browser's implementation of it. It is also the whole of what a reduced-motion
 * reader gets in place of the marquee, and the whole of what a phone gets in
 * place of the hover -- which is why it is set on every title, cut or not.
 *
 * The choices are what make the question actionable -- "Yes / Yes, and don't
 * ask again / No" tells you whether this is a decision or a formality -- but
 * they are far too wide for a 16rem sidebar, so they live here rather than in
 * the row.
 */
function questionTooltip(text: string, question: SnapshotQuestion): string {
  const choices = question.choices ?? []
  return choices.length === 0 ? text : `${text}\n\n${choices.join('\n')}`
}

/**
 * How each state looks and what it is called.
 *
 * Colour is the glance and the label is the answer: the dot is 8px and carries
 * no text, so `aria-label` is the whole of what a screen reader gets and
 * `title` is the whole of what a user who cannot tell amber from emerald gets.
 * Never colour alone.
 *
 * `working` is the only one that moves. A pulse on `blocked` would be louder
 * than the state that is actually waiting on nobody, and four animated dots in
 * a sidebar is a slot machine.
 */
const STATE_TONE: Record<DisplayState, { className: string; label: string }> = {
  blocked: {
    className: 'bg-amber-500',
    label: 'blocked — waiting for an answer',
  },
  done: {
    className: 'bg-emerald-500',
    label: 'done — finished since you last looked',
  },
  working: { className: 'bg-sky-500 animate-pulse', label: 'working' },
  idle: { className: 'bg-sidebar-foreground/30', label: 'idle' },
}

/**
 * One state dot, or nothing at all.
 *
 * `""` renders nothing, and that is the rule the whole feature rests on: it
 * means the daemon computed no state -- the pane is not a known agent, or the
 * poll was taken with no browser connected -- and a dot there would be a claim
 * about a pane nothing looked at. A shell gets no dot.
 */
function StateDot({ state, className }: { state: DisplayState | ''; className?: string }) {
  if (state === '') return null
  const tone = STATE_TONE[state]
  return (
    <span
      // The hook every test in this file uses, and the one thing about the dot
      // that is not a colour.
      data-agent-state={state}
      className={cn('size-2 shrink-0 rounded-full', tone.className, className)}
      // role="img" is what gives an empty span a name a screen reader will
      // read; aria-label alone on a generic element is ignored.
      role="img"
      aria-label={tone.label}
      title={tone.label}
    />
  )
}

/**
 * A row's leading icon with its state dot on the corner.
 *
 * The dot rides the icon rather than sitting at the end of the row because the
 * end of the row is not there when the sidebar is collapsed: shadcn shrinks a
 * menu button to `size-8` with `overflow-hidden`, so everything after the first
 * 16px is clipped. This keeps "which project needs me" answerable from the icon
 * rail, which is the case the roll-up exists for. The 4px overhang stays inside
 * the button's own 8px padding, so it survives that clip.
 *
 * `icon` is null for a pane running something with no mark: an element that
 * renders nothing is still an element, and reserving a 16px gutter on every
 * shell row for one would be worse than the dot moving 16px left.
 */
function RowIcon({ state, icon }: { state: DisplayState | ''; icon: ReactNode }) {
  // Nothing to hang a dot on, or no dot to hang: both render exactly what came
  // in, so a row with no agent in it is the row it was before this existed.
  if (state === '') return <>{icon}</>
  if (!icon) return <StateDot state={state} />
  return (
    <span className="relative flex size-4 shrink-0 items-center justify-center">
      {icon}
      <StateDot state={state} className="absolute -right-1 -bottom-1" />
    </span>
  )
}

export default AppSidebar
