package tmux

import (
	"context"
	"os"
	"strings"
	"testing"

	"github.com/diegok/tmux-web/internal/tmux/testutil"
)

// A daemon started with no UTF-8 locale -- a minimal service environment -- is
// told by tmux that it cannot be sent UTF-8, and tmux then rewrites every
// control and non-ASCII byte of its output to "_". The separator is a control
// byte, so not a name but the whole record goes.
func TestTheSnapshotDoesNotDependOnTheLocale(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "ñandú", "-x", "80", "-y", "24")
	t.Setenv("LC_ALL", "C")
	// Unset and not emptied: tmux takes $TMUX existing at all as a promise of
	// UTF-8. Setenv first, for the restore it registers.
	t.Setenv("TMUX", "")
	os.Unsetenv("TMUX")

	c := NewClient(srv.Args())
	p, err := c.Poll(context.Background())
	if err != nil || len(p.Rows) != 1 || p.Rows[0].SessionName != "ñandú" || !p.HaveServerStart {
		t.Errorf("Poll = %+v, %v; want the one pane of ñandú", p, err)
	}
	rows, err := c.Snapshot(context.Background())
	if err != nil || len(rows) != 1 || rows[0].SessionName != "ñandú" {
		t.Errorf("Snapshot = %+v, %v; want the one pane of ñandú", rows, err)
	}
}

// An unreadable snapshot is not an empty one: published as no panes and no
// error, it blanks the sidebar and says nothing.
func TestASnapshotNobodyCanReadIsAnError(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work")
	orig := batchArgs
	t.Cleanup(func() { batchArgs = orig })
	batchArgs = func() []string { return []string{"list-panes", "-a", "-F", "S_#{pane_id}_x"} }

	p, err := NewClient(srv.Args()).Poll(context.Background())
	if err == nil || !strings.Contains(err.Error(), "none of the 1 ") {
		t.Errorf("Poll = %+v, %v; want an error saying the row could not be read", p, err)
	}
}
