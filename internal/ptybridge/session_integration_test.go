package ptybridge_test

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/diegok/tmux-web/internal/ptybridge"
	"github.com/diegok/tmux-web/internal/tmux"
	"github.com/diegok/tmux-web/internal/tmux/testutil"
)

func TestSessionEchoesTypedInput(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")

	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})

	if _, err := s.Write([]byte("echo hello-bridge\r")); err != nil {
		t.Fatal(err)
	}

	var buf strings.Builder
	deadline := time.After(5 * time.Second)
	for {
		select {
		case b, ok := <-s.Output():
			if !ok {
				t.Fatalf("output closed early; got %q", buf.String())
			}
			buf.Write(b)
			if strings.Contains(buf.String(), "hello-bridge") {
				return
			}
		case <-deadline:
			t.Fatalf("never saw echoed output; got %q", buf.String())
		}
	}
}

func TestSessionKillsItsTmuxSessionOnClose(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")

	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})
	name := s.SessionName()
	s.Close()

	waitFor(t, 3*time.Second, func() bool {
		return !strings.Contains(sessions(t, srv), name)
	}, "throwaway session outlived the bridge")
}

// Close must kill the session itself, not merely leave it unattached for
// destroy-unattached to collect. With the crash net turned off for this session
// -- the same state a session reaches if the option was never applied, e.g. a
// tmux that rejected it -- the explicit kill is the only thing that reaps it.
func TestCloseKillsTheSessionDestroyUnattachedWouldNotCollect(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")

	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})
	name := s.SessionName()
	// "=name:" is a window target: set-option resolves a bare -t as a pane
	// target, and `-t =name` fails outright with "no such session".
	srv.Run(t, "set-option", "-t", "="+name+":", "destroy-unattached", "off")

	s.Close()

	waitFor(t, 3*time.Second, func() bool {
		return !strings.Contains(sessions(t, srv), name)
	}, "session survived Close: it was only detached, never killed")
}

// A reader parked on Output() is the websocket handler's write loop. It must
// learn that the session ended by seeing the channel close, not by hanging.
func TestCloseEndsTheOutputStream(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")

	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})

	closed := make(chan struct{})
	go func() {
		defer close(closed)
		for range s.Output() {
		}
	}()

	s.Close()
	select {
	case <-closed:
	case <-time.After(5 * time.Second):
		t.Fatal("Output() never closed after Close; a reader would hang forever")
	}

	// The other half of Overflowed's contract: a session the caller ended is
	// not a tab that fell behind, and the write loop reports the two with
	// different close codes.
	if s.Overflowed() {
		t.Error("Overflowed() = true after a plain Close; the browser would be told to reconnect to a session that is gone")
	}
}

// flood replaces the pane's shell with one that prints lines numbered to n, far
// faster than any tab takes them, then FLOOD-OVER, and stays.
//
// Not typed into the pane's shell. These tests did that once, and a shell that
// had not got round to running the line -- a zsh waiting out a lock left on its
// history file, ten seconds a time -- looked exactly like a bridge that did not
// react to a flood.
func flood(t *testing.T, srv *testutil.Server, n int) {
	t.Helper()
	srv.Run(t, "respawn-pane", "-k", "-t", "=work:",
		fmt.Sprintf("seq 1 %d; echo FLOOD-OVER; exec sleep 60", n))
}

// A tab that takes nothing at all must cost the tab, and nothing else. tmux
// keeps what a client that never drains has not read, so the wait has to end;
// and dropping bytes here would corrupt the terminal, so it is the session that
// ends.
func TestATabThatReadsNothingIsClosed(t *testing.T) {
	const stall = time.Second
	ptybridge.SetStallTimeout(t, stall)
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")

	// Deliberately never read Output(): this is the wedged tab.
	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})
	name := s.SessionName()

	started := time.Now()
	flood(t, srv, 2_000_000)

	waitFor(t, 20*time.Second, func() bool {
		return !strings.Contains(sessions(t, srv), name)
	}, "flooded session was never closed: the pump blocked or dropped bytes")
	if took := time.Since(started); took < stall {
		t.Errorf("closed after %v: a full queue is a slow tab, and only %v without progress is a dead one", took, stall)
	}

	// The overflow path goes through Close, so the stream ends too.
	deadline := time.After(5 * time.Second)
	for {
		select {
		case _, ok := <-s.Output():
			if !ok {
				// Why the close code differs from the one a real `exit` gets:
				// this session is alive from tmux's point of view and the tab
				// only needs to come back. See Session.Overflowed.
				if !s.Overflowed() {
					t.Error("Overflowed() = false after the pump closed a flooded session; the browser would be told the session ended")
				}
				return
			}
		case <-deadline:
			t.Fatal("Output() never closed after the overflow")
		}
	}
}

// A slow link is the ordinary case, and what it needs is the current screen,
// not all the ones it missed. Holding the pump back is what lets tmux skip
// them: at this rate the whole flood would take over half a minute to deliver.
func TestASlowTabSkipsToTheFinalScreen(t *testing.T) {
	const bytesPerSecond = 500_000
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")
	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})

	flood(t, srv, 2_000_000)

	var got strings.Builder
	deadline := time.After(20 * time.Second)
	for !strings.Contains(got.String(), "FLOOD-OVER") {
		select {
		case b, ok := <-s.Output():
			if !ok {
				t.Fatalf("a tab that was still reading was closed after %d bytes (overflowed = %v)", got.Len(), s.Overflowed())
			}
			got.Write(b)
			time.Sleep(time.Duration(len(b)) * time.Second / bytesPerSecond)
		case <-deadline:
			t.Fatalf("still behind after %d bytes: the tab is being sent the backlog", got.Len())
		}
	}
	// The end of the flood, and not only the line after it.
	if !strings.Contains(got.String(), "2000000") {
		t.Error("the final screen arrived without the end of the flood on it")
	}
}

// The tab that is not reading shares a tmux server with the terminal the owner
// is sitting at.
func TestABlockedTabDoesNotHoldUpAnotherClient(t *testing.T) {
	ptybridge.SetStallTimeout(t, time.Minute) // blocked for the whole test
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")
	blocked := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})
	healthy := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})

	flood(t, srv, 1_000_000)

	var tail string
	deadline := time.After(20 * time.Second)
	for !strings.Contains(tail, "FLOOD-OVER") {
		select {
		case b, ok := <-healthy.Output():
			if !ok {
				t.Fatal("the healthy client was closed")
			}
			tail = tail[max(0, len(tail)-64):] + string(b)
		case <-deadline:
			t.Fatal("the healthy client stopped receiving beside a blocked one")
		}
	}
	if n := len(blocked.Output()); blocked.Overflowed() || n != cap(blocked.Output()) {
		t.Fatalf("the other tab was not blocked (overflowed = %v, %d queued): nothing was tested", blocked.Overflowed(), n)
	}
}

// Closing a tab must not wait for the stall timeout of the pump behind it.
func TestCloseInterruptsAWaitingPump(t *testing.T) {
	ptybridge.SetStallTimeout(t, time.Minute)
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")
	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})
	flood(t, srv, 2_000_000)
	waitFor(t, 10*time.Second, func() bool {
		return len(s.Output()) == cap(s.Output())
	}, "the queue never filled")

	// Nobody drains until the pump has had time to leave, because draining would
	// free it anyway. One that was still waiting then adds the read it held.
	s.Close()
	time.Sleep(time.Second)
	drained := 0
	for range s.Output() {
		drained++
	}
	if want := cap(s.Output()); drained != want {
		t.Errorf("drained %d reads, want %d: the pump was still waiting after Close", drained, want)
	}
	if s.Overflowed() {
		t.Error("Overflowed() = true after a plain Close")
	}
}

// A daemon started by a service manager may have no locale at all, and tmux
// then writes an underscore for every character that is not ASCII.
func TestOutputIsUTF8WhateverTheDaemonsLocale(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")
	// TMUX as well: tmux takes its mere presence to mean UTF-8, so running the
	// tests from inside tmux would hide this.
	for _, name := range []string{"LC_CTYPE", "LANG", "TMUX"} {
		t.Setenv(name, "") // for the restore
		os.Unsetenv(name)
	}
	t.Setenv("LC_ALL", "C")

	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})
	srv.Run(t, "respawn-pane", "-k", "-t", "=work:", `printf 'ma\303\261ana-ok\n'; exec sleep 60`)

	var got strings.Builder
	deadline := time.After(10 * time.Second)
	for !strings.Contains(got.String(), "ana-ok") {
		select {
		case b, ok := <-s.Output():
			if !ok {
				t.Fatal("the session ended")
			}
			got.Write(b)
		case <-deadline:
			t.Fatalf("never saw the line; got %q", got.String())
		}
	}
	if !strings.Contains(got.String(), "mañana-ok") {
		t.Errorf("the character did not survive: %q", got.String())
	}
}

func TestConfiguredSizeAndResizeReachTheTmuxClient(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")

	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 90, Rows: 31})
	name := s.SessionName()

	if got := client(t, srv, name, "#{client_width}x#{client_height}"); got != "90x31" {
		t.Fatalf("client size = %s, want 90x31", got)
	}

	if err := s.Resize(100, 37); err != nil {
		t.Fatal(err)
	}
	waitFor(t, 3*time.Second, func() bool {
		return client(t, srv, name, "#{client_width}x#{client_height}") == "100x37"
	}, "Resize never reached the tmux client")
}

// wterm emulates xterm-256color, so the attach must run with that TERM
// regardless of the daemon's own environment. (tmux advertises tmux-256color
// to programs inside the session; that is separate.)
func TestAttachRunsWithTheTerminalWtermEmulates(t *testing.T) {
	t.Setenv("TERM", "screen")
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")

	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})

	if got := client(t, srv, s.SessionName(), "#{client_termname}"); got != tmux.TermName {
		t.Fatalf("client TERM = %s, want %s", got, tmux.TermName)
	}

	// The TERM is not cosmetic: it is what scopes tmux's hyperlink support to
	// this client. If the embedded terminfo entry were missing, tmux would
	// refuse to attach at all rather than silently drop the feature.
	if got := client(t, srv, s.SessionName(), "#{client_termfeatures}"); !strings.Contains(got, "hyperlinks") {
		t.Fatalf("client features = %q, want hyperlinks: OSC 8 links will be stripped", got)
	}
}

// A local terminal sharing the server must not start receiving OSC 8 because
// the browser asked for it. This is the whole reason for a separate TERM.
func TestEnablingHyperlinksDoesNotAffectOtherClients(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")

	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})
	_ = s

	out := srv.Run(t, "show", "-s", "terminal-features")
	for _, line := range strings.Split(out, "\n") {
		if strings.Contains(line, "hyperlinks") && !strings.Contains(line, tmux.TermName) {
			t.Fatalf("hyperlinks enabled beyond the web client: %q", line)
		}
	}
}

// Clicking a pane in one tab must move that tab only -- not the other tabs, and
// not the terminal the user is sitting in front of.
func TestSelectPaneMovesOnlyThisTabsSession(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")
	srv.Run(t, "new-window", "-t", "=work", "-d")
	panes := strings.Split(srv.Run(t, "list-panes", "-s", "-t", "=work", "-F", "#{pane_id}"), "\n")
	if len(panes) != 2 {
		t.Fatalf("want two panes to choose between, got %q", panes)
	}
	other := panes[1]

	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})
	// The current window is per-session even inside a group, and
	// display-message reports it -- unlike list-windows, whose window_active
	// answers for the window's own session. A target it cannot resolve makes
	// it print an empty line and exit 0, hence the trailing ":".
	before := currentWindow(t, srv, "work")

	if err := s.SelectPane(context.Background(), other, ""); err != nil {
		t.Fatal(err)
	}

	moved := currentWindow(t, srv, s.SessionName())
	if moved == before {
		t.Fatalf("tab's session did not move: still on window %s", moved)
	}
	if now := currentWindow(t, srv, "work"); now != before {
		t.Fatalf("the user's own session moved from window %s to %s", before, now)
	}
}

// The select the browser sends is asked in exactly the same gap CurrentPane is,
// and by the same `#opened` in Terminal.tsx -- the select goes out first, the
// `where` right behind it.
//
// Open returns as soon as the fork has happened, so the session the select
// names may not exist yet. Losing that race is not a lost frame: the tab's
// remembered pane is never selected, the `where` behind it answers with the
// window the group attached to, and the tab adopts that answer -- so a
// reconnect or a cross-session click silently lands on window 0, with the only
// trace a WARN in the daemon log. Both end-to-end failures that were being read
// as cross-spec contamination were this.
//
// The gap is widened rather than raced for. Measured against a build without
// the wait, an unaided attempt loses about seven times in ten on a loaded
// machine and none at all on an idle one -- a test that only fails under load
// is a test that reports the machine, not the code. slowTmux delays the attach
// alone, so the window this asks inside is always open and the assertion below
// is about the wait or nothing.
func TestSelectPaneLandsBeforeTheAttachHasSettled(t *testing.T) {
	slowTmux(t, 500*time.Millisecond)

	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")
	// A second window, so "the select worked" names a window a fresh attach
	// does not land on by itself and cannot pass on the default.
	srv.Run(t, "new-window", "-t", "=work", "-d")
	panes := strings.Split(srv.Run(t, "list-panes", "-s", "-t", "=work", "-F", "#{pane_id}"), "\n")
	if len(panes) != 2 {
		t.Fatalf("want two panes to choose between, got %q", panes)
	}
	other := panes[1]
	otherWindow := srv.Run(t, "display-message", "-p", "-t", other, "#{window_id}")

	s, err := ptybridge.Open(context.Background(), ptybridge.Config{
		TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)

	// No waitFor: selecting into the gap is the point.
	if err := s.SelectPane(context.Background(), other, ""); err != nil {
		t.Fatalf("SelectPane into the attach gap: %v", err)
	}
	if got := currentWindow(t, srv, s.SessionName()); got != otherWindow {
		t.Fatalf("tab is on window %s, want %s", got, otherWindow)
	}
}

// A pane that has died is still an error, immediately. The wait above is for
// one message tmux has -- "can't find session" -- and widening it to "retry
// anything" would turn a click on a pane the sidebar is 1.5s stale about into a
// two-second stall on the read goroutine, with the same failure at the end of
// it. It would also break the "where" reply, which depends on a failed select
// leaving the tab where it was.
func TestSelectPaneDoesNotWaitOutADeadPane(t *testing.T) {
	slowTmux(t, 500*time.Millisecond)

	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")

	s, err := ptybridge.Open(context.Background(), ptybridge.Config{
		TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24,
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)

	// %99 is a well-formed pane id that no server here has, so it fails on the
	// pane and not on the shape.
	start := time.Now()
	if err := s.SelectPane(context.Background(), "%99", ""); err == nil {
		t.Fatal("SelectPane on a pane that does not exist: want an error, got nil")
	}
	if waited := time.Since(start); waited > time.Second {
		t.Fatalf("SelectPane sat on a dead pane for %v; only a missing session is waited out", waited)
	}
}

// slowTmux puts a `tmux` on PATH that delays `new-session` by d and passes
// everything else straight through, so the window between Open forking the
// attach and that attach having created its session is wide enough to assert
// inside of rather than raced for.
//
// Only new-session: the calls made *into* the gap have to be as fast as they
// are in production, or the delay would close the very window it opens.
func slowTmux(t *testing.T, d time.Duration) {
	t.Helper()
	real, err := exec.LookPath("tmux")
	if err != nil {
		t.Fatalf("tmux not found in PATH: %v", err)
	}
	dir := t.TempDir()
	script := fmt.Sprintf("#!/bin/sh\ncase \" $* \" in *\" new-session \"*) sleep %.3f ;; esac\nexec %s \"$@\"\n",
		d.Seconds(), real)
	if err := os.WriteFile(filepath.Join(dir, "tmux"), []byte(script), 0o755); err != nil {
		t.Fatalf("write tmux shim: %v", err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

// CurrentPane is asked before anything has waited for the attach, which is the
// only way a browser can ask it.
//
// Open returns as soon as the fork has happened: the tmux client has not
// connected to the server or created the session yet. And the WebSocket
// handshake was answered before Open was even called, so the browser's question
// really does arrive in that gap. Without the wait inside CurrentPane the
// answer is "can't find session" and the tab never learns which pane it is
// showing -- for the whole life of that socket, because nothing asks twice.
//
// Repeated, because it is a race and one attempt proves nothing: measured
// against a build with the wait removed, a single attach loses it about two
// times in three, so a run of ten is the difference between a test that fails
// and a test that sometimes fails.
func TestCurrentPaneAnswersBeforeTheAttachHasSettled(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")
	srv.Run(t, "split-window", "-t", "=work:0", "-d")
	// The second pane, so a wrong answer is a different string and not the only
	// pane there is.
	panes := strings.Split(srv.Run(t, "list-panes", "-t", "=work:0", "-F", "#{pane_id}"), "\n")
	if len(panes) != 2 {
		t.Fatalf("want a split window, got %q", panes)
	}
	srv.Run(t, "select-pane", "-t", panes[1])

	for i := range 10 {
		s, err := ptybridge.Open(context.Background(), ptybridge.Config{
			TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24,
		})
		if err != nil {
			t.Fatal(err)
		}
		// No waitFor: asking immediately is the point.
		got, err := s.CurrentPane(context.Background())
		s.Close()
		if err != nil {
			t.Fatalf("attach %d: CurrentPane right after Open: %v", i, err)
		}
		if got != panes[1] {
			t.Fatalf("attach %d: CurrentPane = %q, want %q", i, got, panes[1])
		}
	}
}

// A daemon serving tabs for weeks must not accumulate one zombie and one open
// PTY per closed tab, so Close reaps the child it killed and releases the
// master. Both survive the tmux session's death otherwise: killing the client
// or the session ends the stream, and would leave these behind.
func TestCloseReleasesTheClientProcessAndItsPTY(t *testing.T) {
	// Only Linux publishes process state this way. The daemon targets Linux;
	// the bridge itself does not.
	if _, err := os.Stat("/proc/self/stat"); err != nil {
		t.Skip("no /proc to read process state from")
	}
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")

	before := openPTYs(t)
	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})
	if got := openPTYs(t); got != before+1 {
		t.Fatalf("open PTY masters = %d, want %d: the harness is not measuring what it thinks", got, before+1)
	}

	s.Close()

	waitFor(t, 5*time.Second, func() bool {
		return len(zombieChildren(t)) == 0
	}, "Close left the killed tmux client unreaped")
	if got := openPTYs(t); got != before {
		t.Fatalf("open PTY masters = %d after Close, want %d: Close leaked the PTY", got, before)
	}
}

// Close arrives from two directions -- the websocket handler when the socket
// goes away, and the pump on overflow -- and they can land together.
func TestCloseIsSafeFromConcurrentCallers(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")

	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})
	name := s.SessionName()

	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() { defer wg.Done(); s.Close() }()
	}
	wg.Wait()

	for range s.Output() { // drains, then ends when the pump closes it
	}
	waitFor(t, 3*time.Second, func() bool {
		return !strings.Contains(sessions(t, srv), name)
	}, "session outlived a concurrent Close")
}

// open starts a bridge session and waits until tmux reports its client, so that
// tests assert on a session that exists rather than racing its startup. Cleanup
// is registered rather than deferred by the caller: a surviving `tmux attach`
// holds its session open and defeats destroy-unattached, so it must be
// collected even when the test fails early.
func open(t *testing.T, srv *testutil.Server, cfg ptybridge.Config) *ptybridge.Session {
	t.Helper()
	s, err := ptybridge.Open(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	waitFor(t, 5*time.Second, func() bool {
		out, err := srv.TryRun("list-sessions", "-F", "#{session_name} #{session_attached}")
		return err == nil && strings.Contains(out, s.SessionName()+" 1")
	}, "bridge session never came up attached")
	return s
}

// currentWindow is the window one session is looking at.
func currentWindow(t *testing.T, srv *testutil.Server, session string) string {
	t.Helper()
	out := srv.Run(t, "display-message", "-p", "-t", "="+session+":", "#{window_id}")
	if out == "" {
		t.Fatalf("no current window for session %s", session)
	}
	return out
}

// client reports a formatted field of the one client attached to name.
func client(t *testing.T, srv *testutil.Server, name, format string) string {
	t.Helper()
	return srv.Run(t, "list-clients", "-t", "="+name, "-F", format)
}

func sessions(t *testing.T, srv *testutil.Server) string {
	t.Helper()
	// The unattached "work" session keeps the server alive, so a failure here
	// is never transient: polling through it would report the wrong cause.
	out, err := srv.TryRun("list-sessions", "-F", "#{session_name}")
	if err != nil {
		t.Fatalf("list-sessions: %v", err)
	}
	return out
}

// zombieChildren returns the pids of this test binary's unreaped children. Every
// other subprocess a test starts goes through exec.Cmd.Run, which waits, so
// anything listed here was left behind by the bridge.
func zombieChildren(t *testing.T) []int {
	t.Helper()
	entries, err := os.ReadDir("/proc")
	if err != nil {
		t.Fatalf("read /proc: %v", err)
	}
	var zombies []int
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		if state, ppid, ok := procStat(pid); ok && state == "Z" && ppid == os.Getpid() {
			zombies = append(zombies, pid)
		}
	}
	return zombies
}

// openPTYs counts this process's open PTY masters, one of which is held per
// live bridge session.
func openPTYs(t *testing.T) int {
	t.Helper()
	entries, err := os.ReadDir("/proc/self/fd")
	if err != nil {
		t.Fatalf("read /proc/self/fd: %v", err)
	}
	n := 0
	for _, e := range entries {
		if target, err := os.Readlink("/proc/self/fd/" + e.Name()); err == nil && target == "/dev/ptmx" {
			n++
		}
	}
	return n
}

// procStat reports a process's state and parent pid, or false if it exited
// between the listing and the read.
func procStat(pid int) (state string, ppid int, ok bool) {
	b, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return "", 0, false
	}
	// The comm field is parenthesized and may contain spaces, so the fields
	// after it are counted from the last ')': state, then ppid.
	f := strings.Fields(string(b[strings.LastIndexByte(string(b), ')')+1:]))
	if len(f) < 2 {
		return "", 0, false
	}
	parent, err := strconv.Atoi(f[1])
	if err != nil {
		return "", 0, false
	}
	return f[0], parent, true
}

func waitFor(t *testing.T, d time.Duration, cond func() bool, msg string) {
	t.Helper()
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatal(msg)
}

// The owner's actual shape: a wide local terminal and a narrower browser tab on
// the same grouped window. The tab goes full-screen and comes back, and the
// window has to follow it *down* as well as up.
//
// TestConfiguredSizeAndResizeReachTheTmuxClient only ever grows (90x31 ->
// 100x37) and only ever looks at #{client_width}, so it passes against a Resize
// that refuses to shrink and against one whose ioctl never reaches the window
// at all. Both halves are pinned here instead: the *window* size, which is what
// the pane is actually drawn at, and a shrink made against a larger client that
// is still attached.
//
// This also settles who owns "grows on full-screen, does not shrink coming
// back". tmux's `window-size latest` counts a SIGWINCH as using a client, so a
// resize alone -- with no keystroke -- makes this tab the latest client and the
// shared window follows it in both directions. If that symptom survives, it is
// not the daemon.
func TestResizeShrinksTheSharedWindowEvenWithALargerClientAttached(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "200", "-y", "60")

	// Stands in for the terminal the owner is sitting at: same group, same
	// window, and wider than the tab in both axes for the whole test.
	local := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 160, Rows: 50})
	defer local.Close()

	tab := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 100, Rows: 30})
	name := tab.SessionName()

	// Attaching is itself a claim on the size, so the window is the tab's
	// before anything is resized. Without this the grow below could pass on a
	// window that was already large.
	waitFor(t, 3*time.Second, func() bool {
		return windowSize(t, srv, name) == "100x30"
	}, "the window never took the newest client's size")

	if err := tab.Resize(150, 45); err != nil {
		t.Fatal(err)
	}
	waitFor(t, 3*time.Second, func() bool {
		return windowSize(t, srv, name) == "150x45"
	}, "going full-screen never widened the shared window")

	// The one that matters. A larger client is still attached, so a window that
	// only ever grows stays at 150x45 here.
	if err := tab.Resize(100, 30); err != nil {
		t.Fatal(err)
	}
	waitFor(t, 3*time.Second, func() bool {
		return windowSize(t, srv, name) == "100x30"
	}, "coming back from full-screen never shrank the shared window: it stayed at "+
		windowSize(t, srv, name)+" with a 160x50 client attached")
}

// windowSize is the size the pane is actually drawn at, which is the window's
// and not the client's: with another client on the same grouped window the two
// differ, and only this one decides what the user sees.
func windowSize(t *testing.T, srv *testutil.Server, session string) string {
	t.Helper()
	return srv.Run(t, "display-message", "-p", "-t", "="+session+":",
		"#{window_width}x#{window_height}")
}

// Close has to reach a Write that is parked because nothing is reading the
// other end. It only can on a non-blocking descriptor, and creack/pty hands
// back -- and, on every resize, restores -- a blocking one.
//
// Stopping the tmux server is what parks the write on cue.
func TestCloseInterruptsABlockedWrite(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24")
	pid, err := strconv.Atoi(srv.Run(t, "display-message", "-p", "#{pid}"))
	if err != nil {
		t.Fatal(err)
	}

	s := open(t, srv, ptybridge.Config{TmuxArgs: srv.Args(), Base: "work", Cols: 80, Rows: 24})
	if err := s.Resize(90, 30); err != nil {
		t.Fatal(err)
	}

	if err := syscall.Kill(pid, syscall.SIGSTOP); err != nil {
		t.Fatal(err)
	}
	resume := sync.OnceFunc(func() { _ = syscall.Kill(pid, syscall.SIGCONT) })
	t.Cleanup(resume)

	wrote := make(chan error, 1)
	go func() {
		_, err := s.Write([]byte(strings.Repeat("x", 1_000_000)))
		wrote <- err
	}()
	select {
	case err := <-wrote:
		t.Fatalf("the write finished (%v) with nobody reading: nothing is being tested", err)
	case <-time.After(300 * time.Millisecond):
	}

	closed := make(chan struct{})
	go func() { defer close(closed); s.Close() }()
	select {
	case err := <-wrote:
		if err == nil {
			t.Error("an interrupted write reported success")
		}
	case <-time.After(3 * time.Second):
		t.Error("Close left the write blocked")
	}
	resume()
	<-closed
}
