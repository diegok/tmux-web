package tmux_test

import (
	"errors"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/diegok/tmux-web/internal/tmux"
	"github.com/diegok/tmux-web/internal/tmux/testutil"
)

// askingPane is a pane running as claude with a captured permission dialog on
// its screen. It echoes what it is sent, which is how a test sees what arrived.
func askingPane(t *testing.T, agent, fixture string) (*testutil.Server, *tmux.Client, string) {
	t.Helper()
	path, err := filepath.Abs(filepath.Join("testdata", fixture))
	if err != nil {
		t.Fatal(err)
	}
	srv := testutil.NewServer(t)
	pane := srv.Run(t, "new-session", "-d", "-s", "work", "-x", "200", "-y", "60", "-P", "-F", "#{pane_id}",
		"cat '"+path+"'; exec '"+testutil.FakeAgent(t, agent)+"'")
	c := tmux.NewClient(srv.Args())
	eventually(t, func() bool {
		return srv.Run(t, "display-message", "-p", "-t", pane, "#{pane_current_command}") == agent
	})
	return srv, c, pane
}

func TestAnswerTypesTheNumberOfAChoiceStillOnScreen(t *testing.T) {
	srv, c, pane := askingPane(t, "claude", "claude-blocked.txt")
	screen := func() string { return srv.Run(t, "capture-pane", "-p", "-t", pane) }
	q := tmux.ExtractQuestion("claude", screen())
	if q == nil {
		t.Fatal("the fixture asks nothing")
	}
	before := screen()

	for name, call := range map[string]func() error{
		"another question": func() error { return c.Answer(t.Context(), pane, "Delete everything?", q.Choices[0], 1) },
		"another choice":   func() error { return c.Answer(t.Context(), pane, q.Text, q.Choices[1], 1) },
		"no such number":   func() error { return c.Answer(t.Context(), pane, q.Text, q.Choices[0], 9) },
	} {
		if err := call(); !errors.Is(err, tmux.ErrQuestionGone) {
			t.Errorf("%s: err = %v, want ErrQuestionGone", name, err)
		}
	}
	if err := c.Answer(t.Context(), "work", q.Text, q.Choices[0], 1); err == nil {
		t.Error("a session name was taken for a pane id")
	}
	srv.Run(t, "copy-mode", "-t", pane)
	if err := c.Answer(t.Context(), pane, q.Text, q.Choices[2], 3); err == nil {
		t.Error("answered a pane in copy mode, where the key moves the cursor instead")
	}
	srv.Run(t, "send-keys", "-t", pane, "-X", "cancel")
	if got := screen(); got != before {
		t.Fatalf("a refused answer reached the pane:\n%s", got)
	}

	if err := c.Answer(t.Context(), pane, q.Text, q.Choices[2], 3); err != nil {
		t.Fatal(err)
	}
	eventually(t, func() bool {
		return strings.Count(screen(), "3") == strings.Count(before, "3")+1
	})
}

// A digit typed at pi filters its menu.
func TestAnswerIsOnlyForAnAgentThatTakesDigits(t *testing.T) {
	srv, c, pane := askingPane(t, "pi", "pi-blocked.txt")
	q := tmux.ExtractQuestion("pi", srv.Run(t, "capture-pane", "-p", "-t", pane))
	if q == nil {
		t.Fatal("the fixture asks nothing")
	}
	if err := c.Answer(t.Context(), pane, q.Text, q.Choices[0], 1); !errors.Is(err, tmux.ErrQuestionGone) {
		t.Errorf("err = %v, want ErrQuestionGone", err)
	}
}

func eventually(t *testing.T, ok func() bool) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); !ok(); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(deadline) {
			t.Fatal("it never happened")
		}
	}
}
