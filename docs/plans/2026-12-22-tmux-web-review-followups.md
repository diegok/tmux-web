# Whole-codebase review: what was left for later

Date: 2026-12-22. The fixes are in the git history; this is only what was
found and deliberately not done. "Reproduced" and "traced" say how it was found.

## Fluidity

- **A stalled handshake shows "Connecting" until the browser gives up**, unless
  the page is hidden and shown again.
- **Every poll re-renders App**, changed or not (`useSnapshot.ts`). Skipping
  identical states needs a timer for `copyControl`, which expires on a render.

To measure any of this, shape a kernel link (`tc netem` inside `unshare -rn`). A
userspace proxy hides megabytes in socket buffers and reports minutes of delay
that no real link has.

## Bugs

- `install --global --agent claude` ignores `CLAUDE_CONFIG_DIR`. Reproduced.
- A payload `JSON.stringify` refuses stops all pi/opencode reports until the
  agent restarts (`queue.ts`). Reproduced with a BigInt.
- The terminfo entry lives at a predictable `/tmp` path (multi-user hosts).
- A half-written self-signed certificate blocks every later start.
- `Touch` holds the device store's lock across an fsync, on the reconnect path.
- A reftable repository shows the branch `.invalid`; a repository created below
  a cached one is not noticed.
- `type --key Entr` types the letters; pi/opencode installs do not warn when
  `tmux-web` is not on PATH.
- Moving pane from inside tmux is invisible to the tab, so lost plain text can
  be replayed into the pane it remembered. Never with a Return.
