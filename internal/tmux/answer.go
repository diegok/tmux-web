package tmux

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// ErrQuestionGone is an answer to a question that is not on the screen any more.
var ErrQuestionGone = errors.New("the agent is no longer asking that; nothing was sent")

// numbered is a choice line of claude's dialog, with its number apart.
var numbered = regexp.MustCompile(`^(?:❯ )?(\d+)\. (.*)$`)

// Answer picks a choice of the question a blocked agent is asking, by typing its
// number.
//
// The browser's copy of the question is up to a poll old, and a number typed at
// whatever came next would approve something nobody read. So the screen is read
// again here, and question, number and choice must all still be on it. What is
// left of the race is the time between two tmux commands.
//
// Claude only, because only there is a digit an answer: pi's menu filters by
// what is typed and opencode's is driven with the arrows.
func (c *Client) Answer(ctx context.Context, paneID, question, choice string, number int) error {
	if err := ValidatePaneID(paneID); err != nil {
		return fmt.Errorf("answer: %w", err)
	}
	if number < 1 || number > 9 {
		return fmt.Errorf("answer: choice %d is not a single key", number)
	}
	out, err := c.Run(ctx, "display-message", "-p", "-t", paneID, "#{pane_in_mode} #{pane_current_command}")
	if err != nil {
		return err
	}
	mode, command, _ := strings.Cut(out, " ")
	if command != "claude" {
		return ErrQuestionGone
	}
	if mode != "0" {
		return errors.New("the pane is in copy mode; leave it and answer again")
	}
	screen, err := c.Capture(ctx, paneID)
	if err != nil {
		return err
	}
	q := ExtractQuestion(command, screen)
	if q == nil || q.Text != question || number > len(q.Choices) || q.Choices[number-1] != choice ||
		!drawnAs(screen, number, choice) {
		return ErrQuestionGone
	}
	_, err = c.Run(ctx, "send-keys", "-t", paneID, "-l", fmt.Sprint(number))
	return err
}

// drawnAs reports whether the screen itself gives choice that number. The
// extractor counts lines and drops the numbers, so a list that is not drawn from
// its first entry would otherwise be answered one off.
func drawnAs(screen string, number int, choice string) bool {
	for _, line := range strings.Split(screen, "\n") {
		m := numbered.FindStringSubmatch(strings.TrimSpace(line))
		// A prefix, because a long choice wraps.
		if m != nil && m[1] == fmt.Sprint(number) && m[2] != "" && strings.HasPrefix(choice, m[2]) {
			return true
		}
	}
	return false
}
