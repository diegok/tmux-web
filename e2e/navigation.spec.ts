/**
 * Navigating means "I want to work in that pane", so the keyboard has to follow
 * -- from every door this app has, and past the focus trap that two of them put
 * in the way.
 *
 * On a laptop nothing here calls `focusTerminal()`: typing straight after the
 * pick is the assertion. On a phone the opposite is: focus raises a keyboard
 * over the pane, so it waits for a tap. It is read with `capture-pane`, because `document.activeElement`
 * cannot say *which* pane the bytes reached.
 */

import type { Page } from '@playwright/test'

import { BASE_SESSION, breadcrumb, enroll, expect, pill, replyBox, test, windowRow } from './harness'
import type { TmuxWeb } from './harness'

const OTHER_SESSION = 'other'

function addWindow(tmuxWeb: TmuxWeb, name: string): string {
  return tmuxWeb.tmux('new-window', '-d', '-P', '-F', '#{pane_id}', '-t', BASE_SESSION, '-n', name, 'sh')
}

function addSession(tmuxWeb: TmuxWeb, window: string): string {
  return tmuxWeb.tmux(
    'new-session', '-d', '-P', '-F', '#{pane_id}', '-s', OTHER_SESSION, '-n', window, 'sh',
  )
}

/** Type a command and expect its output -- not its echo -- in `pane` and in no other. */
async function typingReaches(page: Page, tmuxWeb: TmuxWeb, pane: string, tag: string): Promise<void> {
  await page.keyboard.type(`printf '${tag}-%s\\n' arrived\n`)
  await expect
    .poll(() => tmuxWeb.tmux('capture-pane', '-p', '-t', pane), {
      timeout: 5_000,
      message: `what was typed after the pick never reached ${pane}`,
    })
    .toContain(`${tag}-arrived`)
  for (const other of tmuxWeb.tmux('list-panes', '-a', '-F', '#{pane_id}').split('\n')) {
    if (other === pane) continue
    expect(tmuxWeb.tmux('capture-pane', '-p', '-t', other)).not.toContain(tag)
  }
}

const caretInTerminal = (page: Page) =>
  page.evaluate(() => document.activeElement?.closest('.wterm') != null)

async function pickInPalette(page: Page, row: RegExp): Promise<void> {
  await page.getByRole('button', { name: /Jump to/ }).click()
  await page.getByRole('option', { name: row }).click()
  await expect(page.locator('[data-slot="command-input"]')).toHaveCount(0)
}

test('a pane picked in the palette gets the keyboard, in this session and in another', async ({
  page,
  tmuxWeb,
}) => {
  const near = addWindow(tmuxWeb, 'near')
  const far = addSession(tmuxWeb, 'far')
  await enroll(page, tmuxWeb, 'laptop')

  await pickInPalette(page, /\d: near/)
  await expect(breadcrumb(page)).toContainText('near')
  await expect.poll(() => caretInTerminal(page)).toBe(true)
  await typingReaches(page, tmuxWeb, near, 'same-session')

  // A new socket this time. Typing waits for it because input is refused, by
  // design, until the pane has been selected on it.
  await pickInPalette(page, /\d: far/)
  await expect(breadcrumb(page)).toContainText('far')
  await expect(page.getByText('same-session-arrived')).toHaveCount(0)
  await expect(pill(page)).toHaveCount(0)
  await expect.poll(() => caretInTerminal(page)).toBe(true)
  await typingReaches(page, tmuxWeb, far, 'cross-session')
})

test('a ?session= pin holds until a click leaves it, and the click is not undone by a reload', async ({
  page,
  tmuxWeb,
}) => {
  // `aaa` sorts first, so it is where a tab that ignored its pin would go.
  const near = addWindow(tmuxWeb, 'near')
  tmuxWeb.tmux('new-session', '-d', '-s', 'aaa', '-n', 'first', 'sh')
  const far = addSession(tmuxWeb, 'far')
  await enroll(page, tmuxWeb, 'laptop')
  const attachedTo = () =>
    tmuxWeb
      .tmux('list-sessions', '-F', '#{session_name} #{session_group}')
      .split('\n')
      .filter((s) => s.startsWith('_web-'))
      .map((s) => s.split(' ')[1])

  // Pinned by id, which is not the group key the sidebar's rows carry.
  const id = tmuxWeb.tmux('display-message', '-p', '-t', `=${BASE_SESSION}:`, '#{session_id}')
  const pinned = `${tmuxWeb.baseURL}/?session=${encodeURIComponent(id)}`
  await page.goto(pinned)
  await expect(windowRow(page, 'far')).toBeVisible()
  await expect(pill(page)).toHaveCount(0)
  // No click: several polls, a reload, and it has not moved.
  await page.waitForTimeout(3_500)
  await page.reload()
  await expect(windowRow(page, 'far')).toBeVisible()
  await expect.poll(attachedTo).toEqual([BASE_SESSION])
  await expect(page).toHaveURL(pinned)

  // A click inside the pinned session goes there and leaves the pin alone.
  await windowRow(page, 'near').click()
  await expect(breadcrumb(page)).toContainText('near')
  await expect(pill(page)).toHaveCount(0)
  await typingReaches(page, tmuxWeb, near, 'inside-the-pin')
  await expect(page).toHaveURL(pinned)

  // A click in another session goes there, for real and for good.
  await windowRow(page, 'far').click()
  await expect(breadcrumb(page)).toContainText('far')
  await expect(page.getByText('inside-the-pin-arrived')).toHaveCount(0)
  await expect(pill(page)).toHaveCount(0)
  await typingReaches(page, tmuxWeb, far, 'left-the-pin')
  await expect(page).toHaveURL(`${tmuxWeb.baseURL}/`)

  await page.reload()
  await expect(page.getByText('left-the-pin-arrived').first()).toBeVisible()
  await expect.poll(attachedTo).toEqual([OTHER_SESSION])
})

test('hiding the reply box from the palette gives the keyboard back to the pane', async ({
  page,
  tmuxWeb,
}) => {
  await enroll(page, tmuxWeb, 'laptop')
  const pane = tmuxWeb.tmux('list-panes', '-t', BASE_SESSION, '-F', '#{pane_id}')

  await pickInPalette(page, /Show the reply box/)
  await expect(replyBox(page)).toBeFocused()
  await pickInPalette(page, /Hide the reply box/)
  await expect(replyBox(page)).toHaveCount(0)

  await expect.poll(() => caretInTerminal(page)).toBe(true)
  await typingReaches(page, tmuxWeb, pane, 'after-hide')
})

test('Ctrl+B is the tmux prefix and not a sidebar shortcut', async ({ page, tmuxWeb }) => {
  addWindow(tmuxWeb, 'near')
  await enroll(page, tmuxWeb, 'laptop')
  const sidebar = page.locator('[data-slot="sidebar"][data-state]')
  await expect(sidebar).toHaveAttribute('data-state', 'expanded')

  // Prefix, then `n`: only a prefix that reached tmux turns that into a move.
  await page.keyboard.press('Control+b')
  await page.keyboard.press('n')
  const webWindow = () =>
    tmuxWeb
      .tmux('list-sessions', '-F', '#{session_name} #{window_name}')
      .split('\n')
      .find((s) => s.startsWith('_web-'))
  await expect.poll(webWindow).toMatch(/ near$/)
  await expect(sidebar).toHaveAttribute('data-state', 'expanded')
})

test('a pane in another session, chosen in the scrollback panel, leaves the terminal unfocused', async ({
  page,
  tmuxWeb,
}) => {
  // The panel asks for no focus, and the cross-session path used to forget it:
  // the replay focused the terminal under the panel, which on a phone is the
  // soft keyboard. Counted rather than read afterwards, because the panel's
  // trap pulls the caret back within the same turn.
  const far = addSession(tmuxWeb, 'far')
  await enroll(page, tmuxWeb, 'laptop')
  await pickInPalette(page, /Scrollback/)
  const panel = page.getByRole('dialog')
  await expect(panel).toBeVisible()

  await page.evaluate(() => {
    const w = window as unknown as { __termFocus: number }
    w.__termFocus = 0
    const real = HTMLElement.prototype.focus
    HTMLElement.prototype.focus = function (...args) {
      if (this.closest('.wterm')) w.__termFocus++
      real.apply(this, args)
    }
  })
  const count = () => page.evaluate(() => (window as unknown as { __termFocus: number }).__termFocus)

  await panel.locator('select[aria-label="Pane"]').selectOption(far)
  await expect(panel).toContainText(`Scrollback · ${far}`)
  await expect(breadcrumbText(page)).toContainText('far')
  await expect(pill(page)).toHaveCount(0)
  expect(await count(), 'the switch focused the terminal under an open panel').toBe(0)

  // And the counter counts: the palette, which does want the caret, moves it.
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  await pickInPalette(page, /\d: shell/)
  await expect.poll(count).toBeGreaterThan(0)
})

/** The breadcrumb by markup: under an open modal it is hidden from roles. */
function breadcrumbText(page: Page) {
  return page.locator('nav[aria-label="Location"]')
}

test.describe('on a phone-sized viewport', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('choosing a pane in the drawer closes it, and a tap is what brings the keyboard', async ({
    page,
    tmuxWeb,
  }) => {
    const near = addWindow(tmuxWeb, 'near')
    tmuxWeb.tmux('split-window', '-d', '-t', `${BASE_SESSION}:near`, 'sh')
    const far = addSession(tmuxWeb, 'far')
    await enroll(page, tmuxWeb, 'phone')

    const drawer = page.locator('[data-slot="sidebar"][data-mobile="true"]')
    const openDrawer = async () => {
      await page.getByRole('button', { name: 'Toggle Sidebar' }).first().tap()
      await expect(drawer).toBeVisible()
    }

    // Focus is the keyboard here, so arriving must not take it. The wait is for
    // the closing drawer, whose focus hand-over is the last thing to happen.
    const arrivedWithoutKeyboard = async () => {
      await page.waitForTimeout(300)
      expect(await caretInTerminal(page)).toBe(false)
      // Not a tap: in a split window that would also choose the pane under it.
      await page.locator('.wterm textarea').focus()
    }

    // Things that are not navigation leave it open.
    await openDrawer()
    await windowRow(page, 'near').click({ button: 'right' })
    await expect(page.getByRole('menuitem', { name: /Split right/ })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menuitem')).toHaveCount(0)
    await drawer.locator('[data-sidebar="footer"]').getByRole('button').first().tap()
    await expect(page.getByRole('menuitem', { name: 'Devices…' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menuitem')).toHaveCount(0)
    await expect(drawer).toBeVisible()

    // A window row.
    await windowRow(page, 'near').tap()
    await expect(drawer).toHaveCount(0)
    await expect(breadcrumb(page)).toContainText('near')
    await arrivedWithoutKeyboard()
    await typingReaches(page, tmuxWeb, near, 'from-window-row')

    // A pane row under a split window.
    const second = tmuxWeb.tmux('list-panes', '-t', `${BASE_SESSION}:near`, '-F', '#{pane_id}').split('\n')[1]
    await openDrawer()
    await drawer.getByRole('button', { name: /pane 1/ }).tap()
    await expect(drawer).toHaveCount(0)
    await arrivedWithoutKeyboard()
    await typingReaches(page, tmuxWeb, second, 'from-pane-row')

    // And a window in another session, over a new socket.
    await openDrawer()
    await windowRow(page, 'far').tap()
    await expect(drawer).toHaveCount(0)
    await expect(breadcrumb(page)).toContainText('far')
    await expect(page.getByText('from-pane-row-arrived')).toHaveCount(0)
    await expect(pill(page)).toHaveCount(0)
    await arrivedWithoutKeyboard()
    await typingReaches(page, tmuxWeb, far, 'from-other-session')
  })
})
