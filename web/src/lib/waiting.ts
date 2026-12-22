/** Which agents are waiting for an answer, and which of them comes next. */

import type { PaneNode, SessionNode } from './useSnapshot'

export interface WaitingPane {
  paneId: string
  groupKey: string
}

export interface Waiting {
  /** Agents waiting somewhere other than on screen. */
  count: number
  /** The first of them after the pane on screen, in the sidebar's order. */
  next: WaitingPane | null
}

export function waitingAgents(groups: readonly SessionNode[], activePane: string | null): Waiting {
  const before: WaitingPane[] = []
  const after: WaitingPane[] = []
  let passed = false
  for (const session of groups) {
    for (const pane of session.windows.flatMap((w) => w.panes)) {
      if (pane.paneId === activePane) passed = true
      // An orphaned session cannot be attached to, so it is not offered.
      else if (pane.agentState === 'blocked' && !session.appOnly)
        (passed ? after : before).push({ paneId: pane.paneId, groupKey: session.key })
    }
  }
  const order = [...after, ...before]
  return { count: order.length, next: order[0] ?? null }
}

/** One answer that a single key gives. */
export interface Answer {
  number: number
  text: string
}

/**
 * The answers to offer as buttons: Claude's, whose menu takes the number of a
 * choice. The daemon has the same rule, and the last word; see `Client.Answer`.
 */
export function answersFor(pane: PaneNode | null): Answer[] {
  if (pane?.agentState !== 'blocked' || pane.command !== 'claude') return []
  return (pane.question?.choices ?? []).slice(0, 9).map((text, i) => ({ number: i + 1, text }))
}
