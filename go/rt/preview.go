package rt

import (
	"context"
	"fmt"
	"reflect"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"
	"unsafe"
	"weak"
)

const (
	longLivedTag = " [long-lived]"
	fullDepth    = 8
	fullChars    = 20000
	sweepMin     = 4096
)

type previewLimits struct {
	strLen int
	items  int
	keys   int
	inside bool
	left   int
	seen   map[uintptr]bool
	trace  uint64
	within int
}

var (
	shortLimits = previewLimits{strLen: 80, items: 4, keys: 6, inside: false, left: 1 << 20}
	fullLimits  = previewLimits{strLen: 4000, items: 100, keys: 100, inside: true, left: fullChars}

	// firstShown tracks the first trace ID in which a heap pointer was shown,
	// using Go 1.24 weak.Pointer so we never retain objects or collide on reused addresses.
	longLivedMu sync.Mutex
	firstShown  = map[weak.Pointer[byte]]uint64{}
	// sweepAt is the size at which firstShown next drops collected objects. It is twice what the last
	// sweep kept, so that a new object does not cost a walk over the whole map while many are alive.
	sweepAt = sweepMin

	// opaqueTypeCache caches whether a struct type contains synchronization primitives
	// (sync.Mutex, sync.RWMutex, sync.Map, atomic.*, etc.) and must never be walked concurrently.
	opaqueTypeCache sync.Map // reflect.Type -> bool
)

var (
	errorType   = reflect.TypeOf((*error)(nil)).Elem()
	contextType = reflect.TypeOf((*context.Context)(nil)).Elem()
	timeType    = reflect.TypeOf(time.Time{})
	durType     = reflect.TypeOf(time.Duration(0))
)

func isOpaqueSyncType(t reflect.Type) bool {
	if t == nil {
		return false
	}
	if v, ok := opaqueTypeCache.Load(t); ok {
		return v.(bool)
	}
	// Mark false first to break recursive struct definitions safely.
	opaqueTypeCache.Store(t, false)
	res := computeOpaqueSyncType(t, map[reflect.Type]bool{})
	opaqueTypeCache.Store(t, res)
	return res
}

func computeOpaqueSyncType(t reflect.Type, visiting map[reflect.Type]bool) bool {
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	if t.Kind() != reflect.Struct {
		return false
	}
	if visiting[t] {
		return false
	}
	visiting[t] = true

	pkg := t.PkgPath()
	name := t.Name()
	if pkg == "sync" || pkg == "sync/atomic" {
		return true
	}
	if pkg == "net/http" && (name == "Request" || name == "Response" || name == "Server" || name == "Client" || name == "Transport" || name == "ServeMux" || strings.HasPrefix(name, "pinpointRW")) {
		return true
	}
	if pkg == "database/sql" && (name == "DB" || name == "Tx" || name == "Stmt" || name == "Rows") {
		return true
	}
	if pkg == "os" && name == "File" {
		return true
	}
	if pkg == "context" {
		return true
	}

	// If a struct directly embeds or holds a sync/atomic field, its other fields (like maps)
	// may be lock-protected and unsafe to inspect without holding its lock.
	for i := 0; i < t.NumField(); i++ {
		ft := t.Field(i).Type
		if ft.Kind() == reflect.Struct {
			fp := ft.PkgPath()
			if fp == "sync" || fp == "sync/atomic" {
				return true
			}
			if computeOpaqueSyncType(ft, visiting) {
				return true
			}
		} else if ft.Kind() == reflect.Pointer && ft.Elem().Kind() == reflect.Struct {
			fp := ft.Elem().PkgPath()
			if fp == "sync" || fp == "sync/atomic" {
				return true
			}
		}
	}
	return false
}

func checkLongLived(ptr unsafe.Pointer, traceID uint64) bool {
	if ptr == nil || traceID == 0 {
		return false
	}
	wp := weak.Make((*byte)(ptr))
	longLivedMu.Lock()
	defer longLivedMu.Unlock()
	if first, ok := firstShown[wp]; ok {
		return first != traceID
	}
	if len(firstShown) >= sweepAt {
		// A new map, because one that entries are deleted from keeps its size.
		live := map[weak.Pointer[byte]]uint64{}
		for k, first := range firstShown {
			if k.Value() != nil {
				live[k] = first
			}
		}
		firstShown = live
		sweepAt = max(sweepMin, 2*len(live))
	}
	firstShown[wp] = traceID
	return false
}

// PreviewShort returns a compact single-line description of a single value.
func PreviewShort(v any) string {
	lim := shortLimits
	return renderValue(v, 2, &lim)
}

// PreviewFull returns a detailed description of a single value (up to 20,000 chars).
func PreviewFull(v any, traceID uint64) string {
	lim := fullLimits
	lim.seen = map[uintptr]bool{}
	lim.trace = traceID
	return renderValue(v, fullDepth, &lim)
}

// PreviewArgsShort formats function arguments as `[a, b]` matching Pinpoint's trace schema.
func PreviewArgsShort(args []any) string {
	if len(args) == 0 {
		return "[]"
	}
	lim := shortLimits
	return formatArgList(args, 2, &lim)
}

// PreviewArgsFull formats function arguments in full as `[a, b]`.
func PreviewArgsFull(args []any, traceID uint64) string {
	if len(args) == 0 {
		return "[]"
	}
	lim := fullLimits
	lim.seen = map[uintptr]bool{}
	lim.trace = traceID
	return formatArgList(args, fullDepth, &lim)
}

// isPlain tells whether the full preview of values is certain to be the same as the short one, and
// neither runs code of the app: few enough to all be shown, and each a context, nil, or a string
// that is not cut or a number of a built-in type.
func isPlain(values []any) bool {
	if len(values) > shortLimits.items {
		return false
	}
	for _, v := range values {
		switch v := v.(type) {
		case nil, bool, int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, uintptr, float32, float64, context.Context:
		case string:
			if len(v) > shortLimits.strLen {
				return false
			}
		default:
			return false
		}
	}
	return true
}

func formatArgList(args []any, depth int, lim *previewLimits) string {
	var b strings.Builder
	b.WriteByte('[')
	shown := 0
	for i, a := range args {
		if i >= lim.items || lim.left <= 0 {
			break
		}
		if i > 0 {
			b.WriteString(", ")
		}
		b.WriteString(renderValue(a, depth, lim))
		shown++
	}
	if len(args) > shown {
		if shown > 0 {
			b.WriteString(", ")
		}
		b.WriteString("…+")
		b.WriteString(strconv.Itoa(len(args) - shown))
	}
	b.WriteByte(']')
	return b.String()
}

func renderValue(v any, depth int, lim *previewLimits) string {
	if lim.left <= 0 {
		return "…"
	}
	if v == nil {
		lim.left -= 3
		return "nil"
	}
	out := describeReflect(reflect.ValueOf(v), depth, lim)
	lim.left -= len(out)
	return out
}

func safeErrorString(err error) (res string) {
	if err == nil {
		return ""
	}
	defer func() {
		if r := recover(); r != nil {
			res = fmt.Sprintf("<error panic: %v>", r)
		}
	}()
	return err.Error()
}

func quoteString(s string, maxLen int) string {
	if len(s) > maxLen {
		// Trim cleanly on UTF-8 boundary where possible.
		cut := maxLen
		for cut > 0 && (s[cut]&0xc0) == 0x80 {
			cut--
		}
		s = s[:cut] + "…"
	}
	return strconv.Quote(s)
}

func typeShortName(t reflect.Type) string {
	if t == nil {
		return "Object"
	}
	for t.Kind() == reflect.Pointer {
		t = t.Elem()
	}
	if name := t.Name(); name != "" {
		if t.PkgPath() == "net/http" && strings.HasPrefix(name, "pinpointRW") {
			return "ResponseWriter"
		}
		return name
	}
	return "Object"
}

func describeReflect(v reflect.Value, depth int, lim *previewLimits) string {
	if !v.IsValid() {
		return "nil"
	}
	t := v.Type()

	// Unwrap interfaces.
	for v.Kind() == reflect.Interface {
		if v.IsNil() {
			return "nil"
		}
		if t.Implements(contextType) {
			return "Context{…}"
		}
		if v.CanInterface() && t.Implements(errorType) {
			if err, ok := v.Interface().(error); ok {
				return safeErrorString(err)
			}
		}
		v = v.Elem()
		t = v.Type()
	}

	if t.Implements(contextType) {
		return "Context{…}"
	}
	if t == timeType && v.CanInterface() {
		tm := v.Interface().(time.Time)
		return quoteString(tm.Format(time.RFC3339Nano), lim.strLen)
	}
	if t == durType && v.CanInterface() {
		return quoteString(v.Interface().(time.Duration).String(), lim.strLen)
	}
	if v.CanInterface() && t.Implements(errorType) {
		if v.Kind() != reflect.Pointer || !v.IsNil() {
			if err, ok := v.Interface().(error); ok {
				return safeErrorString(err)
			}
		}
	}

	switch v.Kind() {
	case reflect.String:
		return quoteString(v.String(), lim.strLen)
	case reflect.Bool:
		if v.Bool() {
			return "true"
		}
		return "false"
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return strconv.FormatInt(v.Int(), 10)
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr:
		return strconv.FormatUint(v.Uint(), 10)
	case reflect.Float32, reflect.Float64:
		return strconv.FormatFloat(v.Float(), 'g', -1, 64)
	case reflect.Complex64, reflect.Complex128:
		return strconv.FormatComplex(v.Complex(), 'g', -1, 128)
	case reflect.Func:
		if v.IsNil() {
			return "nil"
		}
		if fn := runtime.FuncForPC(v.Pointer()); fn != nil {
			name := fn.Name()
			if idx := strings.LastIndexByte(name, '.'); idx >= 0 {
				name = name[idx+1:]
			}
			return "ƒ " + name
		}
		return "ƒ anon"
	case reflect.Chan:
		if v.IsNil() {
			return "nil"
		}
		return "Chan{…}"
	case reflect.UnsafePointer:
		return "0x" + strconv.FormatUint(uint64(v.Pointer()), 16)

	case reflect.Pointer:
		if v.IsNil() {
			return "nil"
		}
		elem := v.Elem()
		name := typeShortName(elem.Type())
		ptr := v.Pointer()

		// Long-lived object detection (Go 1.24 weak.Pointer) before walking fields.
		if lim.trace != 0 && depth > 0 && elem.Type().Size() > 0 && elem.Kind() == reflect.Struct {
			if checkLongLived(v.UnsafePointer(), lim.trace) {
				return name + "{…}" + longLivedTag
			}
		}
		if lim.seen != nil && depth > 0 && ptr != 0 {
			if lim.seen[ptr] {
				return name + "{…}"
			}
			lim.seen[ptr] = true
		}
		// Never walk structs containing mutexes / sync primitives (race safety).
		if isOpaqueSyncType(elem.Type()) {
			return name + "{…}"
		}
		return describeReflect(elem, depth, lim)

	case reflect.Slice:
		if v.IsNil() {
			return "nil"
		}
		n := v.Len()
		if t.Elem().Kind() == reflect.Uint8 {
			if !lim.inside || depth == 0 {
				return "Uint8Array(" + strconv.Itoa(n) + ")"
			}
			if n <= lim.strLen && v.CanInterface() {
				if bs, ok := v.Interface().([]byte); ok && isPrintableASCII(bs) {
					return quoteString(string(bs), lim.strLen)
				}
			}
			return "Uint8Array(" + strconv.Itoa(n) + ")"
		}
		return formatSeq(v, n, depth, lim)

	case reflect.Array:
		return formatSeq(v, v.Len(), depth, lim)

	case reflect.Map:
		if v.IsNil() {
			return "nil"
		}
		n := v.Len()
		if !lim.inside || depth == 0 {
			return "Map(" + strconv.Itoa(n) + ")"
		}
		return formatMap(v, n, depth, lim)

	case reflect.Struct:
		name := typeShortName(t)
		if isOpaqueSyncType(t) {
			return name + "{…}"
		}
		if depth == 0 {
			return name + "{…}"
		}
		// In short mode, keep named non-trivial structs compact unless small data struct (<=4 exported scalar fields).
		if !lim.inside && !isSmallDataStruct(t) {
			return name + "{…}"
		}
		within := lim.within
		lim.within = within + 1
		subDepth := depth
		if within == 1 && subDepth > 2 {
			subDepth = 2
		} else if within >= 2 && subDepth > 1 {
			subDepth = 1
		}
		out := formatStruct(v, t, name, subDepth, lim)
		lim.within = within
		return out
	}

	return t.String()
}

func isPrintableASCII(b []byte) bool {
	for _, c := range b {
		if c < 0x20 && c != '\n' && c != '\r' && c != '\t' {
			return false
		}
		if c >= 0x7f {
			return false
		}
	}
	return true
}

func isSmallDataStruct(t reflect.Type) bool {
	exported := 0
	for i := 0; i < t.NumField(); i++ {
		sf := t.Field(i)
		if !sf.IsExported() {
			continue
		}
		exported++
		if exported > 4 {
			return false
		}
	}
	return exported > 0
}

func formatSeq(v reflect.Value, n int, depth int, lim *previewLimits) string {
	if depth == 0 {
		return "Array(" + strconv.Itoa(n) + ")"
	}
	var b strings.Builder
	b.WriteByte('[')
	shown := 0
	for i := 0; i < n && i < lim.items && lim.left > 0; i++ {
		if i > 0 {
			b.WriteString(", ")
		}
		item := describeReflect(v.Index(i), depth-1, lim)
		lim.left -= len(item)
		b.WriteString(item)
		shown++
	}
	if n > shown {
		if shown > 0 {
			b.WriteString(", ")
		}
		b.WriteString("…+")
		b.WriteString(strconv.Itoa(n - shown))
	}
	b.WriteByte(']')
	return b.String()
}

func formatMap(v reflect.Value, n int, depth int, lim *previewLimits) string {
	var b strings.Builder
	b.WriteString("Map(")
	b.WriteString(strconv.Itoa(n))
	b.WriteString("){")
	shown := 0
	iter := v.MapRange()
	for iter.Next() && shown < lim.items && lim.left > 0 {
		if shown > 0 {
			b.WriteString(", ")
		}
		k := describeReflect(iter.Key(), depth-1, lim)
		val := describeReflect(iter.Value(), depth-1, lim)
		lim.left -= len(k) + len(val) + 4
		b.WriteString(k)
		b.WriteString(" => ")
		b.WriteString(val)
		shown++
	}
	if n > shown {
		if shown > 0 {
			b.WriteString(", ")
		}
		b.WriteString("…+")
		b.WriteString(strconv.Itoa(n - shown))
	}
	b.WriteByte('}')
	return b.String()
}

func formatStruct(v reflect.Value, t reflect.Type, name string, depth int, lim *previewLimits) string {
	var b strings.Builder
	if name != "" && name != "Object" {
		b.WriteString(name)
	}
	b.WriteByte('{')
	total := t.NumField()
	shown := 0
	for i := 0; i < total && shown < lim.keys && lim.left > 0; i++ {
		sf := t.Field(i)
		// Plumbing filter: skip unexported fields, funcs, chans, and zero-value fields on deep instances.
		if !sf.IsExported() {
			continue
		}
		fv := v.Field(i)
		if fv.Kind() == reflect.Func || fv.Kind() == reflect.Chan {
			continue
		}
		if shown > 0 {
			b.WriteString(", ")
		}
		valStr := describeReflect(fv, depth-1, lim)
		lim.left -= len(sf.Name) + len(valStr) + 2
		b.WriteString(sf.Name)
		b.WriteByte(':')
		b.WriteString(valStr)
		shown++
	}
	if total > shown {
		if shown > 0 {
			b.WriteString(", ")
		}
		b.WriteString("…+")
		b.WriteString(strconv.Itoa(total - shown))
	}
	b.WriteByte('}')
	return b.String()
}
