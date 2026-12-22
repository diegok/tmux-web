/** What a phone gets over the terminal: keys, answers and the way to the next question. */

import path from 'node:path'

import type { Page } from '@playwright/test'

import { BASE_SESSION, enroll, expect, focusTerminal, openReplyBox, replyBox, test } from './harness'

const HEIGHT = 844
const BLOCKED = path.resolve('internal/tmux/testdata/claude-blocked.txt')

test.use({ viewport: { width: 390, height: HEIGHT }, hasTouch: true, isMobile: true })

const keys = (page: Page) => page.getByRole('toolbar', { name: 'Terminal keys' })
const terminalHasFocus = (page: Page) =>
  page.evaluate(() => document.activeElement?.closest('.wterm') != null)

test('the keys reach the pane, keep the keyboard and leave tmux its size', async ({ page, tmuxWeb }) => {
  await enroll(page, tmuxWeb, 'phone')
  await expect(keys(page)).toHaveCount(0)
  const size = () =>
    tmuxWeb.tmux('display-message', '-p', '-t', BASE_SESSION, '#{window_width}x#{window_height}')
  await expect.poll(size).not.toBe('120x40')
  const before = size()

  await focusTerminal(page)
  await expect(keys(page)).toBeVisible()
  // The prompt of a full screen is above the bar and not under it.
  await page.keyboard.type('seq 1 200\n')
  await expect(page.getByText('200', { exact: true })).toBeVisible()
  await expect
    .poll(async () => {
      // Null while its row is being redrawn.
      const cursor = await page.locator('.wterm .term-cursor').boundingBox()
      const bar = await keys(page).boundingBox()
      return cursor !== null && bar !== null && cursor.y + cursor.height <= bar.y
    })
    .toBe(true)

  await page.keyboard.type('cat -v\n')
  // One at a time: tmux takes an Escape with a key right behind it for Alt.
  const screen = () => tmuxWeb.tmux('capture-pane', '-p', '-t', BASE_SESSION)
  for (const [name, shown] of [
    ['Escape', '^['],
    ['Shift Tab', '^[^[[Z'],
    ['Up', '^[^[[Z^[[A'],
    ['Enter', '^[^[[Z^[[A\n^[^[[Z^[[A'],
  ]) {
    await keys(page).getByRole('button', { name, exact: true }).tap()
    await expect.poll(screen).toContain(shown)
  }
  expect(await terminalHasFocus(page)).toBe(true)

  // Ctrl with a letter of the row, and then with one that is typed.
  const foreground = () =>
    tmuxWeb.tmux('display-message', '-p', '-t', BASE_SESSION, '#{pane_current_command}')
  await expect.poll(foreground).toBe('cat')
  await keys(page).getByRole('button', { name: 'Control', exact: true }).tap()
  await keys(page).getByRole('button', { name: 'Control C' }).tap()
  await expect.poll(foreground).not.toBe('cat')
  await page.keyboard.type('cat\n')
  await expect.poll(foreground).toBe('cat')
  await keys(page).getByRole('button', { name: 'Control', exact: true }).tap()
  await page.keyboard.type('c')
  await expect.poll(foreground).not.toBe('cat')

  // Longer than the resize debounce, for one that should never be sent.
  await page.waitForTimeout(600)
  expect(size()).toBe(before)
})

test('the counter goes to the blocked agent and a button answers it', async ({ page, tmuxWeb }) => {
  await enroll(page, tmuxWeb, 'phone')
  const next = page.getByRole('button', { name: /needs an answer/ })
  await expect(next).toHaveCount(0)

  const claude = tmuxWeb.fakeAgent('claude')
  const pane = tmuxWeb.tmux(
    'new-window', '-d', '-P', '-F', '#{pane_id}', '-t', BASE_SESSION, '-n', 'agent',
    `cat '${BLOCKED}'; exec '${claude}'`,
  )
  await next.tap()
  await expect(next).toHaveCount(0)

  const answers = page.getByRole('group', { name: 'Answer the agent' })
  await expect(answers.getByRole('button')).toHaveCount(3)
  const threes = () => (tmuxWeb.tmux('capture-pane', '-p', '-t', pane).match(/3/g) ?? []).length
  const before = threes()
  await answers.getByRole('button', { name: '3. No' }).tap()
  await expect.poll(threes).toBe(before + 1)
  expect(await terminalHasFocus(page)).toBe(false)
})

test('a finger can open a row menu without holding the row down', async ({ page, tmuxWeb }) => {
  await enroll(page, tmuxWeb, 'phone')
  await page.getByRole('button', { name: 'Toggle Sidebar' }).first().tap()
  await page.getByRole('button', { name: /^Manage \d/ }).tap()
  const menu = page.getByRole('menu')
  await expect(menu.getByRole('menuitem', { name: /Split right/ })).toBeVisible()
  const box = (await menu.boundingBox())!
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(390)
})

test('signing out asks first', async ({ page, tmuxWeb }) => {
  await enroll(page, tmuxWeb, 'phone')
  await page.getByRole('button', { name: 'Toggle Sidebar' }).first().tap()
  await page.getByRole('button', { name: /connected/ }).tap()
  await page.getByRole('menuitem', { name: 'Sign out…' }).tap()
  const dialog = page.getByRole('dialog', { name: /Sign out .*\?/ })
  await dialog.getByRole('button', { name: 'Cancel' }).tap()
  await expect(dialog).toHaveCount(0)
  expect(tmuxWeb.devices()).toHaveLength(1)
})

test('closing the reply box does not raise the keyboard again', async ({ page, tmuxWeb }) => {
  await enroll(page, tmuxWeb, 'phone')
  await openReplyBox(page)
  await page.getByRole('button', { name: 'Reply box' }).tap()
  await expect(replyBox(page)).toHaveCount(0)
  expect(await terminalHasFocus(page)).toBe(false)
})

test('the scrollback opens at its end', async ({ page, tmuxWeb }) => {
  await enroll(page, tmuxWeb, 'phone')
  tmuxWeb.tmux('send-keys', '-t', BASE_SESSION, 'seq 1 300', 'Enter')
  await expect(page.getByText('300', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: /Jump/ }).tap()
  await page.getByRole('option', { name: /Scrollback/ }).tap()
  const text = page.getByRole('dialog').locator('pre')
  await expect(text).toContainText('300')
  const below = () => text.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
  await expect.poll(below).toBeLessThan(2)
  expect(await text.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
})
