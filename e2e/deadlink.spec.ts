/** A link that goes silent under a page that is being looked at. */

import { BASE_SESSION, enroll, expect, focusTerminal, pill, test } from './harness'

test('a silent link is said to be in doubt, and nothing typed at it is lost', async ({
  page,
  tmuxWeb,
}) => {
  await enroll(page, tmuxWeb, 'laptop')
  await focusTerminal(page)
  await expect(pill(page)).toHaveCount(0)

  tmuxWeb.freeze(true)
  await page.keyboard.type("printf 'still-%s\\n' here\n")
  await expect(pill(page)).toContainText('checking the connection', { timeout: 15_000 })

  tmuxWeb.freeze(false)
  await expect(pill(page)).toHaveCount(0)
  await expect
    .poll(() => tmuxWeb.tmux('capture-pane', '-p', '-t', BASE_SESSION))
    .toContain('still-here')
})
