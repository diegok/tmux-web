package front_test

import (
	"bytes"
	"compress/gzip"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"

	"github.com/diegok/tmux-web/internal/tmux"
)

var (
	bigJS   = []byte(strings.Repeat("console.log('a line of a real bundle');\n", 200))
	bigFont = bytes.Repeat([]byte("wOF2 pretend this is already compressed "), 200)
)

func bigSPA() fstest.MapFS {
	fsys := builtSPA()
	fsys["assets/big-abc123.js"] = &fstest.MapFile{Data: bigJS}
	fsys["assets/font-abc123.woff2"] = &fstest.MapFile{Data: bigFont}
	return fsys
}

func header(key string, values ...string) reqOpt {
	return func(r *http.Request) { r.Header[http.CanonicalHeaderKey(key)] = values }
}

func (f *fixture) get(method, target string, opts ...reqOpt) *httptest.ResponseRecorder {
	f.t.Helper()
	return f.do(method, target, "", append([]reqOpt{authed(f.token)}, opts...)...)
}

func variesOn(rec *httptest.ResponseRecorder, name string) bool {
	for _, v := range rec.Header().Values("Vary") {
		for _, field := range strings.Split(v, ",") {
			if strings.EqualFold(strings.TrimSpace(field), name) {
				return true
			}
		}
	}
	return false
}

func gunzip(t *testing.T, b []byte) []byte {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		t.Fatalf("not gzip: %v", err)
	}
	out, err := io.ReadAll(zr)
	if err != nil {
		t.Fatalf("gunzip: %v", err)
	}
	return out
}

func TestAssetsAreGzippedOnlyForAClientThatTakesIt(t *testing.T) {
	f := newFixture(t, withAssets(bigSPA()))
	cases := []struct {
		accept []string
		gzip   bool
	}{
		{nil, false},
		{[]string{""}, false},
		{[]string{"gzip, deflate, br, zstd"}, true},
		{[]string{"br", "gzip"}, true},
		{[]string{"GZIP;q=0.5"}, true},
		{[]string{"*"}, true},
		{[]string{"gzip;q=0"}, false},
		{[]string{"gzip; q=0.000, *"}, false},
		{[]string{"*;q=0"}, false},
		{[]string{"br"}, false},
		{[]string{"gzip;q=nonsense"}, false},
	}
	for _, tc := range cases {
		t.Run(fmt.Sprintf("%q", tc.accept), func(t *testing.T) {
			rec := f.get("GET", "/assets/big-abc123.js", header("Accept-Encoding", tc.accept...))
			if rec.Code != http.StatusOK {
				t.Fatalf("status = %d", rec.Code)
			}
			body := rec.Body.Bytes()
			if tc.gzip {
				if got := rec.Header().Get("Content-Encoding"); got != "gzip" {
					t.Fatalf("Content-Encoding = %q, want gzip", got)
				}
				if len(body) >= len(bigJS) {
					t.Errorf("%d bytes gzipped from %d", len(body), len(bigJS))
				}
				body = gunzip(t, body)
			} else if got := rec.Header().Get("Content-Encoding"); got != "" {
				t.Fatalf("Content-Encoding = %q, want none", got)
			}
			if !bytes.Equal(body, bigJS) {
				t.Error("the bundle did not survive")
			}
			// On both variants: a cache holding the plain one has to know too.
			if !variesOn(rec, "Accept-Encoding") || !variesOn(rec, "Cookie") {
				t.Errorf("Vary = %q", rec.Header().Values("Vary"))
			}
			if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "javascript") {
				t.Errorf("Content-Type = %q", ct)
			}
			if cc := rec.Header().Get("Cache-Control"); !strings.Contains(cc, "immutable") {
				t.Errorf("Cache-Control = %q", cc)
			}
		})
	}
}

func TestAnAlreadyCompressedAssetIsNotGzippedAgain(t *testing.T) {
	f := newFixture(t, withAssets(bigSPA()))
	rec := f.get("GET", "/assets/font-abc123.woff2", header("Accept-Encoding", "gzip"))
	if ce := rec.Header().Get("Content-Encoding"); ce != "" || !bytes.Equal(rec.Body.Bytes(), bigFont) {
		t.Fatalf("Content-Encoding = %q, %d bytes; want the font untouched", ce, rec.Body.Len())
	}
}

// Offsets into the gzipped bytes are not offsets into the file, so a range is
// answered from the file itself.
func TestARangeOfAnAssetIsARangeOfThePlainFile(t *testing.T) {
	f := newFixture(t, withAssets(bigSPA()))
	rec := f.get("GET", "/assets/big-abc123.js", header("Accept-Encoding", "gzip"), header("Range", "bytes=8-10"))
	if rec.Code != http.StatusPartialContent || rec.Body.String() != string(bigJS[8:11]) {
		t.Fatalf("range = %d %q, want 206 %q", rec.Code, rec.Body.String(), bigJS[8:11])
	}
	if ce := rec.Header().Get("Content-Encoding"); ce != "" {
		t.Errorf("Content-Encoding = %q on a range", ce)
	}
	if want := fmt.Sprintf("bytes 8-10/%d", len(bigJS)); rec.Header().Get("Content-Range") != want {
		t.Errorf("Content-Range = %q, want %q", rec.Header().Get("Content-Range"), want)
	}
}

func TestAConditionalRequestGets304WithoutAnEncodingOrABody(t *testing.T) {
	f := newFixture(t, withAssets(bigSPA()))
	rec := f.get("GET", "/assets/big-abc123.js", header("Accept-Encoding", "gzip"), header("If-None-Match", "*"))
	if rec.Code != http.StatusNotModified || rec.Body.Len() != 0 || rec.Header().Get("Content-Encoding") != "" {
		t.Fatalf("conditional = %d, %d bytes, Content-Encoding %q",
			rec.Code, rec.Body.Len(), rec.Header().Get("Content-Encoding"))
	}
}

func TestHeadDescribesTheGzippedResponsesWithoutABody(t *testing.T) {
	f := newFixture(t, withAssets(bigSPA()))
	f.snaps.set(manyRows(), nil)
	// Through a real server: it is net/http that drops a HEAD's body.
	ts := httptest.NewServer(f.handler)
	defer ts.Close()

	for _, target := range []string{"/assets/big-abc123.js", "/api/snapshot"} {
		req, _ := http.NewRequest("HEAD", ts.URL+target, nil)
		withCookie(req, f.token)
		req.Header.Set("Accept-Encoding", "gzip")
		resp, err := ts.Client().Do(req)
		if err != nil {
			t.Fatal(err)
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		if resp.StatusCode != 200 || len(body) != 0 || resp.Header.Get("Content-Encoding") != "gzip" {
			t.Errorf("HEAD %s = %d, %d bytes, Content-Encoding %q",
				target, resp.StatusCode, len(body), resp.Header.Get("Content-Encoding"))
		}
	}
}

func manyRows() []tmux.Row {
	rows := make([]tmux.Row, 30)
	for i := range rows {
		rows[i] = tmux.Row{PaneID: fmt.Sprintf("%%%d", i), SessionName: "work", Command: "claude"}
	}
	return rows
}

func TestTheSnapshotIsGzippedOnceItIsWorthIt(t *testing.T) {
	f := newFixture(t)
	gz := header("Accept-Encoding", "gzip")

	small := f.get("GET", "/api/snapshot", gz)
	if ce := small.Header().Get("Content-Encoding"); ce != "" {
		t.Errorf("an empty snapshot was sent with Content-Encoding %q", ce)
	}
	if !variesOn(small, "Accept-Encoding") {
		t.Error("the small snapshot does not say it varies")
	}

	f.snaps.set(manyRows(), nil)
	plain := f.get("GET", "/api/snapshot")
	packed := f.get("GET", "/api/snapshot", gz)
	if packed.Header().Get("Content-Encoding") != "gzip" {
		t.Fatalf("a %d byte snapshot was not gzipped", plain.Body.Len())
	}
	if !bytes.Equal(gunzip(t, packed.Body.Bytes()), plain.Body.Bytes()) {
		t.Error("the gzipped snapshot is not the plain one")
	}
	if ct := packed.Header().Get("Content-Type"); ct != "application/json" {
		t.Errorf("Content-Type = %q", ct)
	}
	if cc := packed.Header().Get("Cache-Control"); cc != "no-store" {
		t.Errorf("Cache-Control = %q", cc)
	}
}

// The name comes back beside the token, and a compressed length that depends
// on both is a way to guess the token. The name makes the body large enough
// that only the choice not to gzip it is being tested.
func TestAnEnrollmentLinkIsNeverGzipped(t *testing.T) {
	f := newFixture(t)
	rec := f.do("POST", "/api/devices", `{"name":"`+strings.Repeat("phone", 1000)+`"}`,
		authed(f.token), origin(canonicalOrigin), header("Accept-Encoding", "gzip"))
	if rec.Code != http.StatusOK || rec.Header().Get("Content-Encoding") != "" {
		t.Fatalf("mint = %d, Content-Encoding %q", rec.Code, rec.Header().Get("Content-Encoding"))
	}
	if !strings.Contains(rec.Body.String(), "/enroll#") {
		t.Fatal("no link in the body")
	}
}

// http.Error keeps Cache-Control, so a tab left open across a deploy used to be
// told that its missing bundle would be missing for a year.
func TestAMissingAssetIsNotCached(t *testing.T) {
	f := newFixture(t)
	rec := f.ok("GET", "/assets/index-deadbeef.js", "")
	if rec.Code != http.StatusNotFound || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("missing asset = %d, Cache-Control %q; want 404, no-store", rec.Code, rec.Header().Get("Cache-Control"))
	}
}
