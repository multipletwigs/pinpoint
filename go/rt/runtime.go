package rt

import (
	"context"
	"encoding/json"
	"math"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	flagThrew      uint16 = 1 << 1
	flagDone       uint16 = 1 << 2
	flagHasEdge    uint16 = 1 << 4
	flagKeep       uint16 = 1 << 5
	flagHasHidden  uint16 = 1 << 6
	flagForce      uint16 = 1 << 7
	flagRootClosed uint16 = 1 << 13
)

const (
	startupQuiet = 1000 * time.Millisecond
	startupMax   = 5000 * time.Millisecond
	holdMax      = 10000 * time.Millisecond
	insideMax    = 5
)

type callSlot struct {
	id          uint64
	site        uint32
	parent      uint64
	root        uint64
	prevCall    uint64
	prevInTrace uint64
	t0          float64
	t1          float64
	flags       uint16
	args        string
	fullArgs    string
	out         string
	fullOut     string
	hidden      int
}

type rootState struct {
	root        uint64
	wall        time.Time
	inbound     *Inbound
	status      *int
	tail        uint64
	pending     int
	held        bool
	timer       *time.Timer
	quietAt     float64
	hasQuietAt  bool
	flushed     bool
	inboundID   uint64
	openAll     bool // a detail rule may apply: store full values, without closing long-lived objects
}

type inboundHandle struct {
	id     uint64
	info   Inbound
	root   uint64
	done   bool
	status int
	hasSt  bool
	timer  *time.Timer
}

// Runtime records Go function calls into a fixed-size ring buffer and emits
// Pinpoint-compatible JSONL traces and .meta.json files.
type Runtime struct {
	cfg      Config
	startMon time.Time

	mu          sync.Mutex
	sites       []Site
	siteFiles   map[string]bool
	stats       TraceStats
	cap         uint64
	mask        uint64
	slots       []callSlot
	seq         uint64
	roots       map[uint64]*rootState
	edgesOf     map[uint64][]*Edge
	inbounds    map[uint64]*inboundHandle
	inboundSeq  uint64
	startupOpen bool
	startupRoot uint64
	startupTmr  *time.Timer
	metaTimer   *time.Timer
	rules       *ruleSource
	emit        func(line string)
	writeMetaFn func()
	outMu       sync.Mutex
	flushOnce   sync.Once
}

var (
	globalMu sync.RWMutex
	globalRT *Runtime
)

func init() {
	if os.Getenv("PINPOINT_GO_NO_AUTO") == "1" {
		return
	}
	cfg := readConfig()
	if !cfg.Enabled {
		return
	}
	r := NewRuntime(cfg, nil)
	globalMu.Lock()
	globalRT = r
	globalMu.Unlock()

	registerRuntimeExit(func() {
		r.FlushAll()
	})
	installSignalFlush(r)
}

func installSignalFlush(r *Runtime) {
	// Flush on SIGINT/SIGTERM/SIGHUP if no user handler overrides it;
	// keep signal handling lightweight and non-intrusive.
	ch := make(chan os.Signal, 1)
	signal.Notify(ch, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	go func() {
		sig, ok := <-ch
		if !ok {
			return
		}
		r.FlushAll()
		signal.Reset(sig)
		if p, err := os.FindProcess(os.Getpid()); err == nil {
			_ = p.Signal(sig)
		}
	}()
}

func getRuntime() *Runtime {
	globalMu.RLock()
	r := globalRT
	globalMu.RUnlock()
	return r
}

// NewRuntime creates a Runtime. If emit is nil, traces are appended to cfg.Out.
func NewRuntime(cfg Config, emit func(line string)) *Runtime {
	capN := uint64(1) << cfg.CapBits
	r := &Runtime{
		cfg:       cfg,
		startMon:  time.Now(),
		sites:     []Site{{File: "", Line: 0, Name: "startup"}, {File: "", Line: 0, Name: "request"}},
		siteFiles: map[string]bool{},
		stats: TraceStats{
			Skipped: map[string]int{},
		},
		cap:         capN,
		mask:        capN - 1,
		slots:       make([]callSlot, capN),
		roots:       map[uint64]*rootState{},
		edgesOf:     map[uint64][]*Edge{},
		inbounds:    map[uint64]*inboundHandle{},
		startupOpen: true,
		rules:       newRuleSource(cfg.Out, cfg.App),
	}
	if emit != nil {
		r.emit = emit
	} else {
		_ = os.MkdirAll(filepath.Dir(cfg.Out), 0o755)
		r.emit = func(line string) {
			r.outMu.Lock()
			f, err := os.OpenFile(cfg.Out, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o644)
			if err == nil {
				_, _ = f.WriteString(line + "\n")
				_ = f.Close()
			}
			r.outMu.Unlock()
			r.scheduleMeta()
		}
	}
	r.writeMetaFn = func() {
		r.writeMeta()
	}
	// Close startup after startupMax even if process stays busy.
	time.AfterFunc(startupMax, func() {
		r.mu.Lock()
		r.closeStartupLocked()
		r.mu.Unlock()
	})
	return r
}

func (r *Runtime) nowMs() float64 {
	return float64(time.Since(r.startMon).Nanoseconds()) / 1e6
}

func roundMs(v float64) float64 {
	return math.Round(v*100) / 100
}

func itoa(n int) string {
	return strconv.Itoa(n)
}

// RegSite registers an instrumented function site at package init time.
func RegSite(file string, line int, name string) uint32 {
	r := getRuntime()
	if r == nil {
		return 0
	}
	return r.RegisterSite(file, line, name)
}

func (r *Runtime) RegisterSite(file string, line int, name string) uint32 {
	if r.cfg.skips(file) {
		return skippedSite
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	rel := file
	if r.cfg.Root != "" && filepath.IsAbs(file) {
		if rp, err := filepath.Rel(r.cfg.Root, file); err == nil && !isParentRel(rp) {
			rel = filepath.ToSlash(rp)
		}
	}
	if !r.siteFiles[rel] {
		r.siteFiles[rel] = true
		r.stats.Files++
	}
	r.stats.Wrapped++
	id := uint32(len(r.sites))
	r.sites = append(r.sites, Site{File: rel, Line: line, Name: name})
	return id
}

func isParentRel(p string) bool {
	return p == ".." || len(p) >= 3 && p[:3] == ".."+string(filepath.Separator)
}

// En records entry into an instrumented function and returns its call ID.
func En(site uint32, args ...any) uint64 {
	if site == skippedSite {
		return 0
	}
	r := getRuntime()
	if r == nil {
		return 0
	}
	return r.Enter(site, args...)
}

// Ex records normal return (or returned error) from an instrumented function.
func Ex(id uint64, results ...any) {
	if id == 0 {
		return
	}
	r := getRuntime()
	if r == nil {
		return
	}
	r.Exit(id, results...)
}

// ExPanic marks an instrumented function as having unwound via panic/Goexit.
func ExPanic(id uint64, panicVal any) {
	if id == 0 {
		return
	}
	r := getRuntime()
	if r == nil {
		return
	}
	r.ExitPanic(id, panicVal)
}

// FlushAll writes every open/unflushed trace to disk. Called on main return, os.Exit, and signals.
func FlushAll() {
	if r := getRuntime(); r != nil {
		r.FlushAll()
	}
}

func (r *Runtime) Enter(site uint32, args ...any) uint64 {
	if !glsEnterRec() {
		return 0
	}
	defer glsExitRec()

	prevCall := glsGetCall()
	inboundID := glsGetInbound()

	// Check if a context.Context argument carries a parent call or inbound handle (worker-pool linking).
	var ctxCall uint64
	var ctxInbound uint64
	if len(args) > 0 {
		if ctx, ok := args[0].(context.Context); ok && ctx != nil {
			ctxCall = callFromContext(ctx)
			if id, ok := ctx.Value(inboundCtxKey{}).(uint64); ok {
				ctxInbound = id
			}
		}
	}

	// Plain values are described before the lock and stored as the slot is set up. Others need a
	// second turn: describing them can run the app's code, and depends on the trace they are in.
	short := "[]"
	if isPlain(args) {
		short = PreviewArgsShort(args)
		args = nil
	}

	r.mu.Lock()
	now := r.nowMs()
	var parent uint64
	var root uint64

	// 1. Check active parent call from GLS (same goroutine or inherited via newproc1).
	// If this goroutine only holds a startup parent (e.g., a long-lived worker loop spawned at startup)
	// and received an active HTTP request context, prefer the explicit request context!
	if prevCall != 0 && r.seq-prevCall < r.cap {
		ps := &r.slots[prevCall&r.mask]
		if ps.id == prevCall {
			if rs, ok := r.roots[ps.root]; ok && !rs.flushed {
				if !(ps.root == r.startupRoot && (ctxInbound != 0 || ctxCall != 0)) {
					parent = prevCall
					root = ps.root
				}
			}
		}
	}

	// 2. Fallback: context.Context carried across channel to a worker goroutine.
	if root == 0 && ctxCall != 0 && r.seq-ctxCall < r.cap {
		ps := &r.slots[ctxCall&r.mask]
		if ps.id == ctxCall {
			if rs, ok := r.roots[ps.root]; ok && !rs.flushed {
				parent = ctxCall
				root = ps.root
			}
		}
	}

	// 3. Check active inbound HTTP request (either from GLS or context).
	if root == 0 {
		inbID := inboundID
		if inbID == 0 {
			inbID = ctxInbound
		}
		if inbID != 0 {
			if ih, ok := r.inbounds[inbID]; ok {
				if ih.root != 0 {
					if rs, ok := r.roots[ih.root]; ok && !rs.flushed {
						parent = ih.root
						root = ih.root
					}
				} else if !ih.done {
					// First call inside this HTTP request becomes its root!
					id := r.allocIDLocked()
					ih.root = id
					rs := &rootState{
						root:      id,
						wall:      time.Now(),
						inbound:   &ih.info,
						held:      true,
						inboundID: inbID,
						openAll:   r.openAllLocked(&ih.info),
					}
					r.roots[id] = rs
					r.stats.Roots++
					r.initSlotLocked(id, site, 0, id, prevCall, now, short, rs)
					r.mu.Unlock()
					r.snapshotArgs(id, rs, args)
					glsSetCall(id)
					return id
				}
			}
		}
	}

	// 4. Startup trace: gather top-level calls during process startup.
	if root == 0 && r.startupOpen {
		if r.startupRoot == 0 {
			r.openStartupLocked(now)
		}
		parent = r.startupRoot
		root = r.startupRoot
		if r.startupTmr != nil {
			r.startupTmr.Reset(startupQuiet)
		}
	}

	id := r.allocIDLocked()
	var rs *rootState
	if root == 0 {
		// New background trace root (e.g., ticker, goroutine after parent flushed).
		root = id
		if prevCall != 0 {
			r.stats.Late++
		}
		rs = &rootState{
			root:    id,
			wall:    time.Now(),
			openAll: r.openAllLocked(nil),
		}
		r.roots[id] = rs
		r.stats.Roots++
	} else {
		rs = r.roots[root]
	}

	r.initSlotLocked(id, site, parent, root, prevCall, now, short, rs)
	r.mu.Unlock()

	r.snapshotArgs(id, rs, args)
	glsSetCall(id)
	return id
}

func (r *Runtime) openAllLocked(inbound *Inbound) bool {
	return r.cfg.Detail == "full" || r.rules.mayApply(inbound)
}

// previewTrace is the trace that full values of rs are described for: 0 opens long-lived objects.
func (rs *rootState) previewTrace() uint64 {
	if rs.openAll {
		return 0
	}
	return rs.root
}

func (r *Runtime) snapshotArgs(id uint64, rs *rootState, args []any) {
	if len(args) == 0 {
		return
	}
	short := PreviewArgsShort(args)
	var full string
	if r.cfg.Snapshot != "shallow" {
		full = PreviewArgsFull(args, rs.previewTrace())
	}
	r.mu.Lock()
	s := &r.slots[id&r.mask]
	if s.id == id && !rs.flushed {
		s.args = short
		if full != "" && full != short {
			s.fullArgs = full
		}
	}
	r.mu.Unlock()
}

func (r *Runtime) Exit(id uint64, results ...any) {
	if !glsEnterRec() {
		return
	}
	defer glsExitRec()

	now := r.nowMs()

	// Determine if any result (conventionally the last one) is a non-nil error.
	var errVal error
	hasErr := false
	if len(results) > 0 {
		if err, ok := results[len(results)-1].(error); ok && err != nil {
			errVal = err
			hasErr = true
		}
	}

	// Drop trailing nil error from display if it's `(val, nil)` — cleaner for Go!
	display := results
	if len(results) > 1 && results[len(results)-1] == nil {
		display = results[:len(results)-1]
	}
	describe := func(one func(any) string, list func([]any) string) string {
		switch len(display) {
		case 0:
			return ""
		case 1:
			return one(display[0])
		}
		return list(display)
	}

	var shortOut, fullOut string
	plain := !hasErr && isPlain(display)
	if plain {
		shortOut = describe(PreviewShort, PreviewArgsShort)
	}

	var root uint64
	var trace uint64
	var prevCall uint64
	var dur float64
	var wantFull bool

	r.mu.Lock()
	s := &r.slots[id&r.mask]
	if s.id != id {
		r.mu.Unlock()
		return
	}
	prevCall = s.prevCall
	root = s.root
	s.t1 = now
	s.flags |= flagDone
	dur = now - s.t0
	if hasErr {
		s.flags |= flagThrew
	}
	wantFull = hasErr || dur >= r.cfg.MinMs || (s.flags&(flagHasEdge|flagKeep)) != 0 || id == root
	rs := r.roots[root]
	if rs != nil {
		wantFull = wantFull || rs.openAll
		trace = rs.previewTrace()
	}
	if plain {
		if rs != nil {
			s.out = shortOut
		}
		r.finishCallLocked(root, now)
		r.mu.Unlock()
		glsSetCall(prevCall)
		return
	}
	r.mu.Unlock()

	// Snapshot return value / error outside the runtime lock (safe against concurrent mutations).
	if hasErr {
		shortOut = safeErrorString(errVal)
	} else {
		shortOut = describe(PreviewShort, PreviewArgsShort)
		if wantFull && r.cfg.Snapshot != "shallow" {
			fullOut = describe(
				func(v any) string { return PreviewFull(v, trace) },
				func(list []any) string { return PreviewArgsFull(list, trace) },
			)
		}
	}

	glsSetCall(prevCall)

	r.mu.Lock()
	s = &r.slots[id&r.mask]
	if s.id == id && rs != nil && !rs.flushed {
		s.out = shortOut
		if fullOut != "" && fullOut != shortOut {
			s.fullOut = fullOut
		}
	}
	r.finishCallLocked(root, now)
	r.mu.Unlock()
}

func (r *Runtime) ExitPanic(id uint64, panicVal any) {
	if !glsEnterRec() {
		return
	}
	defer glsExitRec()

	now := r.nowMs()
	errText := "panic"
	if panicVal != nil {
		errText = "panic: " + PreviewShort(panicVal)
	}

	r.mu.Lock()
	s := &r.slots[id&r.mask]
	if s.id != id {
		r.mu.Unlock()
		return
	}
	prevCall := s.prevCall
	root := s.root
	s.t1 = now
	s.flags |= flagDone | flagThrew
	if r.roots[root] != nil {
		s.out = errText
	}
	r.finishCallLocked(root, now)
	r.mu.Unlock()

	glsSetCall(prevCall)
}

func (r *Runtime) allocIDLocked() uint64 {
	r.seq++
	if s := &r.slots[r.seq&r.mask]; (s.flags & flagHasEdge) != 0 {
		// The ring wrapped: the call that had this slot is lost, and its edges with it.
		delete(r.edgesOf, s.id)
	}
	return r.seq
}

func (r *Runtime) initSlotLocked(id uint64, site uint32, parent, root, prevCall uint64, now float64, args string, rs *rootState) {
	slot := &r.slots[id&r.mask]
	*slot = callSlot{
		id:          id,
		site:        site,
		parent:      parent,
		root:        root,
		prevCall:    prevCall,
		prevInTrace: rs.tail,
		t0:          now,
		args:        args,
	}
	rs.tail = id
	rs.pending++
	if rs.timer != nil {
		rs.timer.Stop()
		rs.timer = nil
	}
	rs.hasQuietAt = false
}

func (r *Runtime) finishCallLocked(root uint64, now float64) {
	rs, ok := r.roots[root]
	if !ok || rs.flushed {
		return
	}
	rs.pending--
	if rs.pending <= 0 {
		rs.pending = 0
		rs.quietAt = now
		rs.hasQuietAt = true
		if !rs.held && root != r.startupRoot {
			r.scheduleFlushLocked(rs)
		}
	}
}

func (r *Runtime) openStartupLocked(now float64) {
	id := r.allocIDLocked()
	r.startupRoot = id
	rs := &rootState{
		root:    id,
		wall:    time.Now(),
		openAll: r.openAllLocked(nil),
	}
	r.roots[id] = rs
	r.stats.Roots++
	slot := &r.slots[id&r.mask]
	*slot = callSlot{
		id:   id,
		site: 0, // "startup"
		root: id,
		t0:   now,
		args: "[]",
	}
	rs.tail = id
	r.startupTmr = time.AfterFunc(startupQuiet, func() {
		r.mu.Lock()
		r.closeStartupLocked()
		r.mu.Unlock()
	})
}

func (r *Runtime) closeStartupLocked() {
	if !r.startupOpen {
		return
	}
	r.startupOpen = false
	if r.startupTmr != nil {
		r.startupTmr.Stop()
		r.startupTmr = nil
	}
	if r.startupRoot == 0 {
		return
	}
	rs, ok := r.roots[r.startupRoot]
	if !ok || rs.flushed {
		return
	}
	s := &r.slots[r.startupRoot&r.mask]
	if s.id == r.startupRoot {
		s.flags |= flagDone | flagRootClosed
	}
	if rs.pending <= 0 {
		r.scheduleFlushLocked(rs)
	}
}

func (r *Runtime) beginInbound(info Inbound) uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.closeStartupLocked()
	r.inboundSeq++
	id := r.inboundSeq
	ih := &inboundHandle{id: id, info: info}
	r.inbounds[id] = ih
	ih.timer = time.AfterFunc(holdMax, func() {
		r.releaseInboundHold(id)
	})
	return id
}

func (r *Runtime) releaseInboundHold(id uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	ih, ok := r.inbounds[id]
	if !ok || ih.root == 0 {
		return
	}
	if rs, ok := r.roots[ih.root]; ok && !rs.flushed {
		rs.held = false
		if rs.pending <= 0 {
			r.scheduleFlushLocked(rs)
		}
	}
}

func (r *Runtime) endInbound(id uint64, status int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	ih, ok := r.inbounds[id]
	if !ok || ih.done {
		return
	}
	ih.done = true
	ih.status = status
	ih.hasSt = true
	if ih.timer != nil {
		ih.timer.Stop()
		ih.timer = nil
	}
	delete(r.inbounds, id)
	if ih.root == 0 {
		return
	}
	rs, ok := r.roots[ih.root]
	if !ok || rs.flushed {
		return
	}
	st := status
	rs.status = &st
	rs.held = false
	s := &r.slots[ih.root&r.mask]
	if s.id == ih.root {
		s.flags |= flagRootClosed
	}
	if rs.pending <= 0 {
		r.scheduleFlushLocked(rs)
	}
}

func (r *Runtime) addEdgeToCall(callID uint64, edge *Edge) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if callID == 0 || r.seq-callID >= r.cap {
		r.stats.OrphanEdges++
		return
	}
	s := &r.slots[callID&r.mask]
	if s.id != callID || r.roots[s.root] == nil {
		r.stats.OrphanEdges++
		return
	}
	s.flags |= flagHasEdge
	r.edgesOf[callID] = append(r.edgesOf[callID], edge)
}

func (r *Runtime) scheduleFlushLocked(rs *rootState) {
	if rs.flushed {
		return
	}
	if rs.timer != nil {
		rs.timer.Stop()
	}
	root := rs.root
	rs.timer = time.AfterFunc(time.Duration(r.cfg.QuietMs)*time.Millisecond, func() {
		r.flush(root)
	})
}

func (r *Runtime) FlushAll() {
	r.mu.Lock()
	r.closeStartupLocked()
	var roots []uint64
	for id, rs := range r.roots {
		if !rs.flushed {
			roots = append(roots, id)
		}
	}
	sort.Slice(roots, func(i, j int) bool { return roots[i] < roots[j] })
	r.mu.Unlock()

	for _, id := range roots {
		r.flush(id)
	}
	r.writeMeta()
}

func (r *Runtime) flush(root uint64) {
	if !glsEnterRec() {
		return
	}
	defer glsExitRec()

	start := r.nowMs()
	r.mu.Lock()
	rec := r.buildLocked(root)
	if rec != nil {
		elapsed := roundMs(r.nowMs() - start)
		if elapsed > r.stats.FlushMsMax {
			r.stats.FlushMsMax = elapsed
		}
	}
	r.mu.Unlock()

	if rec == nil {
		return
	}
	data, err := json.Marshal(rec)
	if err != nil {
		return
	}
	r.emit(string(data))
}

func (r *Runtime) callsNamedLocked(root uint64, rs *rootState, wanted string) bool {
	for id := rs.tail; id != 0; {
		s := &r.slots[id&r.mask]
		if s.id != id {
			break
		}
		if int(s.site) < len(r.sites) && siteMatches(r.sites[s.site], wanted) {
			return true
		}
		id = s.prevInTrace
	}
	return false
}

func (r *Runtime) forceUnderLocked(root uint64, rs *rootState, wanted string) {
	var ids []uint64
	for id := rs.tail; id != 0; {
		s := &r.slots[id&r.mask]
		if s.id != id {
			break
		}
		ids = append(ids, id)
		id = s.prevInTrace
	}
	for i := len(ids) - 1; i >= 0; i-- {
		id := ids[i]
		s := &r.slots[id&r.mask]
		matched := int(s.site) < len(r.sites) && siteMatches(r.sites[s.site], wanted)
		parentForced := id != root && s.parent != 0 && (r.slots[s.parent&r.mask].flags&flagForce) != 0
		if matched || parentForced {
			s.flags |= flagForce
		}
	}
}

// releaseLocked drops the values and edges held by the slots of a finished trace. A call still
// open must not store its own afterwards: see where Enter and Exit check that it is not flushed.
func (r *Runtime) releaseLocked(rs *rootState) {
	for id := rs.tail; id != 0; {
		s := &r.slots[id&r.mask]
		if s.id != id {
			break
		}
		s.args, s.fullArgs, s.out, s.fullOut = "", "", "", ""
		if (s.flags & flagHasEdge) != 0 {
			delete(r.edgesOf, id)
		}
		id = s.prevInTrace
	}
}

type hiddenRun struct {
	parent      uint64
	site        uint32
	calls       int
	ms          float64
	oldestArgs  string
	oldestOut   string
	newestArgs  string
	newestOut   string
}

func (r *Runtime) buildLocked(root uint64) *TraceRecord {
	rs, ok := r.roots[root]
	if !ok || rs.flushed {
		return nil
	}
	rs.flushed = true
	delete(r.roots, root)
	defer r.releaseLocked(rs)
	if rs.timer != nil {
		rs.timer.Stop()
		rs.timer = nil
	}
	if r.seq-root >= r.cap {
		r.stats.Overwritten++
		return nil
	}
	rootSlot := &r.slots[root&r.mask]
	if rootSlot.id != root {
		r.stats.Overwritten++
		return nil
	}
	// If startup trace recorded zero calls under it, skip writing an empty startup trace.
	if root == r.startupRoot && rs.tail == root {
		return nil
	}

	rule, paused := r.rules.check(rs.inbound, func(fn string) bool {
		return r.callsNamedLocked(root, rs, fn)
	})
	if paused {
		return nil
	}

	keepMs := r.cfg.MinMs
	if r.cfg.Detail == "full" {
		keepMs = math.Inf(-1)
	}
	var detailLabel string
	if rule != nil {
		if rule.MinMs != nil {
			keepMs = *rule.MinMs
			detailLabel = "min:" + strconv.FormatFloat(keepMs, 'g', -1, 64) + "ms"
		} else if rule.Detail == "spine" {
			keepMs = r.cfg.MinMs
		}
		if rule.Fn != "" {
			r.forceUnderLocked(root, rs, rule.Fn)
			detailLabel = "full:" + rule.Fn
		} else if rule.Detail == "full" {
			keepMs = math.Inf(-1)
			detailLabel = "full"
		}
	}

	base := rootSlot.t0
	end := r.nowMs()
	if rs.pending == 0 && rs.hasQuietAt {
		end = rs.quietAt
	}
	if root == r.startupRoot {
		// The startup root is not a call: it lasts as long as what is under it, without the
		// quiet wait that closed it.
		rootSlot.t1 = end
	}

	nodes := map[uint64]*TraceNode{}
	var keptOrder []uint64
	var runs []hiddenRun

	calls := 0
	var runParent uint64
	var runSite uint32
	runCalls := 0
	runMs := 0.0
	var runOldest uint64
	var newestArgs, newestOut string

	flushRun := func() {
		if runCalls == 0 {
			return
		}
		ps := &r.slots[runParent&r.mask]
		if ps.id == runParent {
			ps.hidden += runCalls
			ps.flags |= flagHasHidden
		}
		oslot := &r.slots[runOldest&r.mask]
		runs = append(runs, hiddenRun{
			parent:     runParent,
			site:       runSite,
			calls:      runCalls,
			ms:         runMs,
			oldestArgs: oslot.args,
			oldestOut:  oslot.out,
			newestArgs: newestArgs,
			newestOut:  newestOut,
		})
		runCalls = 0
	}

	for id := rs.tail; id != 0; {
		s := &r.slots[id&r.mask]
		if s.id != id {
			break
		}
		if id == runParent && runCalls > 0 {
			flushRun()
		}
		flags := s.flags
		dur := s.t1 - s.t0
		parentID := s.parent
		calls++

		hideable := (flags&(flagKeep|flagThrew|flagHasEdge|flagDone|flagForce)) == flagDone && dur < keepMs && id != root
		if hideable {
			if (flags & flagHasHidden) != 0 {
				ps := &r.slots[parentID&r.mask]
				if ps.id == parentID {
					ps.hidden += s.hidden
					ps.flags |= flagHasHidden
				}
			}
			if parentID != runParent || s.site != runSite || runCalls == 0 {
				flushRun()
				runParent = parentID
				runSite = s.site
				runCalls = 0
				runMs = 0
				newestArgs = s.args
				newestOut = s.out
			}
			runCalls++
			runMs += dur
			runOldest = id
		} else {
			flushRun()
			node := r.makeKeptNodeLocked(s, root, base, end)
			nodes[id] = node
			keptOrder = append(keptOrder, id)
		}
		id = s.prevInTrace
	}
	flushRun()

	tree := nodes[root]
	if tree == nil {
		return nil
	}

	// Link children in call order (keptOrder is newest-first).
	for i := len(keptOrder) - 1; i >= 0; i-- {
		id := keptOrder[i]
		if id == root {
			continue
		}
		s := &r.slots[id&r.mask]
		if parentNode := nodes[s.parent]; parentNode != nil {
			parentNode.Children = append(parentNode.Children, nodes[id])
		}
	}

	// Attach hidden runs (oldest-first) to kept parents, or tally into hiddenInside on nearest kept ancestor.
	groups := map[*TraceNode]map[uint32]*Hidden{}
	inside := map[*TraceNode]map[uint32]*Inside{}
	above := map[uint64]*TraceNode{}

	for i := len(runs) - 1; i >= 0; i-- {
		run := runs[i]
		parentNode := nodes[run.parent]
		if parentNode == nil {
			owner := above[run.parent]
			if owner == nil {
				cur := run.parent
				for cur != 0 {
					if n := nodes[cur]; n != nil {
						owner = n
						break
					}
					cs := &r.slots[cur&r.mask]
					if cs.id != cur {
						break
					}
					cur = cs.parent
				}
				if owner == nil {
					owner = tree
				}
				above[run.parent] = owner
			}
			bySite := inside[owner]
			if bySite == nil {
				bySite = map[uint32]*Inside{}
				inside[owner] = bySite
			}
			if t := bySite[run.site]; t != nil {
				t.Calls += run.calls
			} else if int(run.site) < len(r.sites) {
				bySite[run.site] = &Inside{Fn: r.sites[run.site], Calls: run.calls}
			}
			continue
		}

		bySite := groups[parentNode]
		if bySite == nil {
			bySite = map[uint32]*Hidden{}
			groups[parentNode] = bySite
		}
		newest := Sample{Args: run.newestArgs, Ret: run.newestOut}
		if g := bySite[run.site]; g != nil {
			g.Calls += run.calls
			g.Ms += run.ms
			g.Last = &newest
		} else if int(run.site) < len(r.sites) {
			h := &Hidden{
				Fn:    r.sites[run.site],
				Calls: run.calls,
				Ms:    run.ms,
				First: Sample{Args: run.oldestArgs, Ret: run.oldestOut},
			}
			if run.calls > 1 {
				h.Last = &newest
			}
			bySite[run.site] = h
			parentNode.Hidden = append(parentNode.Hidden, h)
		}
	}

	for _, bySite := range groups {
		for _, g := range bySite {
			g.Ms = roundMs(g.Ms)
		}
	}
	for node, bySite := range inside {
		list := make([]Inside, 0, len(bySite))
		for _, in := range bySite {
			list = append(list, *in)
		}
		sort.Slice(list, func(i, j int) bool { return list[i].Calls > list[j].Calls })
		if len(list) > insideMax {
			list = list[:insideMax]
		}
		node.HiddenInside = list
	}

	last := 0.0
	cut := 0
	for _, node := range nodes {
		if endT := node.T + node.Dur; endT > last {
			last = endT
		}
		for _, e := range node.Edges {
			if strings.HasSuffix(e.ReqBody, "…") {
				cut++
			}
			if strings.HasSuffix(e.ResBody, "…") {
				cut++
			}
		}
	}

	return &TraceRecord{
		Wall:    rs.wall.UTC().Format(time.RFC3339Nano),
		App:     r.cfg.App,
		Startup: root == r.startupRoot,
		Inbound: rs.inbound,
		Status:  rs.status,
		Calls:   calls,
		Kept:    len(nodes),
		Detail:  detailLabel,
		Ms:      roundMs(last),
		Cut:     cut,
		Name:    traceName(tree),
		Tree:    tree,
	}
}

func (r *Runtime) makeKeptNodeLocked(s *callSlot, root uint64, base, end float64) *TraceNode {
	var site Site
	if int(s.site) < len(r.sites) {
		site = r.sites[s.site]
	}
	endT := end
	if (s.flags & flagDone) != 0 {
		endT = s.t1
	}
	node := &TraceNode{
		Fn:       site,
		T:        roundMs(s.t0 - base),
		Dur:      roundMs(endT - s.t0),
		Args:     s.args,
		Open:     (s.flags & flagDone) == 0,
		Children: []*TraceNode{},
	}
	if (s.flags & flagThrew) != 0 {
		e := s.out
		node.Err = &e
	} else if s.out != "" {
		v := s.out
		node.Ret = &v
	}
	if s.fullArgs != "" || s.fullOut != "" {
		node.Full = &FullPreview{Args: s.fullArgs, Out: s.fullOut}
	}
	if (s.flags & flagHasEdge) != 0 {
		if list := r.edgesOf[s.id]; len(list) > 0 {
			edges := make([]Edge, len(list))
			for i, e := range list {
				cp := *e
				cp.T0 = roundMs(e.T0 - base)
				if e.THeaders != nil {
					v := roundMs(*e.THeaders - base)
					cp.THeaders = &v
				}
				if e.TEnd != nil {
					v := roundMs(*e.TEnd - base)
					cp.TEnd = &v
				}
				edges[i] = cp
			}
			node.Edges = edges
			delete(r.edgesOf, s.id)
		}
	}
	if (s.flags & flagHasHidden) != 0 {
		node.HiddenCalls = s.hidden
	}
	if s.id != root && s.parent != 0 {
		ps := &r.slots[s.parent&r.mask]
		if ps.id == s.parent {
			if s.parent != r.startupRoot && (ps.flags&flagDone) != 0 && s.t0 >= ps.t1 {
				node.Late = true
			}
			ps.flags |= flagKeep
		}
	}
	return node
}

func traceName(tree *TraceNode) string {
	node := tree
	start := node
	for len(node.Fn.Name) >= 3 && node.Fn.Name[len(node.Fn.Name)-3:] == "→" {
		if len(node.Children) == 1 && len(node.Hidden) == 0 {
			node = node.Children[0]
		} else if len(node.Children) == 0 && len(node.Hidden) == 1 {
			return node.Hidden[0].Fn.Name
		} else {
			break
		}
	}
	if len(node.Fn.Name) >= 3 && node.Fn.Name[len(node.Fn.Name)-3:] == "→" {
		return start.Fn.Name
	}
	return node.Fn.Name
}

func (r *Runtime) scheduleMeta() {
	r.mu.Lock()
	if r.metaTimer == nil {
		r.metaTimer = time.AfterFunc(500*time.Millisecond, func() {
			r.writeMeta()
		})
	}
	r.mu.Unlock()
}

func (r *Runtime) writeMeta() {
	if r.cfg.Out == "" {
		return
	}
	r.mu.Lock()
	if r.metaTimer != nil {
		r.metaTimer.Stop()
		r.metaTimer = nil
	}
	stats := r.stats
	stats.Calls = int(r.seq)
	sites := append([]Site(nil), r.sites...)
	r.mu.Unlock()
	if stats.Files == 0 {
		return
	}

	meta := TraceMeta{Stats: stats, Sites: sites}
	data, err := json.MarshalIndent(meta, "", " ")
	if err != nil {
		return
	}
	// Written and then renamed, so a reader never sees half a file.
	file := metaPath(r.cfg.Out, r.cfg.App)
	tmp := file + "." + strconv.Itoa(os.Getpid()) + ".tmp"
	r.outMu.Lock()
	if os.WriteFile(tmp, data, 0o644) == nil {
		_ = os.Rename(tmp, file)
	}
	r.outMu.Unlock()
}

// metaPath gives each app a file of its own, so apps that share a trace file do not write over
// each other. packages/pinpoint/src/meta.ts names it the same way, and says why.
func metaPath(out, app string) string {
	if app == "" {
		return out + ".meta.json"
	}
	return out + "." + strings.Map(func(c rune) rune {
		if c == '-' || c == '_' || (c >= '0' && c <= '9') || (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') {
			return c
		}
		return '_'
	}, app) + ".meta.json"
}
