package ptybridge

import (
	"context"
	"log/slog"
	"os"
	"os/exec"
	"sync"
	"sync/atomic"
	"time"

	"github.com/creack/pty"
	"github.com/diegok/tmux-web/internal/tmux"
	"golang.org/x/sys/unix"
)

// outputBuffer bounds how much PTY output may queue for a slow client, in
// reads. Small on purpose: everything queued here is a screen the tab will be
// shown late. Once it is full the pump stops reading, tmux finds its client
// slow, and tmux drops the output that has gone stale and redraws instead.
const outputBuffer = 16

// stallTimeout is how long the pump waits for a reader that takes nothing
// before it gives the tab up.
//
// It has to end, because tmux only discards while the client drains a little:
// for one that has stopped, it keeps everything, in the server the owner's own
// sessions live in. Measured at 23MB/s under a flood, and 147KB/s watching an
// agent, so ten seconds is about 230MB at the very worst and 1.5MB in practice.
// And not much shorter, because a link that stalls for a few seconds and comes
// back is ordinary, and closing it costs a reattach and a repaint.
//
// A var rather than a const only so a test can shorten it.
var stallTimeout = 10 * time.Second

// killTimeout bounds the teardown tmux call. Close runs on the pump goroutine
// on the overflow path, and the output channel is not closed until Close
// returns, so a wedged tmux server must not be able to park teardown forever
// with a reader still waiting to learn the session ended.
const killTimeout = 5 * time.Second

// How long a call addressed to this tab's session waits for a freshly spawned
// attach to have created it, and how often it asks. The wait is generous
// because losing it is permanent for that socket -- nothing asks again -- and
// cheap because the normal answer arrives on the first or second attempt; it is
// bounded well inside the caller's own tmux timeout so that a session which
// never appears fails as a warning rather than as a stalled read loop.
const (
	attachWait  = 2 * time.Second
	attachRetry = 25 * time.Millisecond
)

// hyperlinkTimeout bounds the one tmux call Open makes before the browser has a
// terminal.
//
// It runs before the pty is started, so before the read, write and ping loops
// that bound everything else on this path exist, and on a context ws.go hands
// it deliberately unwired from the request -- so nothing else can end it. Two
// seconds because of what the two outcomes are worth: waiting costs the owner a
// blank terminal while they stare at it, and giving up costs clickable links,
// which is what Open already treats a failed check as costing. A healthy server
// answers a `show` in milliseconds.
//
// A var rather than a const only so a test can shorten it; nothing in
// production assigns it.
var hyperlinkTimeout = 2 * time.Second

// enableHyperlinks is the hyperlink check as Open makes it.
//
// A package-level var for the same reason tmux.batchArgs is one: the real thing
// talks to a tmux server, a wedged server cannot be produced on cue, and this
// is the only seam through which a test can hold the check up and see what Open
// does about it. Nothing in production reassigns it.
var enableHyperlinks = func(ctx context.Context, args []string) error {
	return tmux.NewClient(args).EnableHyperlinks(ctx)
}

type Config struct {
	TmuxArgs []string // server selection, e.g. {"-L", "sock"}; nil for default
	Base     string   // the real session to group onto
	Cols     uint16
	Rows     uint16
}

// Session is one browser tab's tmux client: a throwaway session grouped onto a
// real one, attached under a PTY.
type Session struct {
	name string
	cmd  *exec.Cmd
	pty  *os.File
	out  chan []byte
	tm   *tmux.Client

	// Set by the pump, before it closes the session, when the reader fell
	// behind. See Overflowed: the two ways this stream can end want opposite
	// things from the browser, and the closed channel alone cannot tell them
	// apart.
	overflow atomic.Bool

	stall     time.Duration // stallTimeout, as it was at Open
	closing   chan struct{} // closed by Close, to free a waiting pump
	closeOnce sync.Once
}

// Open starts the attach and begins pumping its output.
//
// ctx is not wired to the process lifetime: the session outlives whatever
// request opened it and is ended by Close, not by a cancelled context. It is
// taken so the signature stays honest as an I/O-performing constructor and so
// callers pass one habitually.
func Open(ctx context.Context, cfg Config) (*Session, error) {
	// Idempotent, and cheap: one `show` per attach, and a `set` only the very
	// first time. Done here rather than only at daemon startup because the tmux
	// server may not have existed then -- the user can start one at any point.
	// A failure costs clickable links, not the terminal, so it is logged.
	//
	// Under a deadline of its own, because "a failure costs clickable links"
	// is only true of a call that ends: ctx here is the session's, which
	// nothing cancels until Close, so a wedged server would hold the tab on
	// this line with no terminal, no loops, and nothing to notice.
	hctx, cancel := context.WithTimeout(ctx, hyperlinkTimeout)
	err := enableHyperlinks(hctx, cfg.TmuxArgs)
	cancel()
	if err != nil {
		slog.Warn("ptybridge: could not enable tmux hyperlinks", "err", err)
	}

	name := tmux.NewSessionName()
	args := append([]string{}, cfg.TmuxArgs...)
	// The browser is always UTF-8. tmux decides from the locale, and a daemon
	// started without one would get "_" for every character that is not ASCII.
	args = append(args, "-u")
	args = append(args, tmux.AttachArgs(cfg.Base, name)...)

	cmd := exec.Command("tmux", args...)
	// TERM must match what wterm emulates, whatever the daemon inherited --
	// it is started from a login session, a service manager or a cron-like
	// context, and tmux refuses to attach under some of those (TERM=dumb
	// fails with "terminal does not support clear"). tmux advertises
	// tmux-256color to programs inside the session, which is expected and
	// separate from this.
	//
	// TermName rather than xterm-256color so tmux will send OSC 8 hyperlinks
	// here without also sending them to the user's own terminal; see terminfo.go.
	// If the entry cannot be written, fall back rather than refuse to open a
	// terminal: losing clickable links is worth far less than losing the shell.
	env := append(os.Environ(), "TERM="+tmux.TermName)
	if dir, err := TerminfoDir(); err == nil {
		env = append(env, "TERMINFO_DIRS="+dir+":")
	} else {
		slog.Warn("ptybridge: no terminfo for "+tmux.TermName+", links will not be clickable", "err", err)
		env = append(env[:len(env)-1], "TERM=xterm-256color")
	}
	cmd.Env = env

	blocking, err := pty.StartWithSize(cmd, &pty.Winsize{Cols: cfg.Cols, Rows: cfg.Rows})
	if err != nil {
		return nil, err
	}
	f, err := nonblocking(blocking)
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, err
	}

	s := &Session{
		name: name,
		cmd:  cmd,
		pty:  f,
		out:  make(chan []byte, outputBuffer),
		tm:   tmux.NewClient(cfg.TmuxArgs),

		stall:   stallTimeout,
		closing: make(chan struct{}),
	}
	go s.pump()
	return s, nil
}

// nonblocking trades the pty master creack/pty returns for one the runtime
// poller drives, and closes the original.
//
// creack/pty calls File.Fd, which puts the descriptor in blocking mode for good.
// Close cannot interrupt a Read or Write on such a file, so a paste into a
// session that had just died parked its goroutine, and a thread, forever.
//
// A duplicate, because an os.File does not go back to the poller once Fd has
// been called on it. Nothing may call Fd on the result; see Resize.
func nonblocking(f *os.File) (*os.File, error) {
	defer f.Close()
	fd, err := unix.FcntlInt(f.Fd(), unix.F_DUPFD_CLOEXEC, 0)
	if err != nil {
		return nil, os.NewSyscallError("fcntl", err)
	}
	if err := unix.SetNonblock(fd, true); err != nil {
		_ = unix.Close(fd)
		return nil, os.NewSyscallError("setnonblock", err)
	}
	return os.NewFile(uintptr(fd), f.Name()), nil
}

// SessionName is the name of this tab's throwaway tmux session.
func (s *Session) SessionName() string { return s.name }

// Output yields PTY reads until the session ends, then closes. A closed channel
// is the only end-of-session signal: readers must handle it rather than block.
func (s *Session) Output() <-chan []byte { return s.out }

// pump reads the PTY into the output channel. It is the only writer to out and
// closes it on the way out, so a reader always observes the end of the session.
//
// If the channel is full it waits, and that is the backpressure: tmux sees a
// client that is not draining, discards what has gone stale and redraws. It
// does not hold up any other client -- one that read nothing at all left the
// one beside it at full speed.
//
// A reader that takes nothing for stallTimeout ends the session. Dropping bytes
// here instead is not an option: a truncated escape sequence corrupts the
// terminal permanently, and unlike a dropped frame it never heals. Closing is
// safe because tmux redraws the whole screen on reattach, so the tab reconnects
// and loses nothing.
func (s *Session) pump() {
	defer close(s.out)
	buf := make([]byte, 32*1024)
	for {
		n, err := s.pty.Read(buf)
		if n > 0 {
			b := make([]byte, n)
			copy(b, buf[:n])
			if !s.deliver(b) {
				return
			}
		}
		if err != nil {
			// Includes the expected ending: Close closes the PTY, which
			// unblocks this read with EIO or "file already closed".
			return
		}
	}
}

// deliver queues one read, waiting for room, and reports whether the pump should
// carry on.
func (s *Session) deliver(b []byte) bool {
	select {
	case s.out <- b:
		return true
	default:
	}
	stalled := time.NewTimer(s.stall)
	defer stalled.Stop()
	select {
	case s.out <- b:
		return true
	case <-s.closing:
		return false
	case <-stalled.C:
		s.overflow.Store(true)
		s.Close()
		return false
	}
}

// Overflowed reports why the output stream ended: true when the pump closed
// the session because the reader fell behind, false for every other ending --
// the PTY reaching EOF because the user typed `exit`, the base session being
// killed, a caller's own Close.
//
// Read it after Output() has closed; before that it is only ever false, and the
// answer it would give is "not yet". The distinction exists because the two
// endings want opposite things from the browser: a session that ended is done
// and must not be retried, while a tab that fell behind is one reconnect and a
// repaint away from being fine. The write loop in internal/front/ws.go is the
// one caller, and the daemon's own log is where the difference gets counted.
func (s *Session) Overflowed() bool { return s.overflow.Load() }

// Write sends keystrokes to the tmux client.
func (s *Session) Write(b []byte) (int, error) { return s.pty.Write(b) }

// Resize tells the tmux client the browser terminal changed size.
//
// Not pty.Setsize, which calls File.Fd and would undo nonblocking.
func (s *Session) Resize(cols, rows uint16) error {
	conn, err := s.pty.SyscallConn()
	if err != nil {
		return err
	}
	var ioctlErr error
	if err := conn.Control(func(fd uintptr) {
		ioctlErr = unix.IoctlSetWinsize(int(fd), unix.TIOCSWINSZ, &unix.Winsize{Col: cols, Row: rows})
	}); err != nil {
		return err
	}
	return os.NewSyscallError("ioctl", ioctlErr)
}

// SelectPane navigates this tab's own session only.
//
// windowID is the hint tmux.Client.SelectPane documents: the window the caller's
// last snapshot saw the pane in, which turns the click into a single tmux
// invocation. "" is always allowed and costs one extra fork.
//
// Through awaitSession, because the browser sends this the instant a socket
// opens -- before the attach has created the session to address. See there.
func (s *Session) SelectPane(ctx context.Context, paneID, windowID string) error {
	return s.awaitSession(ctx, func(ctx context.Context) error {
		return s.tm.SelectPane(ctx, s.name, paneID, windowID)
	})
}

// CurrentPane is the pane this tab is looking at right now: the active pane of
// its own session's current window.
func (s *Session) CurrentPane(ctx context.Context) (string, error) {
	var pane string
	err := s.awaitSession(ctx, func(ctx context.Context) error {
		var err error
		pane, err = s.tm.CurrentPane(ctx, s.name)
		return err
	})
	if err != nil {
		return "", err
	}
	return pane, nil
}

// awaitSession runs one tmux call addressed to this tab's session, waiting out
// the window in which that session does not exist yet.
//
// That window is not an edge case, it is the normal state of a socket that has
// only just opened. Open returns as soon as pty.StartWithSize has forked -- the
// tmux client has not connected to the server or created the session yet -- and
// the WebSocket handshake was answered *before* Open was even called. Both
// messages the browser sends the instant a socket opens arrive in that gap: the
// pane it remembered, and the "where am I?" right behind it. Measured on this
// machine the gap is a few milliseconds, and under any load at all the browser
// wins the race more often than not.
//
// Losing it is silent and permanent for that socket, because nothing asks
// twice. A select that fails leaves the tab on the window its group attached
// to, and the "where" behind it then reports that window as the answer -- so a
// reconnect or a cross-session click lands on window 0, with the only trace a
// WARN in the daemon log. Both failures the end-to-end suite kept reporting as
// order-dependent were this.
//
// Only "can't find session" is waited out, which is why it is a tmux predicate
// and not a string here. A pane or a window that has died fails with its own
// message and is returned at once -- tmux.Client.SelectPane reads the pane
// first precisely so that stays true -- and so is a wedged server or an
// unreadable socket, which does not get better by being asked again. This runs
// on the read goroutine, where waiting costs the user's keystrokes.
func (s *Session) awaitSession(ctx context.Context, call func(context.Context) error) error {
	deadline := time.Now().Add(attachWait)
	for {
		err := call(ctx)
		if err == nil {
			return nil
		}
		if !tmux.IsMissingSession(err) || !time.Now().Before(deadline) {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(attachRetry):
		}
	}
}

// Close ends the session. It is safe to call more than once and from several
// goroutines: the websocket handler calls it when the socket goes away, and the
// pump calls it on overflow.
//
// The order is local-then-remote. Closing the PTY cannot fail or block, and it
// is what unblocks a pump parked in Read (closing frees one waiting for its
// reader), so the reader learns the session
// ended without waiting on tmux. Reaping the client keeps a long-lived daemon
// from collecting one zombie and one open PTY per closed tab.
//
// No test pins the kill between them, and none can: closing the master hangs
// the client up, and the kernel delivers that even to a process stopped by a
// signal, so tmux exits on its own in every state reachable from here. It stays
// because Wait has no other guarantee of returning -- teardown runs on the pump
// goroutine, and a client that somehow outlived the hangup would park it there
// with a reader still waiting on Output().
//
// kill-session then usually loses a race it is not meant to win: the client is
// already gone, so destroy-unattached has collected the session and tmux
// answers "can't find session". The error is discarded for exactly that reason.
// It still has to be sent, because destroy-unattached is the crash net and may
// not be in force -- the session was created and configured in one command, and
// a `set` that failed would leave a session nothing else ever reaps.
func (s *Session) Close() {
	s.closeOnce.Do(func() {
		close(s.closing)
		_ = s.pty.Close()
		if s.cmd.Process != nil {
			_ = s.cmd.Process.Kill()
			// Wait after the PTY is closed and the client killed, never
			// before: waiting first parks teardown until the client exits by
			// itself, and at that point nothing has told it to.
			_ = s.cmd.Wait()
		}
		ctx, cancel := context.WithTimeout(context.Background(), killTimeout)
		defer cancel()
		_ = s.tm.KillSession(ctx, s.name)
	})
}
