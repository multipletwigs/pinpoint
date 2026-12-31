package astwrap

import (
	"fmt"
	"go/ast"
	"go/parser"
	"go/token"
	"strings"
)

// RuntimeGLSSource is injected as pinpoint_gls.go into package runtime.
// It exports scalar GLS accessors directly from runtime — zero //go:linkname needed!
const RuntimeGLSSource = `package runtime

import "unsafe"

// PinpointMainFile returns the source file of the program's main function.
func PinpointMainFile() string {
	fn := main_main
	f := FuncForPC(**(**uintptr)(unsafe.Pointer(&fn)))
	if f == nil {
		return ""
	}
	file, _ := f.FileLine(f.Entry())
	return file
}

func PinpointGetCall() uint64 {
	if gp := getg(); gp != nil {
		return gp.pinpointCall
	}
	return 0
}

func PinpointSetCall(id uint64) uint64 {
	gp := getg()
	if gp == nil {
		return 0
	}
	prev := gp.pinpointCall
	gp.pinpointCall = id
	return prev
}

func PinpointGetInbound() uint64 {
	if gp := getg(); gp != nil {
		return gp.pinpointInbound
	}
	return 0
}

func PinpointSetInbound(id uint64) uint64 {
	gp := getg()
	if gp == nil {
		return 0
	}
	prev := gp.pinpointInbound
	gp.pinpointInbound = id
	return prev
}

func PinpointEnterRec() bool {
	gp := getg()
	if gp == nil || gp.pinpointInRec > 0 {
		return false
	}
	gp.pinpointInRec = 1
	return true
}

func PinpointExitRec() {
	if gp := getg(); gp != nil {
		gp.pinpointInRec = 0
	}
}

var pinpointExitFn func()

func PinpointOnExit(fn func()) {
	pinpointExitFn = fn
}

func PinpointRunExit() {
	if fn := pinpointExitFn; fn != nil {
		fn()
	}
}
`

// NetHTTPHooksSource is injected as pinpoint_http_hooks.go into package net/http.
const NetHTTPHooksSource = `package http

import (
	"bufio"
	"net"

	pinpoint_rt "usepinpoint.dev/go/v2/rt"
)

type pinpointRW struct {
	ResponseWriter
	status      int
	wroteHeader bool
}

func (w *pinpointRW) WriteHeader(code int) {
	if !w.wroteHeader {
		w.status = code
		w.wroteHeader = true
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *pinpointRW) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		w.status = StatusOK
		w.wroteHeader = true
	}
	return w.ResponseWriter.Write(p)
}

func (w *pinpointRW) Unwrap() ResponseWriter {
	return w.ResponseWriter
}

type pinpointRWFlusher struct {
	*pinpointRW
	Flusher
}

type pinpointRWHijacker struct {
	*pinpointRW
	Hijacker
}

type pinpointRWFlushHijack struct {
	*pinpointRW
	Flusher
	Hijacker
}

func (w *pinpointRWHijacker) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return w.Hijacker.Hijack()
}

func (w *pinpointRWFlushHijack) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return w.Hijacker.Hijack()
}

func __pinpointWrapServer(rw ResponseWriter, req *Request) (ResponseWriter, *Request, func()) {
	url := ""
	if req.URL != nil {
		url = req.URL.RequestURI()
	}
	tok, ctx := pinpoint_rt.BeginHTTPServer(req.Context(), req.Method, url)
	if ctx != nil && ctx != req.Context() {
		req = req.WithContext(ctx)
	}
	base := &pinpointRW{ResponseWriter: rw, status: StatusOK}
	var wrapped ResponseWriter = base
	fl, isFl := rw.(Flusher)
	hj, isHj := rw.(Hijacker)
	switch {
	case isFl && isHj:
		wrapped = &pinpointRWFlushHijack{pinpointRW: base, Flusher: fl, Hijacker: hj}
	case isFl:
		wrapped = &pinpointRWFlusher{pinpointRW: base, Flusher: fl}
	case isHj:
		wrapped = &pinpointRWHijacker{pinpointRW: base, Hijacker: hj}
	}
	return wrapped, req, func() {
		pinpoint_rt.EndHTTPServer(tok, base.status)
	}
}

func __pinpointRoundTrip(t *Transport, req *Request) (*Response, error) {
	if req == nil || req.URL == nil {
		return t.roundTrip(req)
	}
	reqCopy := req
	h, wrappedReqBody := pinpoint_rt.BeginHTTPClient(req.Context(), req.Method, req.URL.String(), req.Body)
	if wrappedReqBody != req.Body {
		c := *req
		c.Body = wrappedReqBody
		reqCopy = &c
	}
	resp, err := t.roundTrip(reqCopy)
	if err != nil || resp == nil {
		_ = pinpoint_rt.FinishHTTPClientHeaders(h, 0, "", nil, err)
		return resp, err
	}
	enc := resp.Header.Get("Content-Encoding")
	resp.Body = pinpoint_rt.FinishHTTPClientHeaders(h, resp.StatusCode, enc, resp.Body, nil)
	return resp, nil
}
`

// PatchRuntime2 adds scalar pinpoint GLS fields to the end of `type g struct` in runtime/runtime2.go.
func PatchRuntime2(filename string, src []byte) ([]byte, bool, error) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, filename, src, parser.ParseComments)
	if err != nil {
		return nil, false, err
	}
	var insertOff = -1
	for _, decl := range file.Decls {
		gd, ok := decl.(*ast.GenDecl)
		if !ok || gd.Tok != token.TYPE {
			continue
		}
		for _, spec := range gd.Specs {
			ts, ok := spec.(*ast.TypeSpec)
			if !ok || ts.Name.Name != "g" {
				continue
			}
			st, ok := ts.Type.(*ast.StructType)
			if !ok || st.Fields == nil || !st.Fields.Closing.IsValid() {
				continue
			}
			insertOff = fset.Position(st.Fields.Closing).Offset
		}
	}
	if insertOff < 0 {
		return src, false, nil
	}
	patch := "\tpinpointCall uint64\n\tpinpointInbound uint64\n\tpinpointInRec uint32\n"
	out := applyEdits(src, []textEdit{{start: insertOff, end: insertOff, text: patch}})
	return out, true, nil
}

// PatchRuntimeProc injects scalar GLS inheritance into `newproc1` in runtime/proc.go
// right after `newg.parentGoid = ...` (while newg is still _Gdead — 100% race-free).
func PatchRuntimeProc(filename string, src []byte) ([]byte, bool, error) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, filename, src, parser.ParseComments)
	if err != nil {
		return nil, false, err
	}
	insertOff := -1
	for _, decl := range file.Decls {
		fd, ok := decl.(*ast.FuncDecl)
		if !ok || fd.Recv != nil || fd.Name.Name != "newproc1" || fd.Body == nil {
			continue
		}
		// Find `newg.parentGoid = ...` (version-agnostic across Go 1.21–1.27+).
		ast.Inspect(fd.Body, func(n ast.Node) bool {
			if insertOff >= 0 {
				return false
			}
			assign, ok := n.(*ast.AssignStmt)
			if !ok || len(assign.Lhs) != 1 {
				return true
			}
			sel, ok := assign.Lhs[0].(*ast.SelectorExpr)
			if !ok {
				return true
			}
			if sel.Sel.Name == "parentGoid" {
				insertOff = fset.Position(assign.End()).Offset
				return false
			}
			return true
		})
	}
	if insertOff < 0 {
		return src, false, nil
	}
	patch := `; if callergp != nil && !isSystemGoroutine(newg, false) { newg.pinpointCall = callergp.pinpointCall; newg.pinpointInbound = callergp.pinpointInbound } else { newg.pinpointCall = 0; newg.pinpointInbound = 0 }; newg.pinpointInRec = 0`
	out := applyEdits(src, []textEdit{{start: insertOff, end: insertOff, text: patch}})
	return out, true, nil
}

// PatchOSProc injects `runtime.PinpointRunExit()` into `os.Exit` in os/proc.go.
func PatchOSProc(filename string, src []byte) ([]byte, bool, error) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, filename, src, parser.ParseComments)
	if err != nil {
		return nil, false, err
	}
	insertOff := -1
	for _, decl := range file.Decls {
		fd, ok := decl.(*ast.FuncDecl)
		if !ok || fd.Recv != nil || fd.Name.Name != "Exit" || fd.Body == nil {
			continue
		}
		ast.Inspect(fd.Body, func(n ast.Node) bool {
			if insertOff >= 0 {
				return false
			}
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			if id, ok := call.Fun.(*ast.Ident); ok && id.Name == "runtime_beforeExit" {
				insertOff = fset.Position(call.Pos()).Offset
				return false
			}
			return true
		})
	}
	if insertOff < 0 {
		return src, false, nil
	}
	var edits []textEdit
	hasRuntimeImport := false
	for _, imp := range file.Imports {
		if strings.Trim(imp.Path.Value, `"`) == "runtime" {
			hasRuntimeImport = true
			break
		}
	}
	if !hasRuntimeImport {
		pkgEnd := fset.Position(file.Name.End()).Offset
		edits = append(edits, textEdit{start: pkgEnd, end: pkgEnd, text: `; import __pp_runtime "runtime"`, order: 0})
		edits = append(edits, textEdit{start: insertOff, end: insertOff, text: `__pp_runtime.PinpointRunExit(); `, order: 1})
	} else {
		edits = append(edits, textEdit{start: insertOff, end: insertOff, text: `runtime.PinpointRunExit(); `, order: 1})
	}
	return applyEdits(src, edits), true, nil
}

// PatchHTTPServer hooks `serverHandler.ServeHTTP` in net/http/server.go.
func PatchHTTPServer(filename string, src []byte) ([]byte, bool, error) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, filename, src, parser.ParseComments)
	if err != nil {
		return nil, false, err
	}
	insertOff := -1
	for _, decl := range file.Decls {
		fd, ok := decl.(*ast.FuncDecl)
		if !ok || fd.Recv == nil || len(fd.Recv.List) == 0 || fd.Name.Name != "ServeHTTP" || fd.Body == nil {
			continue
		}
		if recvTypeName(fd.Recv.List[0].Type) == "serverHandler" {
			insertOff = fset.Position(fd.Body.Lbrace).Offset + 1
			break
		}
	}
	if insertOff < 0 {
		return src, false, nil
	}
	patch := ` rw, req, __ppDone := __pinpointWrapServer(rw, req); defer __ppDone();`
	return applyEdits(src, []textEdit{{start: insertOff, end: insertOff, text: patch}}), true, nil
}

// PatchHTTPRoundTrip hooks `(*Transport).RoundTrip` in net/http/roundtrip.go.
func PatchHTTPRoundTrip(filename string, src []byte) ([]byte, bool, error) {
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, filename, src, parser.ParseComments)
	if err != nil {
		return nil, false, err
	}
	startOff, endOff := -1, -1
	for _, decl := range file.Decls {
		fd, ok := decl.(*ast.FuncDecl)
		if !ok || fd.Recv == nil || len(fd.Recv.List) == 0 || fd.Name.Name != "RoundTrip" || fd.Body == nil {
			continue
		}
		if recvTypeName(fd.Recv.List[0].Type) != "Transport" {
			continue
		}
		ast.Inspect(fd.Body, func(n ast.Node) bool {
			if startOff >= 0 {
				return false
			}
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || sel.Sel.Name != "roundTrip" {
				return true
			}
			startOff = fset.Position(call.Pos()).Offset
			endOff = fset.Position(call.End()).Offset
			return false
		})
	}
	if startOff < 0 {
		return src, false, nil
	}
	return applyEdits(src, []textEdit{{start: startOff, end: endOff, text: `__pinpointRoundTrip(t, req)`}}), true, nil
}

// SanityCheck compiles-parse check helper used by tests.
func SanityCheck(filename string, src []byte) error {
	fset := token.NewFileSet()
	_, err := parser.ParseFile(fset, filename, src, parser.AllErrors)
	if err != nil {
		return fmt.Errorf("syntax error in rewritten %s: %w", filename, err)
	}
	return nil
}
