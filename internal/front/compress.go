package front

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"io/fs"
	"log/slog"
	"mime"
	"net/http"
	"path"
	"strconv"
	"strings"
	"sync"
)

// gzipMinSize is the size below which gzip is not worth its header: a response
// under it fits in one packet either way.
const gzipMinSize = 1 << 10

// gzipAsset is one static file compressed ahead of time. ctype is kept because
// it has to be worked out from the plain file: sniffing the compressed bytes
// would answer application/x-gzip.
type gzipAsset struct {
	body  []byte
	ctype string
}

// gzipAssets compresses every static file that gains from it, once, at startup.
// The files are fixed for the life of the process, so the best level costs a
// few milliseconds here and nothing per request: the bundle is 641KB plain and
// 201KB gzipped.
//
// A file that cannot be read is left out and served, or refused, by the plain
// path.
func gzipAssets(fsys fs.FS) map[string]gzipAsset {
	out := map[string]gzipAsset{}
	_ = fs.WalkDir(fsys, ".", func(name string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return nil
		}
		ctype := mime.TypeByExtension(path.Ext(name))
		if !compressible(ctype) {
			return nil
		}
		plain, err := fs.ReadFile(fsys, name)
		if err != nil || len(plain) < gzipMinSize {
			return nil
		}
		var buf bytes.Buffer
		zw, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
		_, _ = zw.Write(plain) // a bytes.Buffer does not fail
		_ = zw.Close()
		if buf.Len() < len(plain) {
			out[name] = gzipAsset{body: buf.Bytes(), ctype: ctype}
		}
		return nil
	})
	return out
}

// compressible reports whether a content type is text. Fonts and images are
// compressed already, and gzipping them again only costs both ends time.
func compressible(ctype string) bool {
	ctype, _, _ = strings.Cut(ctype, ";")
	switch ctype {
	case "application/javascript", "application/json", "application/manifest+json", "image/svg+xml":
		return true
	}
	return strings.HasPrefix(ctype, "text/")
}

// acceptsGzip reads Accept-Encoding. A coding named with q=0 is refused, and
// "*" speaks only for codings that are not named. An unreadable weight counts
// as a refusal: plain bytes are always a correct answer.
func acceptsGzip(r *http.Request) bool {
	wildcard := false
	for _, item := range strings.Split(strings.Join(r.Header.Values("Accept-Encoding"), ","), ",") {
		coding, params, _ := strings.Cut(item, ";")
		coding = strings.ToLower(strings.TrimSpace(coding))
		if coding != "gzip" && coding != "*" {
			continue
		}
		ok := true
		if key, val, found := strings.Cut(params, "="); found && strings.EqualFold(strings.TrimSpace(key), "q") {
			q, err := strconv.ParseFloat(strings.TrimSpace(val), 64)
			ok = err == nil && q > 0
		}
		if coding == "gzip" {
			return ok
		}
		wildcard = ok
	}
	return wildcard
}

// gzipWriters is pooled because a gzip.Writer is hundreds of KB of tables, and
// every visible tab asks for a snapshot every 1.5s.
var gzipWriters = sync.Pool{New: func() any {
	zw, _ := gzip.NewWriterLevel(nil, gzip.BestSpeed)
	return zw
}}

// writeJSONGzip is writeJSON for the large reads, gzipped when the client takes
// it. The snapshot shares a phone's link with the terminal it sits beside.
//
// Handlers opt in, rather than writeJSON doing this for all of them, because of
// the enrollment link: compressing a secret beside text the caller chose makes
// the length of the answer a way to guess the secret.
func writeJSONGzip(w http.ResponseWriter, r *http.Request, code int, body any) {
	var plain bytes.Buffer
	if err := json.NewEncoder(&plain).Encode(body); err != nil {
		slog.Error("front: cannot encode a response", "path", r.URL.Path, "err", err)
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	h := w.Header()
	h.Set("Content-Type", "application/json")
	h.Add("Vary", "Accept-Encoding")
	out := &plain
	if plain.Len() >= gzipMinSize && acceptsGzip(r) {
		var packed bytes.Buffer
		zw := gzipWriters.Get().(*gzip.Writer)
		zw.Reset(&packed)
		_, _ = zw.Write(plain.Bytes()) // a bytes.Buffer does not fail
		_ = zw.Close()
		gzipWriters.Put(zw)
		h.Set("Content-Encoding", "gzip")
		out = &packed
	}
	h.Set("Content-Length", strconv.Itoa(out.Len()))
	w.WriteHeader(code)
	_, _ = w.Write(out.Bytes())
}
