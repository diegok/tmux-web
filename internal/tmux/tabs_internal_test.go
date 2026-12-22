package tmux

import (
	"context"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/diegok/tmux-web/internal/tmux/testutil"
)

// addTab is a browser tab's session, less the client: the option is what marks
// it, and destroy-unattached would only take it away.
func addTab(t *testing.T, srv *testutil.Server, base, name string) {
	t.Helper()
	srv.Run(t, "new-session", "-d", "-t", base, "-s", name)
	srv.Run(t, "set", "-t", "="+name+":", AppOption, "1")
}

// unfiltered is Poll as it was before the filter: every session's panes listed,
// and Dedupe left to throw the copies away.
func unfiltered(t *testing.T, srv *testutil.Server) Poll {
	t.Helper()
	out := srv.Run(t, batchArgs()...)
	rows, dropped, _ := ParseRows(out)
	if dropped != 0 {
		t.Fatalf("%d rows dropped", dropped)
	}
	paths := ParsePaths(out)
	for i := range rows {
		rows[i].Path = paths[rows[i].PaneID]
	}
	start, have := ParseServerStart(out)
	return Poll{Rows: Dedupe(rows), Reports: ParseReports(out), ServerStart: start, HaveServerStart: have}
}

func TestThePollIsTheSameWithTheTabsFilteredOut(t *testing.T) {
	const filterArg = `for a; do shift; case "$a" in *'` + ownersPanes + `'*) `
	for _, tc := range []struct {
		name string
		// panes is how many the setup leaves, so that two empty answers are not
		// taken for agreement.
		panes int
		// forks is what Poll may cost here.
		forks int
		setup func(t *testing.T, srv *testutil.Server)
		tmux  string
	}{
		{name: "no tabs", panes: 5, forks: 1},
		{name: "tabs on one session", panes: 5, forks: 1, setup: func(t *testing.T, srv *testutil.Server) {
			addTab(t, srv, "work", "_web-a")
			addTab(t, srv, "work", "_web-b")
		}},
		{name: "tabs on several, and a group of the owner's", panes: 5, forks: 1, setup: func(t *testing.T, srv *testutil.Server) {
			srv.Run(t, "new-session", "-d", "-t", "work", "-s", "zz-second-terminal")
			addTab(t, srv, "work", "_web-a")
			addTab(t, srv, "play", "_web-b")
		}},
		{name: "renamed under a tab", panes: 5, forks: 1, setup: func(t *testing.T, srv *testutil.Server) {
			addTab(t, srv, "work", "_web-a")
			srv.Run(t, "rename-session", "-t", "=work:", "renamed")
		}},
		{name: "renamed, and the old name taken again", panes: 6, forks: 1, setup: func(t *testing.T, srv *testutil.Server) {
			addTab(t, srv, "work", "_web-a")
			srv.Run(t, "rename-session", "-t", "=work:", "renamed")
			srv.Run(t, "new-session", "-d", "-s", "work", "exec sleep 300")
		}},
		{name: "base killed under its tabs", panes: 5, forks: 2, setup: func(t *testing.T, srv *testutil.Server) {
			addTab(t, srv, "work", "_web-a")
			addTab(t, srv, "work", "_web-b")
			srv.Run(t, "kill-session", "-t", "=work:")
		}},
		{name: "one base killed and another not", panes: 5, forks: 2, setup: func(t *testing.T, srv *testutil.Server) {
			addTab(t, srv, "work", "_web-a")
			addTab(t, srv, "play", "_web-b")
			srv.Run(t, "kill-session", "-t", "=play:")
		}},
		{name: "every session is a tab's", panes: 5, forks: 2, setup: func(t *testing.T, srv *testutil.Server) {
			addTab(t, srv, "work", "_web-a")
			addTab(t, srv, "play", "_web-b")
			srv.Run(t, "kill-session", "-t", "=play:")
			srv.Run(t, "kill-session", "-t", "=work:")
		}},
		{name: "a user session named like a tab", panes: 6, forks: 1, setup: func(t *testing.T, srv *testutil.Server) {
			srv.Run(t, "new-session", "-d", "-s", "_web-notes", "exec sleep 300")
			addTab(t, srv, "work", "_web-a")
		}},
		{name: "a tmux that refuses -f", panes: 5, forks: 2,
			tmux: filterArg + `echo 'command list-panes: unknown flag -f' >&2; exit 1;; esac; set -- "$@" "$a"; done`,
			setup: func(t *testing.T, srv *testutil.Server) {
				addTab(t, srv, "work", "_web-a")
			}},
		{name: "a tmux that ignores -f", panes: 5, forks: 1,
			tmux: filterArg + `a=1;; esac; set -- "$@" "$a"; done`,
			setup: func(t *testing.T, srv *testutil.Server) {
				addTab(t, srv, "work", "_web-a")
			}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := testutil.NewServer(t)
			srv.Run(t, "new-session", "-d", "-s", "work", "-x", "80", "-y", "24", "exec sleep 300")
			srv.Run(t, "split-window", "-t", "=work:", "exec sleep 300")
			srv.Run(t, "new-window", "-t", "=work:", "-n", "ñandú", "exec sleep 300")
			srv.Run(t, "new-session", "-d", "-s", "play", "exec sleep 300")
			srv.Run(t, "split-window", "-h", "-t", "=play:", "exec sleep 300")
			srv.Run(t, "set", "-p", "-t", "%0", LabelOption, "a label")
			srv.Run(t, "set", "-p", "-t", "%1", AgentOption, "1;idle;1789075200000")
			if tc.setup != nil {
				tc.setup(t, srv)
			}
			c := NewClient(srv.Args())

			// A pane reports its command as "tmux" until it has exec'd.
			for i := 0; ; i++ {
				settled := true
				for _, r := range unfiltered(t, srv).Rows {
					settled = settled && r.Command == "sleep"
				}
				if settled {
					break
				}
				if i == 200 {
					t.Fatal("the panes never settled")
				}
				time.Sleep(10 * time.Millisecond)
			}

			want := unfiltered(t, srv)
			if tc.tmux != "" {
				fakeTmux(t, tc.tmux)
			}
			var got Poll
			var err error
			forks := countForks(t, func() { got, err = c.Poll(context.Background()) })
			if err != nil {
				t.Fatal(err)
			}
			if len(want.Rows) != tc.panes || !want.HaveServerStart || want.Reports["%1"] == "" {
				t.Fatalf("the fixture has %d panes, want %d: %+v", len(want.Rows), tc.panes, want)
			}
			if !reflect.DeepEqual(got, want) {
				t.Errorf("filtered:\n%+v\nunfiltered:\n%+v", got, want)
			}
			if forks != tc.forks {
				t.Errorf("%d tmux invocations, want %d", forks, tc.forks)
			}
		})
	}
}

// The filter earns its place only if tmux really stops listing the copies.
func TestTheFilteredReadListsEachPaneOnce(t *testing.T) {
	srv := testutil.NewServer(t)
	srv.Run(t, "new-session", "-d", "-s", "work")
	srv.Run(t, "split-window", "-t", "=work:")
	for _, tab := range []string{"_web-a", "_web-b", "_web-c"} {
		addTab(t, srv, "work", tab)
	}
	out := srv.Run(t, withoutTabs(batchArgs())...)
	for _, tag := range []string{snapshotTag, reportTag, pathTag} {
		if n := strings.Count("\n"+out, "\n"+tag+Sep); n != 2 {
			t.Errorf("block %s has %d lines for 2 panes", tag, n)
		}
	}
}
