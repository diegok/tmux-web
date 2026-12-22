/**
 * A soft keyboard covers the page. No emulated device has one, so its one
 * observable effect -- a shorter `visualViewport` -- is played by a stand-in.
 */

import type { Page } from '@playwright/test'

import { BASE_SESSION, enroll, expect, focusTerminal, test } from './harness'

const HEIGHT = 844
const VISIBLE = 500

test.use({ viewport: { width: 390, height: HEIGHT }, hasTouch: true, isMobile: true })

async function keyboard(page: Page, visible: number): Promise<void> {
  await page.evaluate((h) => {
    const vv = window.visualViewport as unknown as { height: number } & EventTarget
    vv.height = h
    vv.dispatchEvent(new Event('resize'))
  }, visible)
}

test('the keyboard leaves the cursor in view and tmux its size', async ({ page, tmuxWeb }) => {
  await page.addInitScript((h) => {
    const vv = Object.assign(new EventTarget(), { height: h, offsetTop: 0, scale: 1 })
    Object.defineProperty(window, 'visualViewport', { value: vv })
  }, HEIGHT)
  await enroll(page, tmuxWeb, 'phone')
  await focusTerminal(page)

  const size = () =>
    tmuxWeb.tmux('display-message', '-p', '-t', BASE_SESSION, '#{window_width}x#{window_height}')
  let before = ''
  await expect.poll(() => (before = size())).not.toBe('120x40')
  const cursor = page.locator('.wterm .term-cursor')
  const cursorInView = async () => {
    const box = await cursor.boundingBox()
    return box !== null && box.y >= 44 && box.y + box.height <= VISIBLE
  }

  // A prompt at the top of a fresh shell.
  await keyboard(page, VISIBLE)
  await expect.poll(cursorInView).toBe(true)

  // And one at the bottom of a full screen, reached with the keyboard open.
  await page.keyboard.type('seq 1 200\n')
  await expect(page.getByText('200', { exact: true })).toBeVisible()
  await expect.poll(cursorInView).toBe(true)
  await expect(page.getByRole('button', { name: 'Toggle Sidebar' }).first()).toBeInViewport()

  // Longer than the resize debounce, for one that should never be sent.
  await page.waitForTimeout(600)
  expect(size()).toBe(before)

  await keyboard(page, HEIGHT)
  await expect.poll(async () => (await cursor.boundingBox())!.y).toBeGreaterThan(VISIBLE)
  await page.waitForTimeout(600)
  expect(size()).toBe(before)
})

test('a browser that shrinks the page for the keyboard still resizes the terminal', async ({
  page,
  tmuxWeb,
}) => {
  await enroll(page, tmuxWeb, 'phone')
  await focusTerminal(page)
  const rows = () =>
    Number(tmuxWeb.tmux('list-clients', '-F', '#{client_height}').split('\n')[0])
  await expect.poll(rows).toBeGreaterThan(40)
  await page.setViewportSize({ width: 390, height: VISIBLE })
  await expect.poll(rows).toBeLessThan(30)
  await page.setViewportSize({ width: 390, height: HEIGHT })
  await expect.poll(rows).toBeGreaterThan(40)
})
