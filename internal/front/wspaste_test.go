package front_test

import (
	"bytes"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/diegok/tmux-web/internal/ptybridge"
)

// Both directions: the browser compresses what it sends too, and an ack for
// every byte is what says a compressed paste was inflated whole.
func TestTheHandshakeNegotiatesCompression(t *testing.T) {
	f := defaultWSFixture(t)
	c, resp, err := f.tryDial(t, wsCanonical, "?session=work",
		&websocket.DialOptions{CompressionMode: websocket.CompressionContextTakeover})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer c.CloseNow()
	ext := resp.Header.Get("Sec-WebSocket-Extensions")
	if !strings.Contains(ext, "permessage-deflate") || strings.Contains(ext, "no_context_takeover") {
		t.Fatalf("Sec-WebSocket-Extensions = %q, want permessage-deflate with context takeover", ext)
	}

	wsWrite(t, c, ptybridge.EncodeData(bytes.Repeat([]byte("x"), 1000)))
	if got := wsReadAck(t, c, 15*time.Second, 1000); got != 1000 {
		t.Errorf("acknowledged %d of 1000 compressed bytes", got)
	}
}

// A session that ends while a large paste is still going into it leaves the
// read loop inside a pty write that nothing will ever drain. The teardown used
// to wait for that loop before closing the pty, so the connection leaked: its
// goroutines, its fd, a zombie tmux client, and a registry entry that kept the
// poller believing a browser was connected.
//
// The disconnected line is written when the handler returns, which is what is
// being asserted.
func TestASessionKilledMidPasteStillEndsTheConnection(t *testing.T) {
	logs := captureLogs(t)
	f := defaultWSFixture(t)

	// Three rounds, because a kill that lands before the paste has backed up
	// proves nothing.
	for range 3 {
		c := f.dial(t, wsCanonical, "?session=work")
		tab := f.tabSession(t)

		wsWrite(t, c, ptybridge.EncodeData(bytes.Repeat([]byte("x"), 1_000_000)))
		f.srv.Run(t, "kill-session", "-t", "="+tab)
		go func() { // answers the close handshake, as a browser does
			for {
				if _, _, err := c.Read(t.Context()); err != nil {
					return
				}
			}
		}()
	}
	// By connection id, so another test's late teardown cannot stand in for one
	// of these.
	for line := range strings.SplitSeq(logs(), "\n") {
		if strings.Contains(line, "terminal: connected") {
			waitForLine(t, logs, "terminal: disconnected", "conn="+field(line, "conn")+" ")
		}
	}
}
