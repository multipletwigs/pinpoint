package rt

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
	"unsafe"
	"weak"
)

func TestRuntimeSpineAndQuickCalls(t *testing.T) {
	t.Setenv("PINPOINT_GO_NO_AUTO", "1")
	dir := t.TempDir()
	var lines []string
	var mu sync.Mutex

	cfg := Config{
		Enabled:  true,
		App:      "toy",
		Root:     dir,
		Out:      filepath.Join(dir, "traces.jsonl"),
		QuietMs:  10,
		CapBits:  12,
		Detail:   "spine",
		MinMs:    5,
		Snapshot: "call",
	}
	r := NewRuntime(cfg, func(line string) {
		mu.Lock()
		lines = append(lines, line)
		mu.Unlock()
	})
	r.mu.Lock()
	r.closeStartupLocked()
	r.mu.Unlock()

	sRoot := r.RegisterSite(filepath.Join(dir, "toy.go"), 10, "handleOrder")
	sFast := r.RegisterSite(filepath.Join(dir, "toy.go"), 20, "hashItem")
	sSlow := r.RegisterSite(filepath.Join(dir, "toy.go"), 30, "chargeCard")

	inb := r.beginInbound(Inbound{Method: "POST", URL: "/orders"})
	glsSetInbound(inb)
	glsSetCall(0)

	cRoot := r.Enter(sRoot, "ord_123", 42)
	for i := 0; i < 50; i++ {
		cf := r.Enter(sFast, i)
		r.Exit(cf, i*2)
	}
	cSlow := r.Enter(sSlow, "ord_123")
	time.Sleep(8 * time.Millisecond)
	r.Exit(cSlow, nil, errors.New("card declined"))
	r.Exit(cRoot, errors.New("card declined"))

	r.endInbound(inb, 402)
	glsSetInbound(0)
	r.FlushAll()

	mu.Lock()
	defer mu.Unlock()
	if len(lines) != 1 {
		t.Fatalf("expected 1 trace line, got %d", len(lines))
	}
	var rec TraceRecord
	if err := json.Unmarshal([]byte(lines[0]), &rec); err != nil {
		t.Fatalf("unmarshal trace: %v", err)
	}
	if rec.App != "toy" || rec.Inbound == nil || rec.Inbound.URL != "/orders" {
		t.Fatalf("unexpected header: %+v", rec)
	}
	if rec.Status == nil || *rec.Status != 402 {
		t.Fatalf("expected status 402, got %v", rec.Status)
	}
	if rec.Calls != 52 || rec.Kept != 2 {
		t.Fatalf("expected calls=52 kept=2, got calls=%d kept=%d", rec.Calls, rec.Kept)
	}
	if len(rec.Tree.Hidden) != 1 || rec.Tree.Hidden[0].Calls != 50 {
		t.Fatalf("expected 1 hidden group of 50 calls, got %+v", rec.Tree.Hidden)
	}
	if len(rec.Tree.Children) != 1 || rec.Tree.Children[0].Err == nil || *rec.Tree.Children[0].Err != "card declined" {
		t.Fatalf("expected chargeCard error child, got %+v", rec.Tree.Children)
	}
}

func TestPreviewMutexOpacityAndLongLived(t *testing.T) {
	type GuardedCache struct {
		mu   sync.Mutex
		data map[string]int
	}
	gc := &GuardedCache{data: map[string]int{"a": 1}}

	// Mutate map concurrently while previewing: must NEVER race or panic because
	// GuardedCache contains a sync.Mutex and is treated as opaque!
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 1000; i++ {
			gc.mu.Lock()
			gc.data["k"] = i
			gc.mu.Unlock()
		}
	}()
	for i := 0; i < 1000; i++ {
		got := PreviewFull(gc, 1)
		if !strings.HasPrefix(got, "GuardedCache{…}") {
			t.Fatalf("expected opaque GuardedCache, got %q", got)
		}
	}
	<-done

	// Test long-lived detection across two traces using weak.Pointer.
	type ConfigObj struct {
		Region string
		Port   int
	}
	cfg := &ConfigObj{Region: "us-east-1", Port: 8080}
	first := PreviewFull(cfg, 100)
	if strings.Contains(first, longLivedTag) || !strings.Contains(first, "us-east-1") {
		t.Fatalf("first trace should show contents: %q", first)
	}
	second := PreviewFull(cfg, 101)
	if !strings.Contains(second, longLivedTag) {
		t.Fatalf("second trace should mark [long-lived]: %q", second)
	}
}

func TestBodyCaptureAndRPC(t *testing.T) {
	bc := &BodyCapture{}
	src := io.NopCloser(bytes.NewBufferString(`{"jsonrpc":"2.0","id":1,"method":"eth_getBalance","params":[]}`))
	tee := NewTeeReadCloser(src, bc, nil)
	data, err := io.ReadAll(tee)
	if err != nil {
		t.Fatalf("read tee: %v", err)
	}
	_ = tee.Close()
	if string(data) != bc.Text() {
		t.Fatalf("tee mismatch: %q vs %q", string(data), bc.Text())
	}
	if m := extractRPCMethod(bc.Text()); m != "eth_getBalance" {
		t.Fatalf("expected eth_getBalance, got %q", m)
	}
}

func TestContextWorkerLinking(t *testing.T) {
	dir := t.TempDir()
	var lines []string
	var mu sync.Mutex
	r := NewRuntime(Config{
		Enabled: true, App: "svc", Root: dir, Out: filepath.Join(dir, "t.jsonl"),
		QuietMs: 10, CapBits: 10, Detail: "full", MinMs: 5, Snapshot: "call",
	}, func(line string) {
		mu.Lock()
		lines = append(lines, line)
		mu.Unlock()
	})
	r.mu.Lock()
	r.closeStartupLocked()
	r.mu.Unlock()

	sHandler := r.RegisterSite("app.go", 10, "handler")
	sWorker := r.RegisterSite("app.go", 25, "workerProcess")

	inb := r.beginInbound(Inbound{Method: "GET", URL: "/jobs"})
	glsSetInbound(inb)
	glsSetCall(0)
	ctx := context.WithValue(context.Background(), inboundCtxKey{}, inb)

	cH := r.Enter(sHandler)
	// Simulate sending ctx to a separate pre-existing goroutine with zero GLS.
	wg := sync.WaitGroup{}
	wg.Add(1)
	go func() {
		defer wg.Done()
		cw := r.Enter(sWorker, ctx, "job_9")
		r.Exit(cw, "ok")
	}()
	wg.Wait()
	r.Exit(cH)
	r.endInbound(inb, 200)
	glsSetInbound(0)
	r.FlushAll()

	mu.Lock()
	defer mu.Unlock()
	if len(lines) != 1 {
		t.Fatalf("expected 1 combined trace, got %d", len(lines))
	}
	var rec TraceRecord
	_ = json.Unmarshal([]byte(lines[0]), &rec)
	if rec.Calls != 2 || len(rec.Tree.Children) != 1 || rec.Tree.Children[0].Fn.Name != "workerProcess" {
		t.Fatalf("worker call was not linked into request trace: %s", lines[0])
	}
}

func TestBodyCaptureCutsOnCharacterBoundary(t *testing.T) {
	gz := func(s string) []byte {
		var b bytes.Buffer
		w := gzip.NewWriter(&b)
		_, _ = w.Write([]byte(s))
		_ = w.Close()
		return b.Bytes()
	}
	// The limit falls inside the last "é" that fits, both when the raw bytes are cut and when decompressed text is.
	long := "x" + strings.Repeat("é", bodyMaxChars)
	want := "x" + strings.Repeat("é", bodyMaxChars/2-1) + "…"
	for _, c := range []struct {
		name, enc, want string
		body            []byte
	}{
		{"plain", "", want, []byte(long)},
		{"gzip", "gzip", want, gz(long)},
		{"whole", "", "é", []byte("é")},
		{"not UTF-8", "", strings.Repeat("\x80", bodyMaxBytes) + "…", bytes.Repeat([]byte{0x80}, bodyMaxBytes+1)},
	} {
		bc := &BodyCapture{}
		bc.SetEncoding(c.enc)
		bc.Add(c.body)
		if got := bc.Text(); got != c.want {
			t.Errorf("%s: got %d bytes ending in %q, want %d ending in %q", c.name, len(got), got[max(0, len(got)-8):], len(c.want), c.want[max(0, len(c.want)-8):])
		}
	}
}

func TestCutBodiesAndCallsWithoutResults(t *testing.T) {
	dir := t.TempDir()
	var lines []string
	r := NewRuntime(Config{
		Enabled: true, App: "svc", Root: dir, Out: filepath.Join(dir, "t.jsonl"),
		QuietMs: 10000, CapBits: 10, Detail: "spine", MinMs: 1000, Snapshot: "call",
	}, func(line string) { lines = append(lines, line) })
	r.mu.Lock()
	r.closeStartupLocked()
	r.mu.Unlock()
	glsSetInbound(0)
	glsSetCall(0)

	root := r.Enter(r.RegisterSite("app.go", 10, "handler"))
	// "Ħ" ends in the same byte as "…".
	r.addEdgeToCall(root, &Edge{Kind: "http", ReqBody: "Ħ", ResBody: "¦"})
	r.addEdgeToCall(root, &Edge{Kind: "http", ReqBody: "a…", ResBody: "b…"})
	void := r.RegisterSite("app.go", 20, "void")
	for i := 0; i < 2; i++ {
		r.Exit(r.Enter(void, i))
	}
	r.Exit(root)
	r.FlushAll()

	if len(lines) != 1 {
		t.Fatalf("expected 1 trace line, got %d", len(lines))
	}
	var rec TraceRecord
	if err := json.Unmarshal([]byte(lines[0]), &rec); err != nil {
		t.Fatalf("unmarshal trace: %v", err)
	}
	if rec.Cut != 2 {
		t.Errorf("expected 2 cut bodies, got %d", rec.Cut)
	}
	if want := `"first":{"args":"[0]"},"last":{"args":"[1]"}`; !strings.Contains(lines[0], want) {
		t.Errorf("expected %s in %s", want, lines[0])
	}
}

type shownObj struct{ a, b, c, d int }

// resetFirstShown gives a test the long-lived objects to itself.
func resetFirstShown(t *testing.T) {
	reset := func() {
		longLivedMu.Lock()
		firstShown, sweepAt = map[weak.Pointer[byte]]uint64{}, sweepMin
		longLivedMu.Unlock()
	}
	reset()
	t.Cleanup(reset)
}

func showObjects(n int, trace uint64) []*shownObj {
	objs := make([]*shownObj, n)
	for i := range objs {
		objs[i] = &shownObj{a: i}
		checkLongLived(unsafe.Pointer(objs[i]), trace)
	}
	return objs
}

func TestLongLivedSweepIsRareAndShrinks(t *testing.T) {
	resetFirstShown(t)
	// With this many alive, the map is walked once per doubling, not once per new object.
	// An entry for no object is dropped by every sweep, so it shows when there was one.
	var none weak.Pointer[byte]
	sweeps := 0
	var live []*shownObj
	for i := 0; i < 10*sweepMin; i++ {
		firstShown[none] = 1
		live = append(live, showObjects(1, 1)...)
		if _, ok := firstShown[none]; !ok {
			sweeps++
		}
	}
	delete(firstShown, none)
	if len(firstShown) != len(live) || sweeps != 4 {
		t.Fatalf("expected %d objects and 4 sweeps, got %d and %d", len(live), len(firstShown), sweeps)
	}
	for _, o := range live {
		if !checkLongLived(unsafe.Pointer(o), 2) {
			t.Fatal("an object that is still alive was forgotten")
		}
	}
	runtime.KeepAlive(live)

	// Once they are gone, the next sweep forgets them and later ones come early again.
	live = nil
	runtime.GC()
	for before := sweepAt; sweepAt == before; {
		showObjects(1000, 3)
		runtime.GC()
	}
	if sweepAt != sweepMin || len(firstShown) > 2000 {
		t.Fatalf("expected a small map after the objects were collected, got %d entries, next sweep at %d", len(firstShown), sweepAt)
	}
}

func TestLongLivedReusedAddress(t *testing.T) {
	resetFirstShown(t)
	seen := map[uintptr]bool{}
	reused := 0
	for trace := uint64(1); reused < 100; trace++ {
		if trace == 1000 {
			t.Fatal("no address was reused, so this test shows nothing")
		}
		for i := 0; i < 1000; i++ {
			o := &shownObj{a: i}
			if checkLongLived(unsafe.Pointer(o), trace) {
				t.Fatal("a new object was taken for the one that had its address before")
			}
			if seen[uintptr(unsafe.Pointer(o))] {
				reused++
			}
			seen[uintptr(unsafe.Pointer(o))] = true
		}
		runtime.GC()
	}
}

// newTestRuntime writes a trace only when it is told to, and hands back what it wrote.
func newTestRuntime(t *testing.T, capBits uint) (r *Runtime, lines *[]string, site uint32) {
	dir := t.TempDir()
	lines = &[]string{}
	r = NewRuntime(Config{
		Enabled: true, App: "svc", Root: dir, Out: filepath.Join(dir, "t.jsonl"),
		QuietMs: 3600000, CapBits: capBits, Detail: "spine", MinMs: 1000, Snapshot: "call",
	}, func(line string) { *lines = append(*lines, line) })
	r.mu.Lock()
	r.closeStartupLocked()
	r.mu.Unlock()
	glsSetInbound(0)
	glsSetCall(0)
	t.Cleanup(func() { glsSetCall(0) })
	return r, lines, r.RegisterSite("app.go", 10, "work")
}

func expectNothingHeld(t *testing.T, r *Runtime) {
	t.Helper()
	for _, s := range r.slots {
		if (s.args != "" && s.args != "[]") || s.fullArgs != "" || s.out != "" || s.fullOut != "" {
			t.Errorf("call %d still holds args %q %q, out %q %q", s.id, s.args, s.fullArgs, s.out, s.fullOut)
		}
	}
	if len(r.edgesOf) != 0 {
		t.Errorf("edges of %d calls are still held", len(r.edgesOf))
	}
}

func TestWrittenTraceIsReleased(t *testing.T) {
	long := strings.Repeat("v", 100)
	for _, paused := range []bool{false, true} {
		r, lines, site := newTestRuntime(t, 6)
		if paused {
			if err := os.WriteFile(r.cfg.Out+".control.json", []byte(`{"rules":[],"paused":["svc"]}`), 0o644); err != nil {
				t.Fatal(err)
			}
		}
		root := r.Enter(site, long)
		r.addEdgeToCall(root, &Edge{Kind: "http"})
		for _, v := range []string{"oldest", "between", "newest"} {
			r.Exit(r.Enter(site, v, long), v)
		}
		r.Exit(root, long)
		r.flush(root)
		expectNothingHeld(t, r)

		// What was written is not touched by the release.
		if paused {
			if len(*lines) != 0 {
				t.Fatalf("a paused app wrote %s", (*lines)[0])
			}
			continue
		}
		var rec TraceRecord
		if err := json.Unmarshal([]byte((*lines)[0]), &rec); err != nil {
			t.Fatal(err)
		}
		h := rec.Tree.Hidden[0]
		if rec.Tree.Full == nil || !strings.Contains(rec.Tree.Full.Out, long) || len(rec.Tree.Edges) != 1 || h.First.Ret != `"oldest"` || h.Last.Ret != `"newest"` {
			t.Errorf("values are missing from %s", (*lines)[0])
		}
	}
}

func TestCallOpenWhenItsTraceIsWritten(t *testing.T) {
	r, _, site := newTestRuntime(t, 6)
	root := r.Enter(site, "root")
	rs := r.roots[root]
	returns, panics := r.Enter(site, "a"), r.Enter(site, "b")
	r.flush(root)
	r.snapshotArgs(returns, rs, []any{"late"})
	r.Exit(returns, "late")
	r.ExitPanic(panics, "late")
	r.addEdgeToCall(root, &Edge{Kind: "http"})
	r.Exit(root, "late")
	expectNothingHeld(t, r)
	if r.stats.OrphanEdges != 1 {
		t.Errorf("expected 1 orphan edge, got %d", r.stats.OrphanEdges)
	}
}

func TestReusedSlotIsNotTouched(t *testing.T) {
	r, lines, site := newTestRuntime(t, 3)
	old := r.Enter(site, "old")
	rs := r.roots[old]
	r.addEdgeToCall(old, &Edge{Kind: "http"})
	glsSetCall(0)
	root := r.Enter(site, "root")
	for r.seq < old+r.cap {
		r.Enter(site, "new")
	}
	owner := &r.slots[old&r.mask]
	if len(r.edgesOf) != 0 {
		t.Error("the edges of an overwritten call are still held")
	}
	want := *owner
	if want.id != old+r.cap || want.args != `["new"]` {
		t.Fatalf("the slot was not reused: %+v", want)
	}
	r.snapshotArgs(old, rs, []any{"late"})
	r.Exit(old, "late")
	r.ExitPanic(old, "late")
	r.addEdgeToCall(old, &Edge{Kind: "http"})
	r.flush(old)
	if *owner != want || len(r.edgesOf) != 0 {
		t.Errorf("a late exit changed the new owner of its slot: %+v, was %+v", *owner, want)
	}
	r.flush(root)
	if len(*lines) != 1 || !strings.Contains((*lines)[0], `[\"new\"]`) || strings.Contains((*lines)[0], "late") {
		t.Errorf("unexpected trace: %q", *lines)
	}
}

func TestDetailRuleStoresFullValues(t *testing.T) {
	type pool struct {
		DSN  string
		Size int
	}
	shared := &pool{DSN: "postgres://db", Size: 10}
	long := strings.Repeat("v", 100)
	full := `{"rules":[{"detail":"full","remaining":1%s}]}`
	for _, c := range []struct {
		name, control string
		open, kept    bool
	}{
		{"no rule", "", false, false},
		{"any trace", strings.ReplaceAll(full, "%s", ""), true, true},
		{"this url", strings.ReplaceAll(full, "%s", `,"url":"/orders","app":"svc"`), true, true},
		{"another url", strings.ReplaceAll(full, "%s", `,"url":"/users"`), false, false},
		{"another app", strings.ReplaceAll(full, "%s", `,"app":"web"`), false, false},
		{"used up", `{"rules":[{"detail":"full","remaining":0}]}`, false, false},
		{"a function it calls", strings.ReplaceAll(full, "%s", `,"fn":"query"`), true, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			resetFirstShown(t)
			r, lines, site := newTestRuntime(t, 6)
			query := r.RegisterSite("app.go", 20, "query")
			record := func() TraceRecord {
				inb := r.beginInbound(Inbound{Method: "GET", URL: "/orders"})
				glsSetInbound(inb)
				defer glsSetInbound(0)
				root := r.Enter(site, shared)
				r.Exit(r.Enter(query, shared), long)
				r.Exit(root, shared)
				r.endInbound(inb, 200)
				r.flush(root)
				var rec TraceRecord
				if err := json.Unmarshal([]byte((*lines)[len(*lines)-1]), &rec); err != nil {
					t.Fatal(err)
				}
				return rec
			}
			record()
			path := r.cfg.Out + ".control.json"
			if c.control != "" {
				if err := os.WriteFile(path, []byte(c.control), 0o644); err != nil {
					t.Fatal(err)
				}
			}
			r.rules.mayApply(&Inbound{URL: "/orders"})
			if data, _ := os.ReadFile(path); string(data) != c.control {
				t.Fatalf("starting a trace changed the rules to %s", data)
			}
			rec := record()
			line := (*lines)[1]
			if open := !strings.Contains(line, longLivedTag); open != c.open {
				t.Errorf("long-lived objects open: %v, want %v, in %s", open, c.open, line)
			}
			if kept := len(rec.Tree.Children) == 1; kept != c.kept {
				t.Fatalf("query kept: %v, want %v", kept, c.kept)
			}
			if c.kept && (rec.Tree.Children[0].Full == nil || rec.Tree.Children[0].Full.Out != `"`+long+`"`) {
				t.Errorf("the quick call lost its full result: %s", line)
			}
			// The rule is used up, so the next trace closes them again.
			record()
			if !strings.Contains((*lines)[2], longLivedTag) {
				t.Errorf("long-lived objects are open without a rule: %s", (*lines)[2])
			}
		})
	}
}
