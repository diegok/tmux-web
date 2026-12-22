/**
 * What every call to the daemon shares: the browser's fetch behind an
 * injectable type, and the sentence the daemon sends with a refusal.
 */

/** Injectable for tests; defaults to `browserFetch`. */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>

/** The global fetch, looked up per call rather than captured at import. */
export const browserFetch: FetchLike = (url, init) => globalThis.fetch(url, init)

/**
 * The daemon's own words from a non-2xx, or null when it sent none.
 *
 * It answers `{"error": "..."}` and those words are more use than a status, but
 * `Protect` answers 401 in plain text, so the body is read opportunistically
 * and never required. What to say instead is the caller's: each names what it
 * was attempting.
 */
export async function errorSentence(res: Response): Promise<string | null> {
  try {
    const body = (await res.json()) as { error?: unknown }
    return typeof body?.error === 'string' && body.error !== '' ? body.error : null
  } catch {
    return null
  }
}
