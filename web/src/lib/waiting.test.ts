import { describe, expect, it } from 'vitest'

import { answersFor, waitingAgents } from './waiting'
import type { PaneNode, SessionNode } from './useSnapshot'

const pane = (paneId: string, agentState: string, more: Partial<PaneNode> = {}) =>
  ({ paneId, agentState, command: 'claude', ...more }) as PaneNode
const session = (key: string, panes: PaneNode[], appOnly = false) =>
  ({ key, appOnly, windows: [{ panes }] }) as unknown as SessionNode

describe('waitingAgents', () => {
  const groups = [
    session('a', [pane('%1', 'blocked'), pane('%2', 'working'), pane('%3', 'blocked')]),
    session('b', [pane('%4', 'blocked')]),
    session('gone', [pane('%5', 'blocked')], true),
  ]

  it('goes round every waiting agent, leaving out the one on screen', () => {
    expect(waitingAgents(groups, '%1')).toEqual({ count: 2, next: { paneId: '%3', groupKey: 'a' } })
    expect(waitingAgents(groups, '%3').next?.paneId).toBe('%4')
    expect(waitingAgents(groups, '%4').next?.paneId).toBe('%1')
    expect(waitingAgents(groups, null)).toMatchObject({ count: 3, next: { paneId: '%1' } })
  })

  it('has nowhere to go when the only one is on screen', () => {
    expect(waitingAgents([session('a', [pane('%1', 'blocked')])], '%1')).toEqual({
      count: 0,
      next: null,
    })
  })
})

describe('answersFor', () => {
  const question = { text: 'Proceed?', choices: ['Yes', 'No'] }
  it('numbers the choices as claude does', () => {
    expect(answersFor(pane('%1', 'blocked', { question }))).toEqual([
      { number: 1, text: 'Yes' },
      { number: 2, text: 'No' },
    ])
  })
  it('offers none where a digit is not an answer', () => {
    expect(answersFor(pane('%1', 'blocked', { question, command: 'pi' }))).toEqual([])
    expect(answersFor(pane('%1', 'working', { question }))).toEqual([])
    expect(answersFor(pane('%1', 'blocked'))).toEqual([])
    expect(answersFor(null)).toEqual([])
  })
})
