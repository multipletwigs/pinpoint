package rt

import (
	"bytes"
	"compress/flate"
	"compress/gzip"
	"context"
	"encoding/json"
	"io"
	"regexp"
	"strings"
	"sync"
	"unicode/utf8"
)

const (
	bodyMaxChars = 64 * 1024
	bodyMaxBytes = 64 * 1024
)

type traceCtxKey struct{}

// ContextWithCall attaches a call ID to ctx so worker-pool goroutines receiving ctx can link back.
func ContextWithCall(ctx context.Context, callID uint64) context.Context {
	if ctx == nil || callID == 0 {
		return ctx
	}
	return context.WithValue(ctx, traceCtxKey{}, callID)
}

func callFromContext(ctx context.Context) uint64 {
	if ctx == nil {
		return 0
	}
	if id, ok := ctx.Value(traceCtxKey{}).(uint64); ok {
		return id
	}
	return 0
}

// BodyCapture copies the first 64 KB of bytes streaming through an io.ReadCloser
// without ever draining or altering the underlying stream seen by user code.
type BodyCapture struct {
	mu       sync.Mutex
	buf      []byte
	total    int
	encoding string
}

func (bc *BodyCapture) Add(p []byte) {
	if len(p) == 0 {
		return
	}
	bc.mu.Lock()
	bc.total += len(p)
	room := bodyMaxBytes - len(bc.buf)
	if room > 0 {
		take := len(p)
		if take > room {
			take = room
		}
		bc.buf = append(bc.buf, p[:take]...)
	}
	bc.mu.Unlock()
}

func (bc *BodyCapture) SetEncoding(enc string) {
	bc.mu.Lock()
	bc.encoding = strings.ToLower(strings.TrimSpace(enc))
	bc.mu.Unlock()
}

func (bc *BodyCapture) Text() string {
	bc.mu.Lock()
	total := bc.total
	raw := append([]byte(nil), bc.buf...)
	enc := bc.encoding
	bc.mu.Unlock()

	if total == 0 {
		return ""
	}
	data := raw
	switch enc {
	case "", "identity":
	case "gzip", "x-gzip":
		gr, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			return "(" + itoa(total) + " bytes, " + enc + ", could not be read)"
		}
		out, _ := io.ReadAll(io.LimitReader(gr, bodyMaxChars+1))
		_ = gr.Close()
		data = out
	case "deflate":
		fr := flate.NewReader(bytes.NewReader(raw))
		out, _ := io.ReadAll(io.LimitReader(fr, bodyMaxChars+1))
		_ = fr.Close()
		data = out
	default:
		return "(" + itoa(total) + " bytes, " + enc + ")"
	}
	text := string(data)
	if len(text) > bodyMaxChars || total > len(raw) {
		if len(text) > bodyMaxChars {
			text = text[:bodyMaxChars]
		}
		return trimPartialRune(text) + "…"
	}
	return text
}

// trimPartialRune drops the first bytes of a character whose last bytes were cut off.
func trimPartialRune(s string) string {
	for i := len(s) - 1; i >= 0 && i >= len(s)-utf8.UTFMax; i-- {
		if utf8.RuneStart(s[i]) {
			if !utf8.FullRuneInString(s[i:]) {
				return s[:i]
			}
			break
		}
	}
	return s
}

var rpcMethodRe = regexp.MustCompile(`"method"\s*:\s*"([^"]+)"`)

func extractRPCMethod(body string) string {
	if body == "" || (body[0] != '{' && body[0] != '[') || !strings.Contains(body, `"jsonrpc"`) {
		return ""
	}
	var parsed any
	if err := json.Unmarshal([]byte(body), &parsed); err != nil {
		if m := rpcMethodRe.FindStringSubmatch(body); len(m) == 2 {
			return m[1]
		}
		return ""
	}
	var items []any
	if arr, ok := parsed.([]any); ok {
		items = arr
	} else {
		items = []any{parsed}
	}
	if len(items) == 0 {
		return ""
	}
	seen := map[string]bool{}
	var methods []string
	for _, it := range items {
		obj, ok := it.(map[string]any)
		if !ok {
			return ""
		}
		m, ok := obj["method"].(string)
		if !ok || m == "" {
			return ""
		}
		if !seen[m] {
			seen[m] = true
			methods = append(methods, m)
		}
	}
	if len(methods) > 4 {
		return strings.Join(methods[:4], ",") + ",…"
	}
	return strings.Join(methods, ",")
}

// TeeReadCloser wraps an io.ReadCloser to mirror bytes into a BodyCapture
// and invoke onClose when EOF or Close occurs.
type TeeReadCloser struct {
	rc      io.ReadCloser
	cap     *BodyCapture
	onClose func()
	once    sync.Once
}

func NewTeeReadCloser(rc io.ReadCloser, cap *BodyCapture, onClose func()) io.ReadCloser {
	if rc == nil {
		return nil
	}
	return &TeeReadCloser{rc: rc, cap: cap, onClose: onClose}
}

func (t *TeeReadCloser) Read(p []byte) (int, error) {
	n, err := t.rc.Read(p)
	if n > 0 {
		t.cap.Add(p[:n])
	}
	if err == io.EOF {
		t.finish()
	}
	return n, err
}

func (t *TeeReadCloser) Close() error {
	err := t.rc.Close()
	t.finish()
	return err
}

func (t *TeeReadCloser) finish() {
	t.once.Do(func() {
		if t.onClose != nil {
			t.onClose()
		}
	})
}

// OutgoingHandle tracks an in-flight outgoing HTTP request hooked in net/http Transport.RoundTrip.
type OutgoingHandle struct {
	edge   *Edge
	callID uint64
	reqCap *BodyCapture
	resCap *BodyCapture
}

// BeginHTTPClient starts recording an outgoing HTTP request.
// It returns a handle and an optional tee-wrapped request body.
func BeginHTTPClient(ctx context.Context, method, url string, reqBody io.ReadCloser) (*OutgoingHandle, io.ReadCloser) {
	r := getRuntime()
	if r == nil {
		return nil, reqBody
	}
	callID := glsGetCall()
	if callID == 0 {
		callID = callFromContext(ctx)
	}
	edge := &Edge{
		Kind:   "http",
		Method: method,
		URL:    url,
		T0:     r.nowMs(),
	}
	r.addEdgeToCall(callID, edge)
	h := &OutgoingHandle{
		edge:   edge,
		callID: callID,
		reqCap: &BodyCapture{},
		resCap: &BodyCapture{},
	}
	if reqBody != nil {
		reqBody = NewTeeReadCloser(reqBody, h.reqCap, func() {
			r.settleOutgoing(h)
		})
	}
	return h, reqBody
}

// FinishHTTPClientHeaders records response status, headers timing, and wraps the response body.
func FinishHTTPClientHeaders(h *OutgoingHandle, status int, contentEncoding string, resBody io.ReadCloser, err error) io.ReadCloser {
	if h == nil {
		return resBody
	}
	r := getRuntime()
	if r == nil {
		return resBody
	}
	now := r.nowMs()
	r.mu.Lock()
	if err != nil {
		h.edge.Error = safeErrorString(err)
		h.edge.TEnd = &now
	} else {
		st := status
		h.edge.Status = &st
		h.edge.THeaders = &now
		if resBody == nil {
			end := now
			h.edge.TEnd = &end
		}
	}
	r.mu.Unlock()
	r.settleOutgoing(h)

	if err != nil || resBody == nil {
		return resBody
	}
	if contentEncoding != "" {
		h.resCap.SetEncoding(contentEncoding)
	}
	return NewTeeReadCloser(resBody, h.resCap, func() {
		end := r.nowMs()
		r.mu.Lock()
		h.edge.TEnd = &end
		r.mu.Unlock()
		r.settleOutgoing(h)
	})
}

func (r *Runtime) settleOutgoing(h *OutgoingHandle) {
	reqText := h.reqCap.Text()
	resText := h.resCap.Text()
	rpc := extractRPCMethod(reqText)
	r.mu.Lock()
	if reqText != "" {
		h.edge.ReqBody = reqText
	}
	if rpc != "" {
		h.edge.RPC = rpc
	}
	if resText != "" {
		h.edge.ResBody = resText
	}
	r.mu.Unlock()
}

// InboundToken holds state for an active incoming HTTP request started in net/http serverHandler.
type InboundToken struct {
	id          uint64
	prevCall    uint64
	prevInbound uint64
}

// BeginHTTPServer is called from hooked net/http serverHandler.ServeHTTP.
// It creates a fresh inbound trace scope and returns a token plus an annotated request context.
func BeginHTTPServer(ctx context.Context, method, url string) (*InboundToken, context.Context) {
	r := getRuntime()
	if r == nil {
		return nil, ctx
	}
	id := r.beginInbound(Inbound{Method: method, URL: url})
	prevCall := glsSetCall(0)
	prevInbound := glsSetInbound(id)
	if ctx != nil {
		// Tag context with inbound root once first call attaches, or store inbound marker.
		ctx = context.WithValue(ctx, inboundCtxKey{}, id)
	}
	return &InboundToken{id: id, prevCall: prevCall, prevInbound: prevInbound}, ctx
}

type inboundCtxKey struct{}

// EndHTTPServer closes the inbound HTTP request scope and restores prior GLS state.
func EndHTTPServer(tok *InboundToken, status int) {
	if tok == nil {
		return
	}
	glsSetInbound(tok.prevInbound)
	glsSetCall(tok.prevCall)
	if r := getRuntime(); r != nil {
		r.endInbound(tok.id, status)
	}
}
