package front

import (
	"context"
	"crypto/tls"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/coder/websocket"
	"golang.org/x/sys/unix"
)

// Over TLS as well, which is how everybody but a developer runs this and where
// the socket is one layer further down.
func TestATerminalSocketHoldsLittleUnsentOutput(t *testing.T) {
	for name, start := range map[string]func(*httptest.Server){
		"plain": (*httptest.Server).Start,
		"tls":   (*httptest.Server).StartTLS,
	} {
		t.Run(name, func(t *testing.T) {
			got := make(chan int, 1)
			srv := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				server := r.Context().Value(connKey{}).(net.Conn)
				c, err := websocket.Accept(limitUnsent(w), r, wsAcceptOptions())
				if err != nil {
					t.Error(err)
					return
				}
				defer c.CloseNow()
				got <- unsentLimitOf(t, server)
			}))
			srv.Config.ConnContext = withConn
			start(srv)
			defer srv.Close()

			c, _, err := websocket.Dial(t.Context(), srv.URL, &websocket.DialOptions{HTTPClient: srv.Client()})
			if err != nil {
				t.Fatal(err)
			}
			defer c.CloseNow()
			if n := <-got; n != unsentLimit {
				t.Errorf("TCP_NOTSENT_LOWAT = %d, want %d", n, unsentLimit)
			}
		})
	}
}

func unsentLimitOf(t *testing.T, conn net.Conn) (n int) {
	t.Helper()
	if c, ok := conn.(*tls.Conn); ok {
		conn = c.NetConn()
	}
	raw, err := conn.(*net.TCPConn).SyscallConn()
	if err != nil {
		t.Error(err)
		return
	}
	_ = raw.Control(func(fd uintptr) {
		n, err = unix.GetsockoptInt(int(fd), unix.IPPROTO_TCP, unix.TCP_NOTSENT_LOWAT)
	})
	if err != nil {
		t.Error(err)
	}
	return n
}

type connKey struct{}

func withConn(ctx context.Context, c net.Conn) context.Context {
	return context.WithValue(ctx, connKey{}, c)
}
