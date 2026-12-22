package tmux_test

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/diegok/tmux-web/internal/tmux"
	"github.com/diegok/tmux-web/internal/tmux/testutil"
)

// semicolonEndings are the values tmux rewrites when they reach its argv bare:
// an argument ending in ";" is a command separator to it, with or without
// something in front, and one ending in `\;` is its own escape for a literal.
var semicolonEndings = []string{"build;", `build\;`, "build;;", ";"}

func TestNamesAndLabelsKeepATrailingSemicolon(t *testing.T) {
	for _, want := range semicolonEndings {
		t.Run(want, func(t *testing.T) {
			f := newManageFixture(t)
			ctx := context.Background()

			if err := f.c.SetLabel(ctx, f.pane, want); err != nil {
				t.Errorf("SetLabel: %v", err)
			}
			if err := f.c.RenameWindow(ctx, f.window, want); err != nil {
				t.Errorf("RenameWindow: %v", err)
			}
			if err := f.c.RenameSession(ctx, f.session, want); err != nil {
				t.Errorf("RenameSession: %v", err)
			}
			row := paneRow(t, f.c, f.pane)
			// tmux escapes a backslash in any name it stores ("a\b" reads back
			// as "a\\b"), wherever it is; an option value it keeps as given.
			wantName := strings.ReplaceAll(want, `\`, `\\`)
			if row.Label != want || row.SessionName != wantName || row.WindowName != wantName {
				t.Errorf("label %q, session %q, window %q; want %q and, for both names, %q",
					row.Label, row.SessionName, row.WindowName, want, wantName)
			}

			win, err := f.c.NewWindow(ctx, f.session, want, "")
			if err != nil {
				t.Fatalf("NewWindow: %v", err)
			}
			if got := f.srv.Run(t, "display-message", "-p", "-t", win, "#{window_name}"); got != wantName {
				t.Errorf("new window is named %q, want %q", got, wantName)
			}
		})
	}
}

func TestNewSessionKeepsATrailingSemicolon(t *testing.T) {
	f := newManageFixture(t)
	dir := filepath.Join(t.TempDir(), "d;")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	id, err := f.c.NewSession(context.Background(), "build;", dir)
	if err != nil {
		t.Fatalf("NewSession: %v", err)
	}
	if got := f.srv.Run(t, "display-message", "-p", "-t", id, "#{session_name}"); got != "build;" {
		t.Errorf("session is named %q, want %q", got, "build;")
	}
	if got := f.srv.Run(t, "display-message", "-p", "-t", id, "#{session_path}"); got != dir {
		t.Errorf("session path = %q, want %q", got, dir)
	}
}

func TestNewPanesOpenInADirectoryEndingInASemicolon(t *testing.T) {
	f := newManageFixture(t)
	dir := filepath.Join(t.TempDir(), "d;")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	// The source pane gets there with cd, so that this helper does not lean on
	// the escaping under test.
	pane := f.srv.Run(t, "split-window", "-t", f.pane, "-P", "-F", "#{pane_id}",
		"cd '"+dir+"' && exec sleep 300")
	want := realPath(t, dir)
	path := func(id string) string {
		var got string
		for i := 0; i < 200; i++ {
			got = paneRowPath(t, f, id)
			if got == want {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		return got
	}
	if got := path(pane); got != want {
		t.Fatalf("the source pane is in %q, want %q", got, want)
	}

	split, err := f.c.SplitPane(context.Background(), pane, tmux.SplitRight)
	if err != nil {
		t.Fatalf("SplitPane: %v", err)
	}
	if got := path(split); got != want {
		t.Errorf("the split opened in %q, want %q", got, want)
	}
	win, err := f.c.NewWindow(context.Background(), f.session, "", pane)
	if err != nil {
		t.Fatalf("NewWindow: %v", err)
	}
	if got := path(f.srv.Run(t, "list-panes", "-t", win, "-F", "#{pane_id}")); got != want {
		t.Errorf("the window opened in %q, want %q", got, want)
	}
}

func paneRowPath(t *testing.T, f *manageFixture, id string) string {
	t.Helper()
	return f.srv.Run(t, "list-panes", "-t", id, "-f", "#{==:#{pane_id},"+id+"}", "-F", "#{pane_current_path}")
}

// Now that such a session can be created, the tab has to be able to attach to
// it: a bare base would end new-session early and leave the tab ungrouped.
func TestAttachToASessionEndingInASemicolon(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", `build\;`)

	name, _, _ := startAttached(t, srv, "=build;")
	if got := srv.Run(t, "display-message", "-p", "-t", "="+name+":", "#{session_group}"); got != "build;" {
		t.Errorf("the tab's session is in group %q, want %q", got, "build;")
	}
}
