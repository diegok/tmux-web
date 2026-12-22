package tmux

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/diegok/tmux-web/internal/tmux/testutil"
)

// captureFixture is one pane per screen, each drawn and then held still.
func captureFixture(t *testing.T, screens ...string) (*testutil.Server, *Client, []string) {
	t.Helper()
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work", "-x", "40", "-y", "6", "exec sleep 300")
	c := NewClient(srv.Args())
	var ids []string
	for i, screen := range screens {
		file := filepath.Join(t.TempDir(), "screen")
		if err := os.WriteFile(file, []byte(screen), 0o600); err != nil {
			t.Fatal(err)
		}
		signal := fmt.Sprintf("drawn%d", i)
		ids = append(ids, srv.Run(t, "new-window", "-d", "-t", "work:", "-P", "-F", "#{pane_id}",
			fmt.Sprintf("cat '%s'; tmux -L %s wait-for -S %s; exec sleep 300", file, srv.Socket, signal)))
		srv.Run(t, "wait-for", signal)
	}
	return srv, c, ids
}

// fakeTmux puts a script in front of the real tmux on PATH: prelude, in sh, and
// then the real one with whatever arguments prelude left.
func fakeTmux(t *testing.T, prelude string) {
	t.Helper()
	real, err := exec.LookPath("tmux")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	script := fmt.Sprintf("#!/bin/sh\n%s\nexec '%s' \"$@\"\n", prelude, real)
	if err := os.WriteFile(filepath.Join(dir, "tmux"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+":"+os.Getenv("PATH"))
}

var awkwardScreens = []string{
	"plain\n",
	"", // nothing at all
	"\n\n\nblank lines around\n\n\n",
	"trailing spaces   \nand ñandú 日本語 🙂\n",
	"no newline at the end",
	strings.Repeat("wrapped ", 12) + "\n",
	"1\n2\n3\n4\n5\nfull to the last row",
	"  \n   \n",
}

func TestCaptureAllReturnsWhatCaptureDoes(t *testing.T) {
	_, c, ids := captureFixture(t, awkwardScreens...)
	ctx := context.Background()
	want := map[string]string{}
	for _, id := range ids {
		screen, err := c.Capture(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		want[id] = screen
	}
	var got map[string]string
	if n := countForks(t, func() { got = c.CaptureAll(ctx, ids) }); n != 1 {
		t.Errorf("%d tmux invocations for %d panes, want 1", n, len(ids))
	}
	for i, id := range ids {
		if screen, ok := got[id]; !ok || screen != want[id] {
			t.Errorf("screen %d: batched %q (present %v), alone %q", i, screen, ok, want[id])
		}
	}
}

func TestADeadPaneCostsOnlyItsOwnCapture(t *testing.T) {
	for _, dead := range [][]int{{0}, {1}, {3}, {0, 1}, {1, 3}, {0, 1, 2, 3}} {
		t.Run(fmt.Sprint(dead), func(t *testing.T) {
			srv, c, ids := captureFixture(t, "zero", "one", "two", "three")
			for _, i := range dead {
				srv.Run(t, "kill-pane", "-t", ids[i])
			}
			got := c.CaptureAll(context.Background(), ids)
			for i, want := range []string{"zero", "one", "two", "three"} {
				screen, ok := got[ids[i]]
				if gone := slices.Contains(dead, i); ok == gone || (ok && screen != want) {
					t.Errorf("pane %d: %q, present %v; want %q, present %v", i, screen, ok, want, !gone)
				}
			}
		})
	}
}

// A screen showing this very batch's marks, which takes a program reading
// tmux's command line, must not move one pane's screen onto another.
func TestAScreenCannotForgeTheMarks(t *testing.T) {
	const nonce = "tmux-web-known"
	for _, forged := range []string{"tmux-web-known:0", "tmux-web-known:1", "tmux-web-known:2", "tmux-web-known:9"} {
		_, c, ids := captureFixture(t, "above\n"+forged+"\nbelow\n", "second", "third")
		screens := map[string]string{}
		if n := c.captureBatch(context.Background(), ids, nonce, screens); n != 0 || len(screens) != 0 {
			t.Errorf("%q on a screen: %d panes decided, %q", forged, n, screens)
		}
	}
	// A screen that merely looks like one, under the real nonce, is a screen.
	_, c, ids := captureFixture(t, "tmux-web-known:1", "second")
	got := c.CaptureAll(context.Background(), ids)
	if got[ids[0]] != "tmux-web-known:1" || got[ids[1]] != "second" {
		t.Errorf("got %q", got)
	}
}

// The same forgery beside a dead pane, where the count of marks comes out right
// and only their order gives it away.
func TestMarksOutOfTurnAreNotBelieved(t *testing.T) {
	for _, out := range []string{
		"N:0\nfirst\nN:1\nstill first\nN:1\n", // pane 1 died after pane 0 forged its mark
		"N:0\nfirst\nN:2\nN:1\nsecond\nN:2\n",
		"N:1\nfirst\nN:2\n",
		"N:0\nfirst\nN:01\n",
	} {
		if bodies, marks, ok := splitCaptures(out, "N"); ok {
			t.Errorf("%q was read as %q with %d marks", out, bodies, marks)
		}
	}
	bodies, marks, ok := splitCaptures("N:0\nfirst\n\nN:1\n\nN:2\n", "N")
	if !ok || marks != 3 || !slices.Equal(bodies, []string{"first", ""}) {
		t.Errorf("got %q, %d, %v", bodies, marks, ok)
	}
}

func TestCaptureAllRefusesAnIDTmuxWouldResolveElsewhere(t *testing.T) {
	_, c, ids := captureFixture(t, "one", "two")
	got := c.CaptureAll(context.Background(), []string{ids[0], "", ids[1]})
	if len(got) != 2 || got[ids[0]] != "one" || got[ids[1]] != "two" {
		t.Errorf("got %q, want the two real panes only", got)
	}
}

func TestCaptureAllStopsAtItsDeadline(t *testing.T) {
	fakeTmux(t, "exec sleep 30")
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	got := NewClient(nil).CaptureAll(ctx, []string{"%1", "%2", "%3"})
	if took := time.Since(start); len(got) != 0 || took > 5*time.Second {
		t.Errorf("%q after %v, want nothing at the deadline", got, took)
	}
}

// The poller asks once per poll, for exactly the panes something will read.
func TestThePollerCapturesInOneCall(t *testing.T) {
	now := time.UnixMilli(1789075200000)
	var asked [][]string
	on := true
	p := NewPollerWith(Options{
		Poll: func(context.Context) (Poll, error) {
			return Poll{
				Rows: []Row{agentRow("%1", "claude"), agentRow("%2", "zsh"), agentRow("%3", "pi"),
					agentRow("%4", "claude"), agentRow("%5", "claude")},
				Reports: map[string]string{
					"%4": FormatReport(StateWorking, now.UnixMilli(), ""),
					"%5": FormatReport(StateBlocked, now.UnixMilli(), ""),
				},
			}, nil
		},
		CaptureAll: func(_ context.Context, ids []string) map[string]string {
			asked = append(asked, ids)
			return map[string]string{"%1": "still", "%5": "still"} // %3 died
		},
		Connected: func() bool { return on },
	})
	p.nowFn = func() time.Time { return now }
	p.refresh(context.Background())
	if len(asked) != 1 || !slices.Equal(asked[0], []string{"%1", "%3", "%5"}) {
		t.Fatalf("asked for %q, want one call for the unreported and the blocked", asked)
	}
	for id, want := range map[string]string{"%1": StateWorking, "%3": "", "%4": StateWorking, "%5": StateBlocked} {
		if r := stateOf(t, p, id); r.AgentState != want {
			t.Errorf("%s is %q, want %q", id, r.AgentState, want)
		}
	}
	on = false
	p.refresh(context.Background())
	if len(asked) != 1 {
		t.Errorf("captured with nobody connected: %q", asked[1:])
	}
}
