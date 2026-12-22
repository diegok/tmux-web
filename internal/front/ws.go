package front

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/diegok/tmux-web/internal/ptybridge"
	"github.com/diegok/tmux-web/internal/tmux"
)

// Keepalive defaults. Pinging is not a nicety here: on a half-open connection
// -- a closed laptop lid, a NAT that dropped the mapping -- the `tmux attach`
// process stays alive and attached, so destroy-unattached never fires, the
// session is never collected, and the user's next reconnect adds a second
// throwaway session beside the leaked one. On a flaky link those accumulate.
// A ping is the only thing that distinguishes a quiet terminal from a dead peer.
const (
	wsPingInterval = 20 * time.Second
	wsPingTimeout  = 10 * time.Second

	// How many keepalives in a row must fail before the connection is
	// collected.
	//
	// One used to be enough, and one is wrong. A ping fails for two reasons
	// that look identical from here: the peer is gone, or the peer is simply
	// slow -- a 113ms-RTT WireGuard link with a redraw burst queued ahead of
	// the ping, which cannot even take the write lock while a data frame is
	// parked on it. The owner's log for one week: 153 of 193 disconnects were
	// this check firing, 141 on a missing pong and 12 on that lock. Every one
	// of them cost a reattach and a full repaint, which is what a person feels
	// as a freeze.
	//
	// Three, so a stall has to last past three whole cycles -- about a minute
	// at the production timings -- before it is read as death. What that costs
	// when the peer really is gone is a leaked `tmux attach` for up to a
	// minute instead of up to thirty seconds, which nothing but
	// destroy-unattached is waiting on. Worth it: the common case is a live
	// person on a slow link, not a dead peer.
	wsPingStrikes = 3
)

// wsReadLimit bounds one inbound message. Keystrokes are a few bytes, but a
// paste arrives as a single message, and coder/websocket's 32KB default would
// tear down a terminal for pasting a moderately large blob of text. A megabyte
// is far past anything a person pastes and still nothing next to the PTY buffer
// it feeds.
const wsReadLimit = 1 << 20

// wsControlBuffer bounds the queue of control messages waiting to go out to the
// browser. A tab asks "where" once on open and again on any wake that finds
// this socket claiming OPEN while quiet, and each answer is one small frame, so
// this is slack rather than capacity; the send is non-blocking so that a
// browser which has stopped reading cannot park the read goroutine, and the
// ping loop is what eventually collects such a peer.
// Raised from 4 when input acks joined it: a "where" is asked once or twice a
// connection, but an ack goes out for every frame of input, so this queue went
// from slack to a path the fastest typist shares with the write loop. Still
// slack, just enough of it -- and an ack that does not fit is dropped for free.
const wsControlBuffer = 32

// The size the attach starts at. A browser terminal has no dimensions until it
// has laid out, so the first thing the frontend sends is a resize; this is only
// what tmux draws in the meantime, and 80x24 is the conventional answer.
const (
	wsInitialCols = 80
	wsInitialRows = 24
)

// wsTmuxTimeout bounds each tmux command run on behalf of a socket. These run
// on the read goroutine, so a wedged tmux server would otherwise stall the
// tab's keystrokes indefinitely rather than for a few seconds.
const wsTmuxTimeout = 5 * time.Second

// TerminalConfig configures the WebSocket terminal endpoint.
type TerminalConfig struct {
	// TmuxArgs selects the tmux server, e.g. {"-L", "sock"}; nil is the
	// user's default server.
	TmuxArgs []string

	// AllowedOrigin is the one origin permitted to open a terminal, as
	// scheme://host[:port]. Anything else -- including a request with no
	// Origin at all -- is refused. Empty refuses everything.
	AllowedOrigin string

	// AllowedOrigins is the same thing for a deployment that has more than one
	// origin, and is the field the server wires up: it is fed from
	// Auth.Origins() so the handshake asks the same question of the same
	// allowlist the cookie middleware uses, instead of keeping a second copy of
	// the rule that could drift from it.
	//
	// Production has exactly one entry, https://<host>. Dev mode has three --
	// http://localhost:port, http://127.0.0.1:port and http://[::1]:port --
	// because those are three distinct origins to a browser and which one
	// appears depends on what the developer typed. A single-valued field would
	// have made --dev work or not depending on that, which is the kind of
	// difference between dev and production that hides a real bug.
	//
	// The effective allowlist is this field plus AllowedOrigin; each entry is
	// matched exactly.
	AllowedOrigins []string

	// WindowFor answers "which window is this pane in" from a snapshot the
	// daemon has already taken -- Poller.WindowFor is what the server passes.
	// It is what makes a sidebar click one tmux invocation instead of three;
	// see tmux.Client.SelectPane, which treats the answer as a hint and
	// verifies it in the same invocation.
	//
	// nil is allowed and means every click re-reads the id, which is what a
	// handler built without a poller behind it has to do.
	WindowFor func(paneID string) (string, bool)

	// PollNow forces a snapshot poll and returns once its result has been
	// published -- Poller.PollNow is what the server passes, the same method the
	// management verbs settle on (see `settle` in manage.go).
	//
	// It is here for exactly one reason: the header's copy-mode button reads its
	// label off #{pane_mode}, which reaches the browser on a poll. Without this
	// the tab that just pressed the button waits out the poll interval before
	// the snapshot agrees with what it did, so the browser has to hold an
	// optimistic label for that whole time -- and an optimism held long enough
	// is indistinguishable from a control that did nothing.
	//
	// nil is allowed and means the tab waits out the interval, which is what a
	// handler built without a poller behind it has to do.
	PollNow func(ctx context.Context) error

	// PingInterval and PingTimeout override the keepalive timings. Zero means
	// the defaults above; they exist so tests can observe a keepalive without
	// waiting twenty seconds for one.
	PingInterval time.Duration
	PingTimeout  time.Duration
}

// TerminalHandler serves one browser tab's terminal over a WebSocket: a
// throwaway tmux session grouped onto a real one, attached under a PTY, with
// the PTY's bytes framed onto the socket in both directions.
type TerminalHandler struct {
	cfg TerminalConfig

	// origins is the configured allowlist reduced to scheme://host entries,
	// with anything unreadable as an origin dropped. Compared by equality,
	// never by suffix.
	origins []string

	// tm is this handler's own client, and it is deliberately not the daemon's.
	// It runs exactly two commands -- the has-session check below and copy-mode
	// -- neither of which reads a cache, so sharing the daemon's would buy
	// nothing; what the handler does need from the daemon's snapshot arrives as
	// WindowFor, explicitly, rather than riding invisibly on a shared client.
	// Same socket (cfg.TmuxArgs is the daemon's) and same lifetime.
	tm *tmux.Client
}

// NewTerminalHandler builds the handler. It cannot fail: an AllowedOrigin that
// is unset or unreadable leaves the handler refusing every connection, which is
// the safe direction and is logged. Returning an error instead would push a
// decision onto every caller for a case that is already fail-closed.
func NewTerminalHandler(cfg TerminalConfig) *TerminalHandler {
	var origins []string
	for _, o := range append([]string{cfg.AllowedOrigin}, cfg.AllowedOrigins...) {
		if n := wsNormalizeOrigin(o); n != "" && !slices.Contains(origins, n) {
			origins = append(origins, n)
		}
	}
	if len(origins) == 0 {
		slog.Warn("terminal handler has no usable allowed origin; it will refuse every connection",
			"allowed_origin", cfg.AllowedOrigin, "allowed_origins", cfg.AllowedOrigins)
	}
	return &TerminalHandler{cfg: cfg, origins: origins, tm: tmux.NewClient(cfg.TmuxArgs)}
}

func (h *TerminalHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// Origin is the CSRF boundary for this endpoint, and it is checked before
	// anything else happens. Browsers attach cookies to cross-origin WebSocket
	// handshakes, so without this any page the user visits could open a socket
	// onto their shell. SameSite does not help: it is computed on the
	// registrable domain, so a service later published on test.example.com is
	// same-site with tmux.example.com and its cookies ride along.
	if !h.allowsOrigin(r) {
		http.Error(w, "forbidden origin", http.StatusForbidden)
		return
	}

	base := r.URL.Query().Get("session")
	if base == "" {
		// Not a default: tmux resolves an empty target to "whatever is
		// current" and exits 0, so an absent parameter would silently attach
		// the tab to an arbitrary session. There is no session the daemon
		// could pick that would be right, and the frontend always knows which
		// one it wants.
		http.Error(w, "missing session parameter", http.StatusBadRequest)
		return
	}

	// One value, resolved once, used for both the existence check and the
	// attach -- so the session this handler said yes to cannot be a different
	// session from the one it grouped the tab onto.
	target := wsSessionTarget(base)

	// Checked before the upgrade so that "there is no such session" arrives as
	// an HTTP status the browser can act on, rather than as a socket that opens
	// and dies a moment later with the reason painted into the terminal.
	ctx, cancel := context.WithTimeout(r.Context(), wsTmuxTimeout)
	_, err := h.tm.Run(ctx, "has-session", "-t", tmux.LiteralArg(target))
	cancel()
	if err != nil {
		slog.Info("terminal refused: no such tmux session", "session", base, "target", target, "err", err)
		http.Error(w, "no such session", http.StatusNotFound)
		return
	}

	conn, err := websocket.Accept(w, r, wsAcceptOptions())
	if err != nil {
		return // Accept has already written the response
	}
	h.serve(r.Context(), conn, target, r.RemoteAddr)
}

// wsAcceptOptions is how every terminal socket is upgraded.
func wsAcceptOptions() *websocket.AcceptOptions {
	return &websocket.AcceptOptions{
		// The library's own origin check is turned off because allowsOrigin has
		// already run and is strictly stricter. Layering the two would be worse
		// than it looks: coder/websocket authorizes any request whose Origin host
		// matches the Host header, and treats a request with no Origin at all as
		// authorized, so it is not the boundary this endpoint needs -- and
		// standing behind allowsOrigin it would mask a bug in it. With it off,
		// every origin rule this handler has is one its own tests can reach; a
		// suffix comparison slipped into allowsOrigin fails
		// TestWebSocketRejectsForeignOrigins instead of being quietly caught by
		// the library.
		InsecureSkipVerify: true,

		// A terminal repaint is mostly the previous repaint, so the window has to
		// carry over between messages. Measured on a simulated 40KB/s link with a
		// 113ms RTT, watching an agent-like pane: how stale the screen is, p50,
		// went from 673ms to 87ms. On a link with room to spare it changes nothing.
		// It costs about 1.2MB of memory per connection.
		CompressionMode: websocket.CompressionContextTakeover,
	}
}

// wsSessionTarget turns the ?session= value into a tmux target.
//
// The parameter carries two different things, and tmux has to be told which.
//
//   - A session id, "$4", which is what the app sends. It has to, because the
//     alternative it used to send was the session *group* key, and tmux freezes
//     `session_group` at the name the group was created under. This app creates
//     that group itself on the first attach, so from the first browser tab
//     onwards a rename leaves the key naming nothing: `has-session -t =work3`
//     answers "can't find session: work3" while the session is alive as `api`,
//     the handshake 404s, and the tab tells the user their session is gone
//     while its panes are listed in the sidebar beside the message. An id
//     answers for the session's whole life, whatever it is renamed to.
//   - A name, which is the only thing a person typing `?session=work` by hand
//     could write. That is a documented escape hatch -- a tab pinned this way
//     is never moved by the resolver -- so it stays supported.
//
// A name gets the "=" exact-match prefix and an id does not. The "=" is
// load-bearing for a name: tmux target matching otherwise falls back to a
// prefix, so ?session=wor would attach to "work". It is not merely unnecessary
// on an id but meaningless -- tmux resolves "$4" as an id before it considers
// names, with or without the prefix (probed on 3.7b: with a session actually
// named "$0" beside a session whose id is $0, both "$0" and "=$0" resolved to
// the id). Leaving it on would have worked by that accident; saying which kind
// of thing arrived is what makes the two cases visible and testable.
//
// tmux.ValidateSessionID is the discriminator rather than a local "$" test:
// that rule already exists once in internal/tmux, and it is strict about what
// follows the sigil, so a session someone named "$x" is still addressed as the
// name it is.
func wsSessionTarget(s string) string {
	if tmux.ValidateSessionID(s) == nil {
		return s
	}
	return "=" + s
}

// allowsOrigin reports whether the request came from the one configured origin.
//
// Exact match on scheme, host and port. Never a suffix match: comparing
// suffixes is what lets test.example.com pass as tmux.example.com, which is the
// precise attack this endpoint has to survive. Never a host-only match either:
// a downgraded scheme is a different origin and is the one an attacker on the
// network can serve.
//
// A request with no Origin header is refused. Browsers always send one on a
// WebSocket handshake, so the only clients this turns away are non-browser ones
// -- which have no business here, and for which coder/websocket's own check
// returns "authorized".
func (h *TerminalHandler) allowsOrigin(r *http.Request) bool {
	if len(h.origins) == 0 {
		return false // unconfigured means closed, not open
	}
	// Exactly one header. Two Origin headers is not something a browser
	// produces; it is a sign of a proxy or a smuggling attempt, and picking one
	// of them is a guess.
	got := r.Header.Values("Origin")
	if len(got) != 1 {
		return false
	}
	return slices.Contains(h.origins, wsNormalizeOrigin(got[0]))
}

// wsNormalizeOrigin reduces an origin to lowercase scheme://host, or "" if the
// string is not one. Both sides of the comparison go through it so that a
// configured "https://Tmux.Example.com" matches a browser's lowercase header.
//
// Anything carrying more than an origin -- userinfo, a query, a fragment, a
// path beyond "/" -- yields "". A header like https://tmux.example.com@evil.com
// is safe either way, since url.Parse reads the host as evil.com, but refusing
// to interpret a malformed origin at all is one less thing to reason about.
func wsNormalizeOrigin(s string) string {
	u, err := url.Parse(s)
	if err != nil || u.Scheme == "" || u.Host == "" || u.User != nil ||
		u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return ""
	}
	return strings.ToLower(u.Scheme) + "://" + strings.ToLower(u.Host)
}

// wsExit is how one loop tells the handler why the connection is over, and
// whether the peer is still there to be told about it.
//
// cause is for the log and nothing else: it never reaches the peer, because the
// paths that have one are exactly the paths where there is no peer left to tell.
// It exists because a connection that ends by vanishing used to end by
// discarding the only evidence of how -- see the note over wsStats.
type wsExit struct {
	status   websocket.StatusCode
	reason   string
	graceful bool
	cause    error
}

// wsConnSeq numbers connections, for the log alone. "A terminal connected" and
// "a terminal disconnected" are not a pair when two tabs are open; the id is
// the only thing that says which line goes with which.
var wsConnSeq atomic.Int64

// wsStats is what a connection can say about itself once it is over.
//
// WHY THIS IS HERE. The owner reported keystrokes that stop arriving and are
// then either flushed all at once or lost. The daemon had been up for two and a
// half weeks and its whole log for that period held not one line about a
// WebSocket -- only net/http's own GOAWAY and TLS noise. The one bug that costs
// the user work was the one bug this process could not see.
//
// WHAT EACH NUMBER IS FOR, because a counter nobody can reason from is
// decoration. A keystroke that never reached tmux is either a frame this server
// never received or a frame it received and dropped, and those are opposite
// bugs. `frames_in` flat and `since_last_read` long says it was not being fed,
// which puts the loss in the browser's own socket buffer -- the browser hands
// `send()` to a socket that is still OPEN on a stalled link, and those bytes
// live nowhere else. `slowest_write` is the mirror image and the only view this
// side has of a stalled link while it is still up: a peer that has stopped
// draining shows up as seconds here long before the connection dies.
//
// The byte counts are message sizes before compression, not traffic on the wire:
// the library deflates below this and does not say what a frame came to. They
// say how much tmux painted, not how much of the link it used. slowest_write
// does cover the wire, plus the deflating.
//
// Atomics rather than a mutex: these are written on the per-frame path, which
// already does a syscall, and read once from a defer that races nothing.
type wsStats struct {
	framesIn  atomic.Int64
	bytesIn   atomic.Int64
	framesOut atomic.Int64
	bytesOut  atomic.Int64

	// When the last inbound frame arrived, in unix nanoseconds. Seeded with the
	// connection's start, so "nothing ever arrived" reads as the whole age
	// rather than as 1970.
	lastReadAt atomic.Int64

	// The longest single conn.Write, in nanoseconds.
	slowestWrite atomic.Int64

	// Keepalives that failed and were tolerated rather than collected. The
	// count a connection ends with is how close this link came to being torn
	// down for being slow; see wsPingStrikes.
	pingsMissed atomic.Int64

	// The slowest answered keepalive, in nanoseconds. See notePing.
	slowestPing atomic.Int64
}

// noteRead counts one inbound frame. n is the whole message, prefix byte
// included, after inflating: not payload delivered to the PTY.
func (s *wsStats) noteRead(n int, now time.Time) {
	s.framesIn.Add(1)
	s.bytesIn.Add(int64(n))
	s.lastReadAt.Store(now.UnixNano())
}

// noteWrite counts one outbound frame and keeps the slowest write seen.
func (s *wsStats) noteWrite(n int, took time.Duration) {
	s.framesOut.Add(1)
	s.bytesOut.Add(int64(n))
	for {
		prev := s.slowestWrite.Load()
		if int64(took) <= prev || s.slowestWrite.CompareAndSwap(prev, int64(took)) {
			return
		}
	}
}

// notePingMiss counts one tolerated keepalive failure.
func (s *wsStats) notePingMiss() { s.pingsMissed.Add(1) }

// notePing keeps the slowest answered keepalive seen. This is the one
// round-trip measurement this side can make that includes everything the link
// and the browser are doing: a pong queues behind whatever is already on the
// socket, so a redraw burst shows up here as seconds. It is the number to read
// when asking how far from fluid a connection was while it was still working.
func (s *wsStats) notePing(took time.Duration) {
	for {
		prev := s.slowestPing.Load()
		if int64(took) <= prev || s.slowestPing.CompareAndSwap(prev, int64(took)) {
			return
		}
	}
}

// serve runs the connection until one of its three loops ends, then tears the
// other two, the tmux client and the socket down together.
//
// target is a tmux target -- wsSessionTarget's output, an id or an exactly
// matched name -- and not the raw query parameter. The attach is addressed with
// the same string the existence check passed, so `new-session -t` cannot
// prefix-match its way onto a different session than the one this handler
// approved.
func (h *TerminalHandler) serve(ctx context.Context, conn *websocket.Conn, target, peer string) {
	conn.SetReadLimit(wsReadLimit)

	// context.Background, not the request context, and deliberately so. The
	// session's lifetime is owned by Close; ptybridge.Open documents that it
	// does not wire its context to the process, and handing it one that is
	// cancelled when this handler returns would invite exactly that bug back.
	sess, err := ptybridge.Open(context.Background(), ptybridge.Config{
		TmuxArgs: h.cfg.TmuxArgs,
		Base:     target,
		Cols:     wsInitialCols,
		Rows:     wsInitialRows,
	})
	if err != nil {
		slog.Error("terminal: cannot start tmux client", "session", target, "err", err)
		_ = conn.Close(websocket.StatusInternalError, "cannot start tmux client")
		return
	}

	// Everything below this point is accounted for in the log. The connected
	// line is written after the attach succeeded, so that every connected line
	// has a disconnected line: the failure above has a message of its own.
	id := wsConnSeq.Add(1)
	stats := &wsStats{}
	start := time.Now()
	stats.lastReadAt.Store(start.UnixNano())
	slog.Info("terminal: connected", "conn", id, "session", target, "peer", peer)

	var exit wsExit
	defer func() {
		now := time.Now()
		attrs := []any{
			"conn", id,
			"session", target,
			"peer", peer,
			// The number, not the library's String(): an undefined code prints as
			// `StatusCode(0)`, and this field is read by grep more than by eye.
			"status", int(exit.status),
			"reason", exit.reason,
			"graceful", exit.graceful,
			"age", now.Sub(start).Round(time.Millisecond),
			"frames_in", stats.framesIn.Load(),
			"bytes_in", stats.bytesIn.Load(),
			"frames_out", stats.framesOut.Load(),
			"bytes_out", stats.bytesOut.Load(),
			"since_last_read", now.Sub(time.Unix(0, stats.lastReadAt.Load())).Round(time.Millisecond),
			"slowest_write", time.Duration(stats.slowestWrite.Load()).Round(time.Millisecond),
			"pings_missed", stats.pingsMissed.Load(),
			"slowest_ping", time.Duration(stats.slowestPing.Load()).Round(time.Millisecond),
		}
		// Only when there is one, so that its presence is itself information:
		// a cause means the connection ended by failing rather than by asking.
		if exit.cause != nil {
			attrs = append(attrs, "cause", exit.cause)
		}
		slog.Info("terminal: disconnected", attrs...)
	}()

	// One cancellation ends all three loops: it aborts a parked Read, Write or
	// Ping -- coder/websocket closes the connection on a context expiry -- and
	// it is the other arm of the write loop's select.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	// Where a control message bound for the browser is handed to the one
	// goroutine allowed to write. The read loop must not write to the socket
	// itself: coder/websocket supports one concurrent writer, and the write
	// loop below is it.
	ctrl := make(chan []byte, wsControlBuffer)

	// Buffered for all three, so a loop that loses the race to report still
	// returns instead of parking on the send forever.
	done := make(chan wsExit, 3)
	var wg sync.WaitGroup
	wg.Add(3)
	go func() { defer wg.Done(); done <- h.readLoop(ctx, conn, sess, ctrl, stats) }()
	go func() {
		defer wg.Done()
		done <- wsWriteLoop(ctx, conn, sess.Output(), ctrl, stats, sess.Overflowed)
	}()
	go func() { defer wg.Done(); done <- h.pingLoop(ctx, conn, stats) }()

	exit = <-done

	// The close frame goes out before the cancellation, and it has to: cancel
	// aborts the parked Read, and aborting a read closes the connection, so a
	// frame written afterwards would never leave. Writing it first also means
	// the still-parked reader is what consumes the peer's reply, which is what
	// keeps this from waiting out the library's five-second handshake timeout.
	if exit.graceful {
		_ = conn.Close(exit.status, exit.reason)
	}

	cancel()
	// Before the wait: the read loop may be parked writing a paste into a pty
	// nobody drains any more, which cancel does not reach and Close does.
	sess.Close()
	// Nothing this handler started outlives it. Without the wait, a client that
	// vanished would leave three parked goroutines and, through the session
	// they hold, a tmux client per abandoned tab.
	wg.Wait()
	_ = conn.CloseNow()
}

// readLoop carries the browser's keystrokes and control messages. It is the
// only caller of conn.Read, which is the one method on a Conn that is not safe
// to call concurrently.
func (h *TerminalHandler) readLoop(ctx context.Context, conn *websocket.Conn, sess *ptybridge.Session, ctrl chan<- []byte, stats *wsStats) wsExit {
	// Input bytes this connection has handed to the pty, which is what its acks
	// report. Per connection on purpose: the browser's journal of unacked bytes
	// is per Transport, and a Transport owns exactly one socket for its life.
	var written int64

	for {
		typ, msg, err := conn.Read(ctx)
		if err != nil {
			// The peer closed, vanished, or we are shutting down. There is
			// nobody left to send a status to -- but the error is the only
			// account of HOW, so it goes in the log rather than nowhere.
			return wsExit{cause: err}
		}
		stats.noteRead(len(msg), time.Now())
		// Binary only. Text frames would force UTF-8 validation on a stream
		// that is not text -- a browser hands them over as strings that have
		// already had invalid bytes replaced, which corrupts escape sequences
		// irrecoverably.
		if typ != websocket.MessageBinary {
			return wsExit{status: websocket.StatusUnsupportedData, reason: "binary frames only", graceful: true}
		}
		kind, payload, err := ptybridge.Decode(msg)
		if err != nil {
			return wsExit{status: websocket.StatusUnsupportedData, reason: "malformed frame", graceful: true}
		}
		switch kind {
		case ptybridge.FrameData:
			// An empty data frame is legal and carries no input. Acking it
			// would tell the browser something landed when nothing did.
			if len(payload) == 0 {
				break
			}
			n, err := sess.Write(payload)
			if err != nil {
				return wsExit{} // the PTY is gone; the write loop is ending too
			}
			// n, not len(payload): a short write must not be acknowledged as a
			// whole one, or the browser frees bytes the pty never saw.
			written += int64(n)
			wsAck(written, ctrl)
		case ptybridge.FrameControl:
			if exit, fatal := h.control(ctx, sess, payload, ctrl); fatal {
				return exit
			}
		}
	}
}

// wsControlMessage is the JSON inside a control frame. The field names are a
// cross-language contract: the browser transport encodes this independently, so
// renaming one silently breaks the frontend.
//
// Cols and Rows are int rather than uint16 so that an absurd value is a
// semantic problem this handler can ignore, not a decoding error that would
// tear the socket down. A ResizeObserver firing before layout is a plausible
// source of nonsense dimensions, and losing a terminal over one would be
// absurd.
type wsControlMessage struct {
	Type string `json:"type"`
	Cols int    `json:"cols"`
	Rows int    `json:"rows"`
	Pane string `json:"pane"`
}

// wsPaneMessage is the one message this daemon sends to the browser, in answer
// to a "where": the pane the tab is looking at, as a tmux pane id.
//
// It is the only way a tab can know that. Its own throwaway session has a
// current window of its own -- that is what a grouped session is for -- and
// nothing in the snapshot names it: the rows are deduplicated to one per pane
// with the user's own session preferred, so a tab reading `window_active` from
// there would be reading the *local terminal's* current window. See
// tmux.Client.CurrentPane.
//
// The field names are the same cross-language contract as wsControlMessage's;
// `parsePaneMessage` in web/src/components/Terminal.tsx is the other half.
type wsPaneMessage struct {
	Type string `json:"type"`
	Pane string `json:"pane"`
}

// wsPaneType is the "type" of that message. Named because the Go test and the
// TypeScript one both pin the literal, and a rename that changed only one of
// them would leave a tab that never learns where it is.
const wsPaneType = "pane"

// wsAckMessage tells the browser how much of its input has actually reached the
// pty, counted in bytes and cumulative over the connection.
//
// WHY IT EXISTS. Keystrokes used to leave the browser and never be mentioned
// again, so a tab had no way to tell a frame that arrived from a frame sitting
// in its own socket buffer on a stalled link. Measured from this daemon's log,
// on a connection that died while the owner was typing into an agent's prompt:
// frames_in=289 bytes_in=2219 (7.7 bytes a frame -- keystrokes),
// slowest_write=0s (this side never blocked), killed by a pong that never came
// back. Those bytes lived nowhere but the browser's socket buffer, and they
// died with it. With an ack the browser knows exactly which of its bytes are
// still only its own, and can hand them back to the user instead of losing
// them.
//
// WHY CUMULATIVE. Because it makes an ack free to drop. A total supersedes
// every total before it, so a full control queue costs nothing but a later
// free; a per-frame delta would make every drop a permanent hole.
type wsAckMessage struct {
	Type  string `json:"type"`
	Bytes int64  `json:"bytes"`
}

// wsAckType is the "type" of that message, pinned literally on both sides of
// the wire like wsPaneType.
const wsAckType = "ack"

// wsAck offers the browser a new total. Dropped without a word when the
// control queue is full: unlike the pane message there is nothing to warn
// about, because the next ack carries everything this one would have.
func wsAck(bytes int64, ctrl chan<- []byte) {
	msg, err := json.Marshal(wsAckMessage{Type: wsAckType, Bytes: bytes})
	if err != nil {
		slog.Warn("terminal: cannot encode the ack", "bytes", bytes, "err", err)
		return
	}
	select {
	case ctrl <- msg:
	default:
	}
}

// control applies one control message.
//
// The split between fatal and not is deliberate. A payload that is not this
// protocol at all -- unparseable JSON -- means the two ends disagree about the
// wire format, there is nothing to recover to, and ignoring it would leave a
// tab whose resizes quietly stop working with nothing in the log. That closes
// the socket, loudly, and reconnecting costs the user nothing because tmux
// redraws on attach.
//
// A well-formed message this daemon cannot carry out is the opposite case. The
// sidebar is up to 1.5s stale, so selecting a pane that has just died is an
// ordinary race rather than a broken client, and destroying a working terminal
// over it would be hostile. Those are logged and the socket carries on.
func (h *TerminalHandler) control(ctx context.Context, sess *ptybridge.Session, payload []byte, ctrl chan<- []byte) (wsExit, bool) {
	var m wsControlMessage
	if err := json.Unmarshal(payload, &m); err != nil {
		return wsExit{status: websocket.StatusUnsupportedData, reason: "malformed control message", graceful: true}, true
	}

	ctx, cancel := context.WithTimeout(ctx, wsTmuxTimeout)
	defer cancel()

	switch m.Type {
	case "resize":
		// A pty winsize is two uint16s, and a zero one is not a terminal.
		//
		// Both bounds and both axes have to be checked. An earlier version read
		// `m.Cols < 0 && m.Cols > math.MaxUint16`, which no value satisfies, so
		// the guard never fired: cols:-1 reached uint16(-1) == 65535 and
		// resized the pty to 65535x65535, which wedges the client.
		if m.Cols <= 0 || m.Rows <= 0 || m.Cols > math.MaxUint16 || m.Rows > math.MaxUint16 {
			slog.Warn("terminal: ignoring out-of-range resize", "cols", m.Cols, "rows", m.Rows)
			break
		}
		if err := sess.Resize(uint16(m.Cols), uint16(m.Rows)); err != nil {
			slog.Warn("terminal: resize failed", "err", err)
		}
	case "select":
		// Navigates this tab's own session only, so clicking a pane here moves
		// neither the other tabs nor the terminal the user is sitting at.
		if err := sess.SelectPane(ctx, m.Pane, h.windowFor(m.Pane)); err != nil {
			slog.Warn("terminal: select pane failed", "pane", m.Pane, "err", err)
		}
	case "copy-mode":
		if err := h.copyMode(ctx, sess, m.Pane); err != nil {
			slog.Warn("terminal: copy-mode failed", "pane", m.Pane, "err", err)
			break
		}
		// The pane's mode has changed, so the cached snapshot is wrong about the
		// one field the header's button renders. See settle.
		h.settle(ctx)
	case "end-mode":
		// Pop the copy-mode layer of a pane before writing a reply into it.
		//
		// Not `copy-mode -q`: that cancels clock-mode and choose-tree too, and
		// a pane's mode is shared with the owner's local client, so a phone
		// typing into a text box would close the owner's session tree. And not
		// a `#{pane_mode}` guard around it: if-shell takes its own -t, modes
		// STACK, and pane_in_mode is a count, so the guard reads the wrong
		// pane and then pops the wrong number of layers.
		//
		// `-X` dispatches into the copy-mode command table, so a pane in any
		// other mode has nowhere to deliver it and refuses with "not in a
		// mode", exit 1, unchanged. That non-zero exit is the COMMON CASE --
		// most replies go to a pane in no mode -- so it is logged at debug and
		// never surfaced, and the caller writes its bytes regardless. A version
		// that treated it as an error would fail every ordinary reply.
		if err := h.endMode(ctx, m.Pane); err != nil {
			slog.Debug("terminal: end-mode did not apply", "pane", m.Pane, "err", err)
			break
		}
		// Only when it applied. This message goes out before every non-empty
		// reply and refuses on the pane most replies go to, so settling
		// unconditionally would buy a tmux fork per reply to re-read a mode
		// stack nothing touched. See settle.
		h.settle(ctx)
	case "where":
		// "Which pane did I land on?", asked once per outstanding question
		// rather than once per socket: on open, immediately after the tab has
		// replayed the pane it remembered, and again on a wake that found this
		// socket claiming OPEN while quiet. Both ask it the same way -- select
		// first, then where -- which is what makes one answer cover both cases:
		// the remembered pane when it is still alive, and the pane tmux
		// actually left the tab on when the select failed because that pane had
		// died. The browser drops an answer to a question it did not ask.
		//
		// A failure is logged and dropped, like every other message this daemon
		// cannot carry out. The tab is then no worse off than it was before
		// this message existed.
		pane, err := sess.CurrentPane(ctx)
		if err != nil {
			slog.Warn("terminal: cannot say which pane this tab is on", "err", err)
			break
		}
		msg, err := json.Marshal(wsPaneMessage{Type: wsPaneType, Pane: pane})
		if err != nil {
			slog.Warn("terminal: cannot encode the pane message", "pane", pane, "err", err)
			break
		}
		select {
		case ctrl <- msg:
		default:
			// A peer that is not draining. Dropping is right: the write loop
			// is already behind, and the ping loop collects a peer that has
			// stopped reading altogether.
			slog.Warn("terminal: dropping the pane message, the browser is not reading", "pane", pane)
		}
	default:
		slog.Warn("terminal: ignoring unknown control message", "type", m.Type)
	}
	return wsExit{}, false
}

// settle forces a snapshot poll after a control message has changed something
// the snapshot reports, so the tab's next read of /api/snapshot already agrees
// with what it just did.
//
// The same thing `settle` in manage.go does after a management verb, for the
// same reason and with the same two rules: AFTER the command, never before --
// a poll taken first caches the state the browser is trying to get ahead of --
// and the error is dropped, because a poll that could not be forced leaves the
// tab exactly as stale as it was before any of this existed. What a failure
// costs here is one interval of a button labelled optimistically.
//
// It runs on the read goroutine, like every other tmux call this handler makes,
// so the keystrokes behind it wait for the poll. ctx is the control message's
// own wsTmuxTimeout, which is what bounds that -- and a mode change is a thing
// the user just asked for by hand, not something the reply path does in a loop.
//
// nil is a no-op: a handler with no poller behind it has nothing to force.
func (h *TerminalHandler) settle(ctx context.Context) {
	if h.cfg.PollNow == nil {
		return
	}
	_ = h.cfg.PollNow(ctx)
}

// windowFor is the configured cache read, or "no answer" when there is no cache.
// A miss is not a failure: tmux.Client.SelectPane reads the id itself when the
// hint is empty, at the cost of the fork the hint exists to remove.
func (h *TerminalHandler) windowFor(paneID string) string {
	if h.cfg.WindowFor == nil {
		return ""
	}
	window, ok := h.cfg.WindowFor(paneID)
	if !ok {
		return ""
	}
	return window
}

// copyMode puts a pane into tmux's copy-mode, which is where this app's
// scrollback lives.
//
// An empty pane means "the pane this tab is looking at": the palette offers
// "enter copy mode" before anything has been clicked, and the tab's own session
// is the one thing that always answers that question.
//
// A non-empty pane must actually be a pane id. `tmux copy-mode -t work` exits 0
// and puts the *user's* current pane into copy-mode, so a frontend that sent a
// session name where a pane id belongs would freeze the terminal they are
// sitting in front of, from a machine they are not. tmux.Client.SelectPane
// guards the same way for the same reason.
func (h *TerminalHandler) copyMode(ctx context.Context, sess *ptybridge.Session, pane string) error {
	// The trailing ":" is what makes this a session target; a bare -t is read
	// as a pane target, and "=name" is not a pane.
	target := "=" + sess.SessionName() + ":"
	if pane != "" {
		// tmux.ValidatePaneID, not a local copy: this rule already exists once
		// in internal/tmux and a second spelling of it here is the one that
		// eventually drifts.
		if err := tmux.ValidatePaneID(pane); err != nil {
			return err
		}
		target = pane
	}
	_, err := h.tm.Run(ctx, "copy-mode", "-t", target)
	return err
}

// endMode pops a pane's copy-mode layer, so that a reply typed into that pane
// arrives whole. See the "end-mode" case for why the instrument is send-keys -X
// and why its exit status is not an error signal.
//
// Unlike copyMode, there is no session default: an end-mode with no pane is
// refused rather than aimed at "whatever is current". Entering a mode on the
// tab's own pane is a thing the user asked for; leaving one on an unnamed pane
// is a thing the reply box would do by accident.
func (h *TerminalHandler) endMode(ctx context.Context, pane string) error {
	if err := tmux.ValidatePaneID(pane); err != nil {
		return err
	}
	_, err := h.tm.Run(ctx, "send-keys", "-X", "-t", pane, "cancel")
	return err
}

// wsWriteLoop carries PTY output to the browser, one message per PTY read.
//
// Nothing is buffered here on purpose. The bridge's output channel is already
// bounded and closes the session rather than blocking when it fills, which is
// what stops a wedged browser tab from stalling a tmux client that shares the
// server with the user's own local session. Adding a queue in front of this
// write would defeat that: the backpressure has to reach the bridge.
//
// There is no per-write deadline either. A write that cannot make progress is a
// peer that is not draining, and the ping loop is what notices that -- its own
// control frame queues behind this one and times out. Two overlapping timeouts
// would only make it harder to say which one collected a connection.
//
// ctrl carries control messages for the browser -- today only the answer to a
// "where". They go out through this loop rather than from the read goroutine
// that produced them because coder/websocket supports one writer at a time, and
// two goroutines writing frames onto the same socket is a corrupted stream
// rather than a race that shows up as a test failure.
func wsWriteLoop(
	ctx context.Context,
	conn *websocket.Conn,
	out <-chan []byte,
	ctrl <-chan []byte,
	stats *wsStats,
	overflowed func() bool,
) wsExit {
	for {
		select {
		case <-ctx.Done():
			return wsExit{}
		case m := <-ctrl:
			if err := wsSend(ctx, conn, ptybridge.EncodeControl(m), stats); err != nil {
				return wsExit{cause: err}
			}
		case b, ok := <-out:
			if !ok {
				// Two endings arrive through the same closed channel, and they
				// want opposite things from the browser.
				//
				// The bridge closes a session whose reader cannot keep up: a
				// tab that stopped draining for long enough to fill 8MB of
				// slack. Its tmux session is alive and the right answer is one
				// reconnect and a repaint, so it gets RFC 6455's "try again
				// later" -- anything but 1000, which is the one code the
				// browser treats as "do not retry" (`shouldReconnect` in
				// components/Terminal.tsx).
				if overflowed != nil && overflowed() {
					return wsExit{status: websocket.StatusTryAgainLater, reason: "tab fell behind", graceful: true}
				}
				// A session that really ended: the user typed exit, or the base
				// session was killed. Reconnecting to it is pointless, and 1000
				// is what says so.
				return wsExit{status: websocket.StatusNormalClosure, reason: "session ended", graceful: true}
			}
			if err := wsSend(ctx, conn, ptybridge.EncodeData(b), stats); err != nil {
				return wsExit{cause: err}
			}
		}
	}
}

// wsSend is conn.Write with the one measurement that only this side can make.
func wsSend(ctx context.Context, conn *websocket.Conn, frame []byte, stats *wsStats) error {
	started := time.Now()
	if err := conn.Write(ctx, websocket.MessageBinary, frame); err != nil {
		return err
	}
	stats.noteWrite(len(frame), time.Since(started))
	return nil
}

// pingLoop is the only thing that can tell a quiet terminal from a dead peer.
// See wsPingInterval for why that distinction is load-bearing rather than
// hygienic.
func (h *TerminalHandler) pingLoop(ctx context.Context, conn *websocket.Conn, stats *wsStats) wsExit {
	interval, timeout := h.cfg.PingInterval, h.cfg.PingTimeout
	if interval <= 0 {
		interval = wsPingInterval
	}
	if timeout <= 0 {
		timeout = wsPingTimeout
	}

	t := time.NewTicker(interval)
	defer t.Stop()
	strikes := 0
	for {
		select {
		case <-ctx.Done():
			return wsExit{}
		case <-t.C:
			pctx, cancel := context.WithTimeout(ctx, timeout)
			started := time.Now()
			err := conn.Ping(pctx)
			cancel()
			if err == nil {
				stats.notePing(time.Since(started))
			}
			collect, next := pingVerdict(err, strikes)
			strikes = next
			if !collect {
				if err != nil {
					stats.notePingMiss()
				}
				continue
			}
			// Not graceful: a close handshake with a peer that just failed to
			// answer wsPingStrikes pings in a row would only wait out its own
			// timeout. The count travels in the cause because it is the
			// difference between "this peer vanished" and "this link is bad".
			return wsExit{cause: fmt.Errorf("%d keepalives in a row failed, last: %w", strikes, err)}
		}
	}
}

// pingVerdict folds one keepalive result into the strike count: whether to
// collect the connection, and the count to carry forward.
//
// Separate from the loop because the rule, not the timing, is what has to be
// right: strikes must be CONSECUTIVE. A tab open all afternoon on a link that
// drops one ping an hour has to live, and a counter that only ever climbed
// would collect it on the third hour -- the tolerance would be a delay rather
// than a policy. Any answered ping is proof of life and resets it.
//
// Neither flavour of failure is safe to act on alone, and both are safe to
// tolerate. A pong that never came leaves the connection untouched
// (coder/websocket's ping() returns the error and closes nothing), and a ping
// that could not take the write lock -- which is what a data frame parked on it
// for more than writeControl's own five-second cap looks like -- returns before
// a byte is written, so the stream is not corrupted either.
func pingVerdict(err error, strikes int) (collect bool, next int) {
	if err == nil {
		return false, 0
	}
	strikes++
	return strikes >= wsPingStrikes, strikes
}
