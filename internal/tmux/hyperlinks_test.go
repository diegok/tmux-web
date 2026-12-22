package tmux_test

import (
	"bytes"
	"context"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/diegok/tmux-web/internal/tmux"
	"github.com/diegok/tmux-web/internal/tmux/testutil"
)

func TestEnableHyperlinksAppendsWithoutDiscardingDefaults(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work")

	before := srv.Run(t, "show", "-s", "terminal-features")
	if !strings.Contains(before, "xterm*") {
		t.Fatalf("expected tmux's own defaults to be present, got %q", before)
	}

	c := tmux.NewClient(srv.Args())
	if err := c.EnableHyperlinks(context.Background()); err != nil {
		t.Fatal(err)
	}

	after := srv.Run(t, "show", "-s", "terminal-features")
	if !strings.Contains(after, tmux.TermName+":hyperlinks") {
		t.Fatalf("hyperlinks not enabled for %s: %q", tmux.TermName, after)
	}
	// A bare `set -s` would replace the list; the defaults must survive.
	for _, def := range []string{"xterm*", "screen*", "rxvt*"} {
		if !strings.Contains(after, def) {
			t.Errorf("appending discarded tmux's own %q entry: %q", def, after)
		}
	}
}

// set -sa does not deduplicate, so a per-attach call would grow the option by
// one entry per browser tab.
func TestEnableHyperlinksIsIdempotent(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work")
	c := tmux.NewClient(srv.Args())

	for i := 0; i < 5; i++ {
		if err := c.EnableHyperlinks(context.Background()); err != nil {
			t.Fatal(err)
		}
	}

	after := srv.Run(t, "show", "-s", "terminal-features")
	if n := strings.Count(after, tmux.TermName+":hyperlinks"); n != 1 {
		t.Fatalf("feature appears %d times after 5 calls, want 1:\n%s", n, after)
	}
}

// The user's own terminal must not start receiving OSC 8 because of this.
func TestEnableHyperlinksLeavesOtherTerminalsAlone(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work")
	if err := tmux.NewClient(srv.Args()).EnableHyperlinks(context.Background()); err != nil {
		t.Fatal(err)
	}

	after := srv.Run(t, "show", "-s", "terminal-features")
	for _, line := range strings.Split(after, "\n") {
		if strings.Contains(line, "hyperlinks") && !strings.Contains(line, tmux.TermName) {
			t.Fatalf("hyperlinks enabled for a TERM other than the web client's: %q", line)
		}
	}
}

// featuresOf is every feature the list gives the web client's TERM, and how many
// entries it took.
func featuresOf(t *testing.T, srv *testutil.Server) (features []string, entries int) {
	t.Helper()
	for _, line := range strings.Split(srv.Run(t, "show", "-s", "terminal-features"), "\n") {
		if _, list, ok := strings.Cut(line, tmux.TermName+":"); ok {
			features = append(features, strings.Split(list, ":")...)
			entries++
		}
	}
	return features, entries
}

// A tmux server outlives the daemon, so one configured by an older build -- with
// hyperlinks and nothing else -- has to gain what this build adds, once.
func TestEnableHyperlinksUpgradesAServerAnOlderBuildConfigured(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work")
	srv.Run(t, "set", "-sa", "terminal-features", ","+tmux.TermName+":hyperlinks")
	c := tmux.NewClient(srv.Args())

	for i := range 3 {
		if err := c.EnableHyperlinks(context.Background()); err != nil {
			t.Fatal(err)
		}
		features, entries := featuresOf(t, srv)
		slices.Sort(features)
		if !slices.Equal(features, []string{"hyperlinks", "sync"}) || entries != 2 {
			t.Fatalf("after call %d: features %q in %d entries, want each of hyperlinks and sync once, in 2",
				i+1, features, entries)
		}
	}
}

// What sync is for, end to end: tmux brackets a redraw so that the browser can
// paint it whole. Read off a real attach, because the option only says what was
// asked for.
func TestTheWebClientGetsSynchronizedOutput(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(t *testing.T, srv *testutil.Server)
	}{
		{"fresh server", func(*testing.T, *testutil.Server) {}},
		{"server an older build configured", func(t *testing.T, srv *testutil.Server) {
			srv.Run(t, "set", "-sa", "terminal-features", ","+tmux.TermName+":hyperlinks")
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			// The entry ptybridge embeds; without it tmux refuses the TERM.
			terminfo, err := filepath.Abs("../ptybridge/terminfo")
			if err != nil {
				t.Fatal(err)
			}
			t.Setenv("TERM", tmux.TermName)
			t.Setenv("TERMINFO_DIRS", terminfo+":")

			srv := testutil.NewServer(t)
			srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24", "/bin/sh")
			tc.setup(t, srv)
			if err := tmux.NewClient(srv.Args()).EnableHyperlinks(context.Background()); err != nil {
				t.Fatal(err)
			}
			_, tty, _ := startAttached(t, srv, "work")
			srv.Run(t, "send-keys", "-t", "work:", "seq 1 300; echo DO''NE", "Enter")

			// Ended by a deadline on the tty rather than by a goroutine, so that
			// a client that never syncs fails instead of hanging.
			_ = tty.SetReadDeadline(time.Now().Add(5 * time.Second))
			var out []byte
			buf := make([]byte, 32<<10)
			for !bytes.Contains(out, []byte("DONE")) {
				n, err := tty.Read(buf)
				out = append(out, buf[:n]...)
				if err != nil {
					t.Fatalf("reading the attach: %v, after %d bytes", err, len(out))
				}
			}
			if !bytes.Contains(out, []byte("\x1b[?2026h")) {
				t.Errorf("no synchronized block in %d bytes of redraw", len(out))
			}
		})
	}
}

func TestEnableHyperlinksWithNoServerIsNotAnError(t *testing.T) {
	if err := tmux.NewClient(testutil.NewServer(t).Args()).EnableHyperlinks(context.Background()); err != nil {
		t.Fatalf("EnableHyperlinks on a dead server = %v, want nil", err)
	}
}
