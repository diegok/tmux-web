package tmux

import (
	"context"
	"testing"
	"time"
)

// What a FORCED poll may conclude. The classifier and the evidence rules count
// polls on the assumption that polls are an interval apart, and PollNow's are
// not: two management verbs in a second capture the same frame of a spinner.

// forcedFixture is a poller on a clock the test moves, whose forced polls go
// through the real loop.
type forcedFixture struct {
	t        *testing.T
	p        *Poller
	rows     []Row
	reports  map[string]string
	screens  map[string]string
	captured []string
	on       bool
	now      time.Time
}

func newForcedFixture(t *testing.T, rows ...Row) *forcedFixture {
	t.Helper()
	f := &forcedFixture{t: t, rows: rows, on: true, now: time.UnixMilli(1789075200000),
		reports: map[string]string{}, screens: map[string]string{}}
	f.p = reportPoller(&f.rows, f.reports, f.screens, &f.captured, &f.on)
	f.p.nowFn = func() time.Time { return f.now }
	return f
}

// tick is one poll on the grid.
func (f *forcedFixture) tick() {
	f.now = f.now.Add(1500 * time.Millisecond)
	f.p.refresh(context.Background())
}

// force is one PollNow through a poll loop that never ticks, run without Start
// so that the forced poll is the only one that happens.
func (f *forcedFixture) force() {
	f.t.Helper()
	f.now = f.now.Add(100 * time.Millisecond)
	before := len(f.captured)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	done := make(chan struct{})
	go func() { defer close(done); f.p.loop(ctx, nil) }()
	if err := f.p.PollNow(ctx); err != nil {
		f.t.Fatalf("PollNow: %v", err)
	}
	cancel()
	<-done
	if n := len(f.captured) - before; n != 0 {
		f.t.Errorf("a forced poll took %d captures, want none", n)
	}
}

func agentRow(id, command string) Row { return Row{PaneID: id, Command: command} }

func TestForcedPollsBetweenRepaintsAreNotStillness(t *testing.T) {
	f := newForcedFixture(t, agentRow("%1", "claude"))
	f.screens["%1"] = "spinner 1"
	f.tick()
	f.screens["%1"] = "spinner 2"
	f.tick()
	for range 5 {
		f.force()
		if r := stateOf(t, f.p, "%1"); r.AgentState != StateWorking || r.FinishedAt != 0 || r.StateSource != SourceScreen {
			t.Fatalf("a working agent became %q (finishedAt %d, source %q) on a forced poll",
				r.AgentState, r.FinishedAt, r.StateSource)
		}
	}
	// And the counters are where the last tick left them: a screen that really
	// has stopped still takes settleAfter ticks to say so, no fewer and no more.
	f.tick()
	if r := stateOf(t, f.p, "%1"); r.AgentState != StateWorking {
		t.Fatalf("idle one tick after the last repaint: the forced polls were counted")
	}
	f.tick()
	if r := stateOf(t, f.p, "%1"); r.AgentState != StateIdle || r.FinishedAt != f.now.UnixMilli() {
		t.Fatalf("state %q, finishedAt %d after settling; the forced polls lost the run", r.AgentState, r.FinishedAt)
	}
	finished := f.now.UnixMilli()
	f.force()
	if r := stateOf(t, f.p, "%1"); r.AgentState != StateIdle || r.FinishedAt != finished {
		t.Errorf("state %q, finishedAt %d; a forced poll must carry the finish over", r.AgentState, r.FinishedAt)
	}
}

func TestAForcedPollCarriesTheQuestion(t *testing.T) {
	f := newForcedFixture(t, agentRow("%1", "claude"))
	f.screens["%1"] = readFixture(t, "claude-blocked.txt")
	f.tick()
	want := stateOf(t, f.p, "%1")
	if want.AgentState != StateBlocked || want.Question == nil {
		t.Fatalf("fixture is not a readable dialog: %+v", want)
	}
	f.force()
	if r := stateOf(t, f.p, "%1"); r.AgentState != StateBlocked || r.Question == nil || r.Question.Text != want.Question.Text {
		t.Errorf("state %q, question %+v after a forced poll", r.AgentState, r.Question)
	}
}

// The rows themselves are what the poll was forced for.
func TestAForcedPollDoesNotLendAStateToADifferentAgent(t *testing.T) {
	f := newForcedFixture(t, agentRow("%1", "claude"), agentRow("%2", "claude"), agentRow("%3", "claude"))
	for _, id := range []string{"%1", "%2", "%3", "%4"} {
		f.screens[id] = "still"
	}
	for range 3 {
		f.tick()
	}
	f.rows = []Row{agentRow("%1", "claude"), agentRow("%2", "pi"), agentRow("%3", "zsh"), agentRow("%4", "claude")}
	f.force()
	for id, want := range map[string]string{"%1": StateIdle, "%2": "", "%3": "", "%4": ""} {
		if r := stateOf(t, f.p, id); r.AgentState != want || r.FinishedAt != 0 {
			t.Errorf("%s (%s): state %q, finishedAt %d; want %q and none", id, r.Command, r.AgentState, r.FinishedAt, want)
		}
	}
	// And %3's memory went with its agent: back as claude, it is a first sight.
	f.rows = []Row{agentRow("%1", "claude"), agentRow("%2", "pi"), agentRow("%3", "claude"), agentRow("%4", "claude")}
	f.tick()
	for id, want := range map[string]string{"%1": StateIdle, "%2": StateWorking, "%3": StateWorking, "%4": StateWorking} {
		if r := stateOf(t, f.p, id); r.AgentState != want {
			t.Errorf("%s on the next tick: %q, want %q", id, r.AgentState, want)
		}
	}
}

func TestAForcedPollCarriesNothingAcrossAServerRestart(t *testing.T) {
	gen := "100"
	on := true
	p := NewPollerWith(Options{
		Poll: func(context.Context) (Poll, error) {
			return Poll{Rows: []Row{agentRow("%1", "claude")}, ServerStart: gen, HaveServerStart: true}, nil
		},
		Capture:   func(context.Context, string) (string, error) { return "still", nil },
		Connected: func() bool { return on },
	})
	for range 3 {
		p.refresh(context.Background())
	}
	gen = "200"
	p.poll(context.Background(), true)
	if r := stateOf(t, p, "%1"); r.AgentState != "" {
		t.Errorf("the new server's %%1 inherited %q from the old server's", r.AgentState)
	}
	gen, on = "200", true
	p.refresh(context.Background())
	on = false
	p.poll(context.Background(), true)
	if r := stateOf(t, p, "%1"); r.AgentState != "" {
		t.Errorf("state %q with nobody connected and no report, want none", r.AgentState)
	}
}

// A report costs no capture, so a forced poll reads one like any other poll
// does; what it must not do is spend the evidence windows.
func TestAForcedPollReadsReportsWithoutSpendingTheirWindows(t *testing.T) {
	t.Run("a report that has just arrived", func(t *testing.T) {
		f := newForcedFixture(t, agentRow("%1", "claude"))
		f.screens["%1"] = "still"
		f.tick()
		f.reports["%1"] = FormatReport(StateWorking, f.now.UnixMilli(), "run make")
		f.force()
		if r := stateOf(t, f.p, "%1"); r.AgentState != StateWorking || r.Activity != "run make" || r.StateSource != SourceEvent {
			t.Errorf("got %+v, want the report", r)
		}
	})
	t.Run("idle", func(t *testing.T) {
		f := newForcedFixture(t, agentRow("%1", "claude"))
		f.reports["%1"] = FormatReport(StateIdle, f.now.UnixMilli(), "")
		f.screens["%1"] = "before the last repaint"
		f.tick()
		for range NIdle + 1 {
			f.force()
			if r := stateOf(t, f.p, "%1"); r.StateSource != SourceEvent || r.FinishedAt != 0 {
				t.Fatalf("source %q, finishedAt %d; the window is still open", r.StateSource, r.FinishedAt)
			}
		}
		f.screens["%1"] = "final"
		for range NIdle - 1 {
			f.tick()
		}
		if r := stateOf(t, f.p, "%1"); r.StateSource != SourceEvent || r.FinishedAt == 0 {
			t.Errorf("source %q, finishedAt %d; a true turn end was dropped", r.StateSource, r.FinishedAt)
		}
	})
	t.Run("blocked", func(t *testing.T) {
		f := newForcedFixture(t, agentRow("%1", "claude"))
		f.reports["%1"] = FormatReport(StateBlocked, f.now.UnixMilli(), "")
		f.screens["%1"] = "the dialog has not painted yet"
		f.tick()
		for range NBlocked + 1 {
			f.force()
		}
		if r := stateOf(t, f.p, "%1"); r.AgentState != StateBlocked || r.StateSource != SourceEvent {
			t.Errorf("state %q from %q; the forced polls spent rule 2's count", r.AgentState, r.StateSource)
		}
	})
}
