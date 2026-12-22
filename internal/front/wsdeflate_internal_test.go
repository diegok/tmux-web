package front

import (
	"bytes"
	"context"
	"math/rand"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/diegok/tmux-web/internal/ptybridge"
)

// Context takeover makes every frame depend on the ones before it, so one frame
// out of step corrupts the rest of the terminal. Sizes sit on both sides of the
// library's 128-byte threshold, and control frames share the stream.
func TestTheCompressedStreamArrivesByteForByte(t *testing.T) {
	rng := rand.New(rand.NewSource(1))
	var chunks [][]byte
	for i := range 600 {
		size := []int{1, 7, 126, 127, 128, 129, 600, 4096, 32 * 1024}[i%9]
		b := make([]byte, size)
		if i%2 == 0 {
			rng.Read(b) // incompressible, and every byte value
		} else {
			for j := range b {
				b[j] = "\x1b[38;5;12mworking \xe2\x94\x82"[(i+j)%21]
			}
		}
		chunks = append(chunks, b)
	}

	stats := &wsStats{}
	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, wsAcceptOptions())
		if err != nil {
			return
		}
		out, ctrl := make(chan []byte), make(chan []byte, 1)
		go func() {
			defer close(out)
			for i, b := range chunks {
				if i%10 == 0 {
					ctrl <- []byte(`{"type":"ack","bytes":1}`)
				}
				out <- b
			}
		}()
		exit := wsWriteLoop(r.Context(), conn, out, ctrl, stats, nil)
		_ = conn.Close(exit.status, exit.reason)
	}))
	defer ts.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	c, resp, err := websocket.Dial(ctx, "ws"+strings.TrimPrefix(ts.URL, "http"),
		&websocket.DialOptions{CompressionMode: websocket.CompressionContextTakeover})
	if err != nil {
		t.Fatal(err)
	}
	defer c.CloseNow()
	if ext := resp.Header.Get("Sec-WebSocket-Extensions"); !strings.Contains(ext, "permessage-deflate") {
		t.Fatalf("extensions = %q: this test is not testing compression", ext)
	}
	c.SetReadLimit(1 << 20)

	for i := 0; i < len(chunks); {
		_, msg, err := c.Read(ctx)
		if err != nil {
			t.Fatalf("chunk %d: %v", i, err)
		}
		kind, payload, err := ptybridge.Decode(msg)
		if err != nil {
			t.Fatalf("chunk %d: %v", i, err)
		}
		if kind == ptybridge.FrameControl {
			continue
		}
		if !bytes.Equal(payload, chunks[i]) {
			t.Fatalf("chunk %d (%d bytes) arrived changed", i, len(chunks[i]))
		}
		i++
	}
}
