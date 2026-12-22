package tmux

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"strconv"
	"strings"
)

// maxCaptureBatch bounds one invocation. tmux refuses a command line over
// about 16 KB, and a pane costs about 90 bytes of it.
const maxCaptureBatch = 64

// CaptureAll is Capture for several panes at the price of one fork. The map
// holds exactly what Capture would have returned for each pane, and no entry
// for one whose capture failed.
//
// Measured on 3.8, capture-pane costs the same couple of milliseconds for one
// pane as for six, because the fork is the cost.
func (c *Client) CaptureAll(ctx context.Context, paneIDs []string) map[string]string {
	screens := make(map[string]string, len(paneIDs))
	for rest := paneIDs; len(rest) > 0 && ctx.Err() == nil; {
		batch := rest[:min(len(rest), maxCaptureBatch)]
		decided := 0
		// One pane needs no delimiters. A malformed id is here too: Capture
		// refuses it, where in a batch tmux would resolve it to some pane.
		if len(batch) > 1 && allPaneIDs(batch) {
			decided = c.captureBatch(ctx, batch, captureNonce(), screens)
		}
		if decided == 0 {
			for _, id := range batch {
				if screen, err := c.Capture(ctx, id); err == nil {
					screens[id] = screen
				}
			}
			decided = len(batch)
		}
		rest = rest[decided:]
	}
	return screens
}

// captureBatch captures several panes in one invocation and returns how many of
// them it decided, counting from the first; 0 means the output could not be
// trusted and nothing was recorded.
//
// tmux abandons a command list at the first command that fails, so a pane that
// has died since the snapshot ends the batch there. It is the last one decided,
// with no screen, and the caller goes on from the one after it.
func (c *Client) captureBatch(ctx context.Context, ids []string, nonce string, screens map[string]string) int {
	var args []string
	for i, id := range ids {
		args = append(args, "display-message", "-p", captureMark(nonce, i), ";",
			"capture-pane", "-p", "-J", "-t", id, ";")
	}
	args = append(args, "display-message", "-p", captureMark(nonce, len(ids)))

	out, err := c.runKeepingOutput(ctx, args...)
	bodies, marks, ok := splitCaptures(out, nonce)
	switch {
	case !ok, err == nil && marks != len(ids)+1, marks > len(ids)+1:
		return 0
	case marks == 0:
		// Not one command ran: no server, or no time left. Asking pane by pane
		// would get the same answer once per pane.
		return len(ids)
	}
	for i, body := range bodies {
		screens[ids[i]] = body
	}
	return min(marks, len(ids))
}

// splitCaptures cuts a batch's output at its marks: bodies are the captures
// that have a mark on both sides, and marks how many there were.
//
// ok is false unless the marks are exactly 0, 1, 2... in that order. The nonce
// alone nearly settles it -- a screen drawn before the batch cannot hold it --
// but it is on tmux's command line, and a program could read that from /proc
// and print a mark while the batch runs. The real mark still arrives, so a
// forged one is always a repeat or out of turn.
func splitCaptures(out, nonce string) (bodies []string, marks int, ok bool) {
	body := 0 // where the capture after the last mark starts
	for pos := 0; pos < len(out); {
		line, _, _ := strings.Cut(out[pos:], "\n")
		next := min(pos+len(line)+1, len(out))
		if strings.HasPrefix(line, nonce) {
			if line != captureMark(nonce, marks) {
				return nil, 0, false
			}
			if marks > 0 {
				// The trim is Run's, which is what Capture returns through.
				bodies = append(bodies, strings.TrimRight(out[body:pos], "\n"))
			}
			marks++
			body = next
		}
		pos = next
	}
	return bodies, marks, true
}

func captureMark(nonce string, i int) string { return nonce + ":" + strconv.Itoa(i) }

func captureNonce() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return "tmux-web-" + hex.EncodeToString(b)
}

func allPaneIDs(ids []string) bool {
	for _, id := range ids {
		if ValidatePaneID(id) != nil {
			return false
		}
	}
	return true
}
