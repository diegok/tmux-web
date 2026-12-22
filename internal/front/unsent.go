package front

import (
	"bufio"
	"net"
	"net/http"

	"golang.org/x/sys/unix"
)

// unsentLimit is how much of a terminal's output the kernel holds that it has
// not put on the wire yet.
//
// What the kernel has accepted can no longer be skipped, and left to itself it
// accepts megabytes: after a flood, a slow tab reads its way through all of it
// before it sees the screen as it is now. Kept short, the wait backs up to
// ptybridge's pump and from there to tmux, which drops the stale part. What is
// in flight is not counted, so a fast link is not held back; this is a few
// compressed redraws in hand for when an ack makes room.
const unsentLimit = 16 << 10

// limitUnsent returns w with unsentLimit put on the connection it is hijacked
// into. It is done there because certmagic owns its listeners, and because the
// limit is the terminal's: a page load wants the kernel's full buffer.
func limitUnsent(w http.ResponseWriter) http.ResponseWriter { return unsentLimiter{w} }

type unsentLimiter struct{ http.ResponseWriter }

// Unwrap is for http.ResponseController.
func (w unsentLimiter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (w unsentLimiter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	conn, brw, err := http.NewResponseController(w.ResponseWriter).Hijack()
	if err == nil {
		setUnsentLimit(conn)
	}
	return conn, brw, err
}

// setUnsentLimit does nothing where it cannot: the cost is a staler screen.
func setUnsentLimit(conn net.Conn) {
	if t, ok := conn.(interface{ NetConn() net.Conn }); ok { // *tls.Conn
		conn = t.NetConn()
	}
	tcp, ok := conn.(*net.TCPConn)
	if !ok {
		return
	}
	raw, err := tcp.SyscallConn()
	if err != nil {
		return
	}
	_ = raw.Control(func(fd uintptr) {
		_ = unix.SetsockoptInt(int(fd), unix.IPPROTO_TCP, unix.TCP_NOTSENT_LOWAT, unsentLimit)
	})
}
