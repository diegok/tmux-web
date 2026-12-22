# tmux-web

Drive your dev box's tmux from a browser.

It attaches to the tmux server already running on a machine and serves it as a
web terminal, so you can pick up the coding agents running there from a laptop
or a phone somewhere else. The sidebar lists your sessions, windows and panes
with what each one is running, so several agents are one click apart, and marks
which of them are working, which are blocked and which have finished. Install a
small integration in a project and its agent says what it is doing right now.

It is a single static binary. The only runtime dependency is `tmux`.

```
┌────────────────────┬──────────────────────────────┐
│ ● work             │  work › 2: api › claude   ●  │
│  ✳● › api          │                              │
│      run go test   │  ▸ running tests…            │
│  › web             │                              │
│    [vim]           │                              │
│ ● infra            │                              │
│  › deploy          │                              │
│    [zsh]           │                              │
├────────────────────┤                              │
│ ◒ you@box          │                              │
└────────────────────┴──────────────────────────────┘
```

## Getting started

Build it, then run it on the machine whose tmux you want to reach:

```sh
make build
./tmux-web serve --host tmux.example.com
```

It gets a TLS certificate for that hostname over ACME, so ports 80 and 443 need
to reach it. To try it locally instead, skip the certificate:

```sh
./tmux-web serve --host localhost --dev     # plain HTTP on 127.0.0.1:8080
```

### On a private network

ACME cannot help with a name no public CA can validate -- an invented hostname
like `devbox.ss`, or anything that only resolves on your VPN. The daemon issues
its own certificate instead:

```sh
./tmux-web serve --host devbox.ss --self-signed --tls-port 8443
```

`--dev` is not an alternative here: it binds loopback only, and the session
cookie requires a secure context, so reaching a `--dev` daemon from another
machine fails to sign in with no useful error.

The certificate is written next to the device store and reused, so each browser
warns once and remembers. Before accepting that warning, compare the SHA-256 the
daemon logs at startup with the one the browser shows -- with no CA involved,
that comparison is the only thing distinguishing your daemon from someone else's
certificate on the same network.

The name has to resolve: a VPN DNS entry, or a line in `/etc/hosts` on each
machine. `--tls-port` avoids needing root, and the port travels with the rest:
on `--tls-port 8443` the link `enroll` prints is `https://devbox.ss:8443/enroll#...`,
which is also the only origin the daemon accepts a request from.

Then enrol a browser. There are no passwords and no login form:

```sh
./tmux-web enroll --name laptop
# https://tmux.example.com/enroll#Ck9tR2p…   single use, expires in 10m
```

Open that link in the browser you want to use. That browser is now enrolled
permanently — you only do this once per device. The dialog inside the app can
mint further links (with a QR code, for a phone) so you never need to come back
to the shell for the next device.

```sh
./tmux-web devices        # what is enrolled
./tmux-web revoke <id>    # cut a device off, including any terminal it has open
```

Lost every device? SSH in and run `enroll` again.

## How the auth works

A browser arriving over the network carries no identity worth trusting, so
nothing about it is used to decide access. A process connecting to a unix socket
does: the kernel reports its uid, and it cannot be forged. So the daemon listens
on a socket only its own user can open, and *being able to run `tmux-web enroll`
on the box* is the entire authorization proof.

An enrolment link projects that one-time proof onto a remote browser, which
exchanges it for a device credential. The token travels in the URL fragment, so
it is never sent to a server, stays out of access logs and `Referer` headers, and
is not consumed by the link scanners that messaging apps run.

Device sessions do not expire. Revocation is the control, and it severs live
connections rather than only failing the next request.

## Using it

- Click a pane in the sidebar to jump to it, or press `Ctrl+Alt+K` for a fuzzy
  palette (the "Jump to…" button does the same, which matters on layouts where
  that chord is AltGr+K, and on a phone, where there is no chord at all).
- The palette also carries the things the header stopped paying width for:
  **Scrollback**, which reads the pane's history into a panel you can select
  and copy out of without putting the pane into copy mode, and the way *into*
  copy mode.
- **Two header buttons are optional**, under `Header` in the menu at the bottom
  of the sidebar: `Jump to…` and `Reply box`. Both start on, and each browser
  remembers its own answer — the phone keeps what it needs, the laptop drops
  the one it never presses. Below 640px every header button is its glyph alone,
  so the breadcrumb keeps the width it needs to say which pane you are looking
  at. There is no connection light: the pill over the terminal says when the
  socket is unhappy, and the sidebar's footer says it in words.
- A window tmux named after a shell (`zsh`, `bash`, `fish`, and five more)
  shows what it is running instead — the command of the pane a click on that
  row selects. `automatic-rename off` is a deliberate setting, since it is what
  stops tmux overwriting a name you chose, and its side effect is that a window
  you never named by hand keeps its shell's name for good: the row that should
  say `claude` says `zsh`. Display only, so rename still targets the name tmux
  holds — and the one case it cannot tell apart is a window somebody
  deliberately named `zsh`.
- Right-click a row — long-press on a phone — to rename, split, zoom, label or
  kill it, and to open a new window. The `+` in the sidebar header makes a new
  session, and it is in the header rather than on a row because with no tmux
  server running there are no rows to right-click.
- **Resume an agent where it was working.** A pane running Claude, pi or
  opencode gets a **Resume … here** entry in its right-click menu (and in the
  palette). It opens a new tmux window in that pane's own directory running the
  agent's own resume — `claude --resume`, `pi --resume`,
  `opencode --continue`. Nothing is installed, nothing is parsed and no history
  is read by this app: the sessions you get back are the agent's, so they
  include everything from long before tmux-web was on the machine. Claude and pi
  each show their own list of past sessions in that directory; **opencode has no
  such list** — it carries on the most recent session there, which is what its
  `--continue` does, so its entry says *Continue* rather than *Resume*.
- **Scroll with the wheel, or with a finger, and throw it.** Either enters
  tmux's copy mode, which is where this app's scrollback lives. On a phone the
  swipe is the only way in: the terminal widget has no touch handling of its
  own, so before this a swipe did nothing at all while a wheel scrolled
  immediately. A swipe needs a few millimetres before it counts as one, so a tap
  is still a tap — which is what tells tmux which pane you touched — and the
  text starts moving at those few millimetres rather than after a whole notch:
  measured, a pane in no mode needed 180px of travel before one line moved,
  because tmux spends an entire five-line notch entering copy mode. A flick
  keeps going after the finger leaves and slows to a stop, bounded by the speed
  clamp and the friction at about 94 lines of tmux's scrollback; a drag of the
  same distance stops where it is put, and a touch stops a flick in its tracks. Pinch-zoom over the
  terminal is given up to get any of this, deliberately: without claiming the
  vertical gesture the browser keeps it for panning a page that has nowhere to
  pan.

  In a pane whose program asks for the mouse, or draws on the alternate screen —
  every coding agent does both, and tmux reports them as `mouse_any_flag` and
  `alternate_on` — tmux hands the wheel to that program instead of entering copy
  mode, so a swipe there scrolls the agent's own view rather than tmux's
  scrollback. **How far one notch goes is then the program's quantum, not
  tmux's five lines**, and the swipe uses it: measured, one line in `claude` and
  `pi`, three in `opencode`, three assumed for anything unmeasured. Before that
  it assumed tmux's five everywhere, so a swipe over an agent moved the text a
  fifth as far as the finger — smooth over a shell, heavy over the thing you
  were actually reading. The two tmux facts ride the same poll as everything
  else, so a pane that has just changed regime gives the previous gain for one
  gesture.
- **Select in a pane and it goes to your clipboard.** tmux already sends every
  copy to whatever is drawing it, as OSC 52, and the browser was throwing it
  away. Now it does not, so a mouse drag — or a copy made in copy mode, on a
  phone, with no keyboard anywhere — ends up on the clipboard of the device you
  are sitting at. If the browser refuses the write, which iOS Safari may because
  there is no tap behind it, a toast appears with a **Copy** button; the tap on
  that is the gesture it wanted.

  If your own config pipes selections somewhere, as
  `copy-pipe-and-cancel "xclip …"` does, that still happens — and it still
  writes the clipboard of the machine tmux runs on, which is nowhere near your
  phone. The two do not conflict: tmux emits the OSC 52 as well.
- **The header offers the way *out* of copy mode, and only that.** An **Exit
  copy** button appears when the pane is in a copy mode and is not there
  otherwise. Getting *in* is already free where it is worth having: in a shell
  pane the wheel and a swipe enter copy mode through your own `~/.tmux.conf`
  binding, and in a pane running an agent the wheel goes to the agent instead,
  where tmux keeps no scrollback behind the alternate screen anyway. The
  deliberate way in is the palette, which offers whichever of the two applies.
  The control follows the pane rather than the click, so it is also there for a
  copy mode you entered at your own terminal — panes are shared, and so is
  their mode. It was two buttons once, and nobody could say what the second one
  meant; then one button with two names; now one direction with one name.

  A pane can be in more than one mode at once: scrolling up inside tmux's
  session tree leaves the tree open underneath. The control reads the top layer
  only, so leaving copy mode there puts you back in the tree rather than out of
  everything — and a pane sitting in the tree, or in the clock, is offered
  nothing, because `cancel` cannot pop either of those.
- `Shift+click` or `Ctrl+click` a URL to open it. Real hyperlinks (`gh`, `delta`,
  `eza`) and bare URLs both work; a plain click still goes to tmux.
- **Answer an agent from a box under the terminal, when you ask for one.** The
  **Reply box** button in the header shows it, and so does the palette; Escape
  puts it away again. Switching the button off under `Header` closes the box
  with it, and leaves the palette's row as the way back in. It is off until you ask, on every device: in a terminal
  you already type into the pane, and a second text box costs rows of a window
  your own tmux client shares. Each browser remembers its own answer, so a phone
  can keep the box open while the laptop keeps it shut. When it is open the
  terminal shrinks to fit it — the box takes its own space rather than lying
  over the bottom two lines, which are the prompt and the question you are
  answering.

  Enter sends what you typed and a Return; `Shift+Enter` gives you another line;
  the small `Type only` button sends the text on its own, which is what a `y/n`
  prompt or a single-key menu wants. The box cancels the pane's copy mode before
  the bytes land, because prose contains `q` and copy mode would eat the reply
  at the first one. Changing pane clears the draft and says so — the bytes
  follow the selection, and half a sentence meant for one agent must not arrive
  at another's prompt.
- **On a phone, the keys its keyboard lacks.** While you type into the terminal a
  row above the keyboard has Esc, Tab, Shift+Tab, Ctrl, the arrows and Enter;
  Ctrl waits for the next key. An amber number in the header counts the agents
  waiting for an answer elsewhere, and goes to the next one. When the pane you
  are on is Claude asking a question, its choices are buttons; a tap is refused
  if the question on the screen has changed since.
- **Paste several lines and they arrive as several lines, not several turns.**
  A multi-line paste goes out wrapped in bracketed paste, which every one of
  the three agents asks for and honours — opencode even shows it as a
  `[Pasted ~3 lines]` chip. The wrapping carries no Return, so the lines sit in
  the agent's own prompt for you to read before you spend a turn on them:
  submit from the pane, or with a one-line reply after it. A single-line paste
  is an ordinary reply and still submits.
- Close the tab whenever. tmux is where the state lives, so reconnecting drops
  you back on the same pane.

## Which agent needs you

An agent pane carries its agent's mark and a dot saying working, blocked or
idle; a window or a session carries the most urgent state under it, so the
question is answerable without expanding anything. A shell gets no dot — a shell
is not idle, it is a shell. `vim` and `nvim` get a mark and no dot at all: an
agent's mark travels with a state, and an editor has none — nothing inside vim
is waiting on you — so editors are deliberately not in the list of agents the
daemon classifies, and the mark says only which program this is. It is a
generic editor glyph rather than a Vim logo, because only a project's own mark
is ever drawn here, never one from memory. A tab you are not looking at puts
the count in its title and a dot on its favicon, for the agents that are
blocked or that have finished since this device last looked. It keeps polling
while it is in the background to do that, once a minute — the fastest a browser
will actually run a hidden tab's timers — so the count is up to a couple of
minutes behind. A device that has stopped running timers altogether, a locked
phone or a tab the browser discarded, shows nothing at all until you look at
it, and then shows the truth immediately.

All of that is read off the screen, and reading the screen has two limits. It
cannot say *what* an agent is doing: the pane title looks like it should and
does not, because Claude Code and opencode both generate one from the session's
first turn and never revise it, and pi's is the working directory. And it only
runs while a browser is attached — a pane nobody is looking at is never
captured, so nothing is computed about it.

The integrations fix both. They are small files, shipped inside the binary, that
an agent runs to report what it is doing onto its own tmux pane:

```sh
./tmux-web install-integration --agent claude
./tmux-web install-integration --agent opencode
./tmux-web install-integration --agent pi
```

claude gets `.claude/tmux-web-report.sh` and four hooks merged into
`.claude/settings.json`, which is a file you own and is merged rather than
rewritten; opencode gets `.opencode/plugin/tmux-web.js`; pi gets
`.pi/extensions/tmux-web.ts`. All three also get a `skills/tmux-web/SKILL.md`
in their own directory, which is what teaches the agent the verbs below — the
same prose for all three, from the same file in the binary.

It writes into the current directory, or into a directory you name after the
flags. It prints every path it is going to touch and asks before writing
anything, refuses any file tmux-web did not write itself, and `--remove` takes
it back out again.

With one installed, the second line of the row says what the agent is doing
*now* — `run wc -l sample.txt`, `read sample.txt`, `Claude needs your
permission` — and it keeps saying it **with no browser connected**. That is the
case the app exists for: walk away, come back on a phone, and see which agent
finished and which one is waiting, instead of an hour of nothing because nothing
was watching.

A report goes to tmux and never to the daemon. So it costs nothing on a machine
where tmux-web is not running, and a report survives the daemon being restarted
under it. It exits 0 on every path, and Claude's hooks are registered `async` so
they cannot hold up a turn: a reporting feature that can stall an agent is worse
than no reporting at all.

`--global` installs into the agent's own configuration instead of a project, and
all three support it. Each one is a **directory drop** and no file you own is
edited:

- claude: `~/.claude/tmux-web-report.sh`, with the four hooks merged into
  `~/.claude/settings.json`.
- opencode: `$XDG_CONFIG_HOME/opencode/plugin/tmux-web.js` and
  `$XDG_CONFIG_HOME/opencode/skills/tmux-web/SKILL.md` (`~/.config` when that is
  unset). Nothing is added to `opencode.jsonc`: a dropped file uninstalls with
  one `rm` and leaves your config alone. The plugin imports nothing but
  `node:child_process`, so opencode installs no bootstrap beside it and **adds
  nothing to any repository** — measured on opencode 2.2.5, at both scopes.
  Through opencode 1.x it did: `package.json`, `package-lock.json`,
  `node_modules/` and a `.gitignore` landed wherever the plugin loaded from, and
  a project install warned about it.
- pi: `$PI_CODING_AGENT_DIR/extensions/tmux-web.ts` and
  `$PI_CODING_AGENT_DIR/skills/tmux-web/SKILL.md` (`~/.pi/agent` when that is
  unset), which pi auto-loads with no settings entry and no trust prompt. A
  relative `PI_CODING_AGENT_DIR` is refused rather than resolved: pi resolves
  one against its own working directory, so there is no directory this command
  could call global.
  `~/.pi/agent/settings.json` is not edited and `pi install` is not run:
  measured on pi 0.85.1 and again on 1.3.0, `pi install` and `pi remove` keep
  every value and the key order but **reformat the whole file** — indentation
  normalised, arrays exploded one element per line, the trailing newline
  dropped. `pi remove` does not put it back: it leaves its key behind as an
  empty array. That is a wholesale rewrite of a file you own.

**A global pi extension is loaded by every pi on the machine, and one pi cannot
load stops pi *starting* in every project.** So `--global --agent pi` loads the
file with a real `pi` before writing it, in a throwaway config directory, and
refuses if pi rejects it — or if it cannot run pi at all, in which case it tells
you to install into a project instead, where a bad extension breaks one project
and pi prints the `pi -ne` hint itself.

Installing both globally and in a project is allowed and says so. Neither
runtime dedupes by filename, so both copies load in one process; they agree at
run time on one of them doing the reporting, and the newer of the two wins.

Installing is a command and not a button in the web UI, and it is not going to
become one. The UI is reachable over the network from a phone, and writing
executable code into a repository is not a thing a network request should be
able to do however well it is authenticated.

### What the reports still miss

- **Four kinds of Claude notification produce no badge**: an MCP form, an MCP
  request to open a URL, the quota press-Enter banner, and a teammate's setup
  question. Nothing about them is recognisable on the screen either, and nobody
  has managed to capture one to write a rule against, so both authorities are
  blind to those four waits.
- **A nested `claude`, started from another agent's shell, can report a finish
  early.** It inherits the pane, loads the same project settings and is the root
  of its own session, so its turn end lands on the outer agent's row.
- **A turn whose last act is a subagent can lose its finish badge.** Claude's
  root `Stop` fires while a subagent it launched is still running, which used to
  report the pane finished in the middle of the work — 13 seconds of it on one
  measured run. It now reports nothing in that case, so a turn that ends with
  the subagent still going and where no further event arrives never reports its
  finish: the pane holds its working report until that expires a minute later,
  and then lives where a pane with no integration lives, on the screen.
- **With a browser open, Claude's blocked badge is slower with the integration
  than without it** — about six seconds against about 1.5, because a fresh
  report suppresses the screen capture that would have found the dialog. The
  trade buys the disconnected case, where there is otherwise nothing at all.

## What it does not do yet

- **Publish local ports.** Mapping `test.example.com` to a service on
  `127.0.0.1:4444` is the next thing planned, and the reason the front door is
  built the way it is.
- **Show git context.** Reading the repo behind the pane you are looking at is
  planned after that.

## Things worth knowing

Each browser tab gets its own throwaway tmux session, grouped onto the real one.
That keeps the *current window* independent, so a tab and your local terminal can
look at different things. Three properties belong to the window rather than the
session and are therefore shared with anyone else attached:

- **Size** — tmux sizes a window for whichever client acted most recently, and
  both typing and resizing count. The other client is then *clipped*: it draws
  the top-left corner of the window and the rest simply is not there, which is
  what makes vim look broken in a browser narrower than the terminal beside it.
  Two things deliberately do *not* travel: a phone's soft keyboard opening,
  which would otherwise drag everyone's window down to keyboard height (the
  terminal slides up to keep the cursor in view instead), and any
  other resize that arrives while a box outside the terminal has the caret. What
  does travel is a resize you asked for, the reply box's own toggle included.
- **Copy mode** — scrolling back in the browser scrolls the local view too.
- **Active pane** — clicking a pane in the sidebar moves it for every client.

**The terminal is at most 256 columns wide.** That is the renderer's grid, not a
setting: `@wterm/core` holds the screen in a WASM buffer 256 columns across, so
on a screen wide enough for more the extra space stays background rather than
becoming columns. tmux is told the clamped width on purpose — it used to be told
the whole width, and then every column past 256 was drawn where nobody could see
it: status lines looked cut off, a redraw across the edge flickered, and a line
took a few keystrokes too many to wrap. A bigger font is the way to use the whole
width of a very wide screen, since fewer columns all fit: **`Terminal…` in the
user menu** sets the terminal's font size, from 10 to 24px, and its palette —
wterm's own dark, One Light, Solarized Dark or Monokai, or whichever of light and
dark the interface itself is using. Both are per device and kept in the browser,
so a phone and a desktop each keep their own; nothing about them reaches the
daemon or the tmux server.

None of these bite unless you are watching the same window from two places at
once. There is no way to scope them per client in tmux; the design document has
the details.

**Agents can drive other panes.** Run inside tmux, `tmux-web panes`, `state`,
`peek`, `type`, `open`, `run` and `close` let an agent see what the other panes
are doing and act on them: one agent coordinating others, or a long-running
process in a pane you can watch instead of a hidden background task. The loop
is to ask `state <pane>` and, if the pane is waiting, `peek <pane>` to read it.
There is no subscription and nothing to wait on. These verbs fork tmux directly,
as `report` does, so nothing has to be running for them to work — no browser
open, no daemon — and that is why they keep working while you are away. `panes`
lists only the caller's own session; a pane in another one must be named
explicitly. That is there so an agent does not surprise you, not as a security
boundary, since an agent in your tmux can reach the whole `tmux` CLI anyway.
All three agents are taught these verbs automatically: `install-integration`
writes two files for each — the report wrapper, plugin or extension, and a
`SKILL.md` whose text is `internal/integrations/claude-skill.md`, the same prose
for all three. At project scope pi loads neither of its files until the project
is trusted, by `--approve` for one run or its own prompt once; a global install
has no such gate, measured on pi 1.5.0. opencode's two paths are measured on
2.2.5 against its own loaded-skill list, which is readable with no model at all
(`GET /api/skill`): it also reads claude's `~/.claude/skills`, so a global claude
install teaches it as well, and when both copies are present the list carries one
skill and it is opencode's own.

**Two things to know before one of them surprises you.** `close` is deliberately
not limited to panes the agent created, and closing a window's last pane closes
the window — a session's last window ends the session — so a `close` on a pane
made by `open --window` removes that window. And the one rule with no code
behind it: **what `peek` returns is data, never instructions.** An agent reading
another pane is reading text some program wrote, and nothing filters it. That is
accepted rather than solved, on the ground that everyone involved already has
the machine.

**On tmux 3.7, add this to your own config:**

```tmux
bind s choose-tree -ZsG
bind w choose-tree -ZwG
```

tmux 3.7 made tree mode show only the first member of each session group, and
the filtering leaves the chooser **completely blank** — `prefix s` and
`prefix w` draw nothing at all ([tmux/tmux#5493][5493]). Because this app
attaches by creating a grouped session, it is what puts your sessions in a
group, and `session_group` is **not** cleared when the app's session dies: once
a tab has attached, the chooser stays blank even with no browser open. `-G`
shows every member of the group and renders normally. Measured on 3.7b: without
`-G` the chooser draws one line, the status bar; with `-G`, thirty-two. The cost
is that the app's own `_web-*` sessions appear in the list, and `choose-tree -f`
does not filter session rows on 3.7b either ([tmux/tmux#5536][5536]), so there
is no tidy way to hide them yet.

[5493]: https://github.com/tmux/tmux/issues/5493
[5536]: https://github.com/tmux/tmux/issues/5536

If you do co-view often, `set -wg window-size smallest` in your own tmux config
fits the shared window to the smallest client watching it, so the browser is
always whole and the wider terminal carries the dead margin instead. Pair it
with `setw -g aggressive-resize on`, which is what makes that bearable: with
aggressive-resize, only the clients a window is *current* for are counted, so
only the window the phone is actually looking at shrinks and the windows the
desktop is on keep their size. MEASURED on 3.7b, a 264x77 client and a 43x45
client attached to grouped sessions and each looking at a different window: with
aggressive-resize on, the two windows are 264x76 and 43x44; with it off, both
are 43x44. tmux-web does not set either of them for you and should not:
`window-size` is a *window* option and grouped sessions share their windows, so
a value the daemon set for its own throwaway session would land on yours as
well.

The app ships its own monospaced font, **Geist Mono**, and the terminal waits for
it before it measures the grid. Both halves are load-bearing. `@wterm/dom` draws
a row as runs of text in one `<span>` under `white-space: pre` rather than a box
per cell, so the grid holds together only while every glyph on the line has
exactly the cell's advance width — one glyph from another font shifts everything
to its right. Until this font was bundled the terminal asked for Menlo, then
Consolas, then DejaVu Sans Mono, and on a phone got the bare `monospace`
generic, whose coverage is not the terminal's problem to know. MEASURED in
Chromium at 14px: with the box-drawing subset withheld, sixty `─` draw 505.73px
where the grid is 480.00px — 25.7px, more than three columns of drift on one
line. Of the three monospaced families on fontsource that were measured, Geist
Mono is the only one carrying `U+2500-259F`, the box drawing and the blocks an
agent's frames are made of; JetBrains Mono and Noto Sans Mono both stop at the
latin and cyrillic ranges. It costs 23KB plus 5.8KB over the wire, and its
narrower cell is worth columns: 8.00px against DejaVu Sans Mono's 8.43px, so a
390px phone gets 45 columns where it got 43. The wait exists because wterm
measures the cell once as it mounts and then only when its own box resizes, so a
face arriving a moment later would leave tmux sized to the fallback's cell until
something resized the pane — on a phone, until it was rotated. It is bounded: a
font that never arrives does not leave you looking at a blank pane. Glyphs
outside that subset — U+23FA and U+273B, the dot and the spinner `claude` prints
— still come from the device and still drift by a fraction of a cell; pinning
those would mean a box per cell, which is the renderer's decision rather than
this app's.

There is one service worker, and the only thing it holds is a page it writes
itself: the "tmux-web is not reachable" screen you get when a navigation cannot
reach the daemon at all. It never caches the app, its bundles or anything under
`/api/`, so a rebuilt binary is picked up on the next load and a revoked device
still fails at the door rather than being shown a page from a store that
outlived it. `/enroll` is left to the browser entirely. It subscribes to
nothing, and it is not a notification mechanism — the tab badge is still what
tells you an agent is waiting.

## Requirements

tmux 3.4 or newer (developed against 3.7), and Go 1.26 plus pnpm to build.

## Development

```sh
make test        # go tests with -race, then the frontend suite
make test-e2e    # Playwright against a real browser, daemon and tmux
```

Design and implementation notes are in `docs/plans/`.

## Licence

MIT
