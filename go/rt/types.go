package rt

import "strings"

// Site matches Pinpoint's TypeScript Site interface (packages/pinpoint/src/types.ts).
type Site struct {
	File string `json:"file"`
	Line int    `json:"line"`
	Name string `json:"name"`
}

func siteMatches(site Site, wanted string) bool {
	if site.Name == wanted {
		return true
	}
	if site.File != "" && site.File+":"+itoa(site.Line) == wanted {
		return true
	}
	base := strings.TrimSuffix(site.Name, "→")
	if idx := strings.IndexByte(base, '('); idx >= 0 && strings.HasSuffix(base, ")") {
		base = base[:idx]
	}
	return base == wanted
}

// Edge matches Pinpoint's TypeScript Edge interface.
type Edge struct {
	Kind     string   `json:"kind"`
	Method   string   `json:"method"`
	URL      string   `json:"url"`
	T0       float64  `json:"t0"`
	THeaders *float64 `json:"tHeaders,omitempty"`
	TEnd     *float64 `json:"tEnd,omitempty"`
	Status   *int     `json:"status,omitempty"`
	Error    string   `json:"error,omitempty"`
	RPC      string   `json:"rpc,omitempty"`
	ReqBody  string   `json:"reqBody,omitempty"`
	ResBody  string   `json:"resBody,omitempty"`
}

type FullPreview struct {
	Args string `json:"args,omitempty"`
	Out  string `json:"out,omitempty"`
}

// TraceNode matches Pinpoint's TypeScript TraceNode interface.
type TraceNode struct {
	Fn           Site         `json:"fn"`
	T            float64      `json:"t"`
	Dur          float64      `json:"dur"`
	Async        bool         `json:"async,omitempty"`
	Args         string       `json:"args"`
	Full         *FullPreview `json:"full,omitempty"`
	Ret          *string      `json:"ret,omitempty"`
	Err          *string      `json:"err,omitempty"`
	Late         bool         `json:"late,omitempty"`
	Open         bool         `json:"open,omitempty"`
	Edges        []Edge       `json:"edges,omitempty"`
	Children     []*TraceNode `json:"children"`
	Hidden       []*Hidden    `json:"hidden,omitempty"`
	HiddenCalls  int          `json:"hiddenCalls,omitempty"`
	HiddenInside []Inside     `json:"hiddenInside,omitempty"`
}

type Inside struct {
	Fn    Site `json:"fn"`
	Calls int  `json:"calls"`
}

type Sample struct {
	Args string `json:"args"`
	Ret  string `json:"ret,omitempty"` // absent when the function returns nothing
}

type Hidden struct {
	Fn    Site    `json:"fn"`
	Calls int     `json:"calls"`
	Ms    float64 `json:"ms"`
	First Sample  `json:"first"`
	Last  *Sample `json:"last,omitempty"`
}

type Inbound struct {
	Method string `json:"method"`
	URL    string `json:"url"`
}

// TraceRecord matches Pinpoint's TypeScript TraceRecord interface.
type TraceRecord struct {
	Wall    string     `json:"wall"`
	App     string     `json:"app,omitempty"`
	Startup bool       `json:"startup,omitempty"`
	Inbound *Inbound   `json:"inbound,omitempty"`
	Status  *int       `json:"status,omitempty"`
	Calls   int        `json:"calls"`
	Kept    int        `json:"kept"`
	Detail  string     `json:"detail,omitempty"`
	Ms      float64    `json:"ms,omitempty"`
	Cut     int        `json:"cut,omitempty"`
	Name    string     `json:"name,omitempty"`
	Tree    *TraceNode `json:"tree"`
}

type TraceStats struct {
	Files       int            `json:"files"`
	Wrapped     int            `json:"wrapped"`
	CacheHits   int            `json:"cacheHits"`
	Skipped     map[string]int `json:"skipped"`
	Unmapped    int            `json:"unmapped"`
	TransformMs float64        `json:"transformMs"`
	Roots       int            `json:"roots"`
	Late        int            `json:"late"`
	OrphanEdges int            `json:"orphanEdges"`
	Overwritten int            `json:"overwritten"`
	FlushMsMax  float64        `json:"flushMsMax"`
	Calls       int            `json:"calls"`
}

type TraceMeta struct {
	Stats TraceStats `json:"stats"`
	Sites []Site     `json:"sites"`
}
