//go:build !pinpoint_instrumented

package rt

import (
	"bytes"
	"runtime"
	"strconv"
	"sync"
)

// Fallback GLS for unit testing `rt` without the patched Go runtime.
// Uses runtime.Stack goroutine ID parsing only in non-instrumented test builds.
type stubGLS struct {
	call    uint64
	inbound uint64
	inRec   uint32
}

var (
	stubMu    sync.Mutex
	stubStore = map[uint64]*stubGLS{}
	exitHooks []func()
)

func stubGoroutineID() uint64 {
	var buf [64]byte
	n := runtime.Stack(buf[:], false)
	// Format: "goroutine 123 [running]:..."
	s := buf[:n]
	s = bytes.TrimPrefix(s, []byte("goroutine "))
	idx := bytes.IndexByte(s, ' ')
	if idx <= 0 {
		return 0
	}
	id, _ := strconv.ParseUint(string(s[:idx]), 10, 64)
	return id
}

func getStub() *stubGLS {
	id := stubGoroutineID()
	stubMu.Lock()
	g := stubStore[id]
	if g == nil {
		g = &stubGLS{}
		stubStore[id] = g
	}
	stubMu.Unlock()
	return g
}

func glsGetCall() uint64 { return getStub().call }
func glsSetCall(id uint64) uint64 {
	g := getStub()
	prev := g.call
	g.call = id
	return prev
}
func glsGetInbound() uint64 { return getStub().inbound }
func glsSetInbound(id uint64) uint64 {
	g := getStub()
	prev := g.inbound
	g.inbound = id
	return prev
}
func glsEnterRec() bool {
	g := getStub()
	if g.inRec > 0 {
		return false
	}
	g.inRec = 1
	return true
}
func glsExitRec() {
	getStub().inRec = 0
}
func registerRuntimeExit(fn func()) {
	stubMu.Lock()
	exitHooks = append(exitHooks, fn)
	stubMu.Unlock()
}

func mainFile() string { return "" }
