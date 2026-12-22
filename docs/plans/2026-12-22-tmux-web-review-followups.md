# Whole-codebase review: what was left for later

Date: 2026-12-22. The fixes are on `fix/review-fluidity`; this is only what was
found and deliberately not done. "Reproduced" and "traced" say how it was found.

## Fluidity

- **The output queue closes slow tabs under a flood** (`internal/ptybridge/session.go`).
  `outputBuffer` is 256 reads, documented as 8MB, but a read is at most 4KB, so
  it is under 1MB. A small queue that blocks the pump lets tmux itself discard
  stale output, and a blocked client was measured not to slow a healthy one. It
  needs a no-progress timeout: tmux's memory grows while a client reads nothing.
  End to end it gave no staleness gain, because kernel socket buffers dominate.
- **Captures are one fork per agent, in series** (`poller.go`): 16ms for six
  agents against 2.4ms in one batched invocation.
- **Each open tab makes every poll dearer** (`client.go`): `list-panes -a` lists
  each pane once per grouped session. 8.4ms of tmux CPU per poll with four tabs.
- **Every poll re-renders App**, changed or not (`useSnapshot.ts`). Skipping
  identical states needs a timer for `copyControl`, which expires on a render.
- **A dead link in the foreground is not probed** until something is typed.

## Bugs

- No UTF-8 locale: tmux rewrites 0x1f to `_`, every row is malformed and the
  sidebar is empty with no error. `tmux -u` fixes it. Reproduced.
- `install --global --agent claude` ignores `CLAUDE_CONFIG_DIR`. Reproduced.
- A payload `JSON.stringify` refuses stops all pi/opencode reports until the
  agent restarts (`queue.ts`). Reproduced with a BigInt.
- `?session=` tab: a click on another session's pane names the wrong pane.
- `refresh()` is dropped while a poll is in flight, so Retry can do nothing.
- wterm's focused cursor look is lost on reconnect until a blur and a focus.
- The terminfo entry lives at a predictable `/tmp` path (multi-user hosts).
- A half-written self-signed certificate blocks every later start.
- `Touch` holds the device store's lock across an fsync, on the reconnect path.
- A reftable repository shows the branch `.invalid`; a repository created below
  a cached one is not noticed.
- `type --key Entr` types the letters; pi/opencode installs do not warn when
  `tmux-web` is not on PATH.
- Moving pane from inside tmux is invisible to the tab, so lost plain text can
  be replayed into the pane it remembered. Never with a Return.

## Duplication

- `internal/front/manage.go`: ten handlers repeat verb, settle, error, reply.
  "Settle before answering, also on failure" is a rule held only by copying.
- `browserFetch`, the `{"error"}` parser and guarded `localStorage` are repeated
  across `web/src`. No drift found.

## Tests

- `TestSlowClientClosesTheSessionInsteadOfBlocking` can fail on a loaded machine,
  before and after these changes. Cause not found.
