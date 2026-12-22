import { afterEach, describe, expect, it, vi } from 'vitest'

import { browserFetch, errorSentence } from './http'

describe('errorSentence', () => {
  it("hands back the daemon's own words", async () => {
    const res = new Response('{"error":"can\'t find pane: %7"}', { status: 400 })
    expect(await errorSentence(res)).toBe("can't find pane: %7")
  })

  it('is null for a body with no sentence in it, and never throws', async () => {
    for (const body of ['unauthorized', '', 'null', '[]', '{}', '{"error":""}', '{"error":3}']) {
      expect(await errorSentence(new Response(body, { status: 401 })), body).toBeNull()
    }
  })
})

describe('browserFetch', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('calls whatever fetch is global at the time', async () => {
    const res = new Response()
    const fetch = vi.fn(() => Promise.resolve(res))
    vi.stubGlobal('fetch', fetch)
    const init = { method: 'POST' }
    expect(await browserFetch('/x', init)).toBe(res)
    expect(fetch).toHaveBeenCalledWith('/x', init)
  })
})
