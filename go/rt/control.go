package rt

import (
	"encoding/json"
	"os"
	"strconv"
	"strings"
	"sync"
)

type DetailRule struct {
	URL       string   `json:"url,omitempty"`
	App       string   `json:"app,omitempty"`
	Fn        string   `json:"fn,omitempty"`
	Detail    string   `json:"detail"`
	MinMs     *float64 `json:"minMs,omitempty"`
	Remaining int      `json:"remaining"`
}

type controlFile struct {
	Rules  []DetailRule `json:"rules"`
	Paused []string     `json:"paused,omitempty"`
}

type ruleSource struct {
	mu      sync.Mutex
	out     string
	app     string
	seen    int64
	control controlFile
}

func newRuleSource(out, app string) *ruleSource {
	return &ruleSource{out: out, app: app, seen: -1}
}

func (rs *ruleSource) path() string {
	return rs.out + ".control.json"
}

func readControlFile(path string) controlFile {
	data, err := os.ReadFile(path)
	if err != nil {
		return controlFile{}
	}
	var c controlFile
	if json.Unmarshal(data, &c) != nil {
		return controlFile{}
	}
	return c
}

func writeControlFile(path string, c controlFile) {
	if len(c.Rules) == 0 && len(c.Paused) == 0 {
		_ = os.Remove(path)
		return
	}
	if c.Rules == nil {
		c.Rules = []DetailRule{}
	}
	data, err := json.MarshalIndent(c, "", " ")
	if err != nil {
		return
	}
	data = append(data, '\n')
	tmp := path + "." + strconv.Itoa(os.Getpid()) + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return
	}
	_ = os.Rename(tmp, path)
}

// Check returns (rule, paused). Matches packages/pinpoint/src/control.ts semantics.
func (rs *ruleSource) check(inbound *Inbound, callsFn func(string) bool) (*DetailRule, bool) {
	rs.mu.Lock()
	defer rs.mu.Unlock()

	p := rs.path()
	var mtime int64
	if st, err := os.Stat(p); err == nil {
		mtime = st.ModTime().UnixNano()
	}
	if mtime != rs.seen {
		rs.seen = mtime
		if mtime != 0 {
			rs.control = readControlFile(p)
		} else {
			rs.control = controlFile{}
		}
	}
	if rs.app != "" {
		for _, pausedApp := range rs.control.Paused {
			if pausedApp == rs.app {
				return nil, true
			}
		}
	}
	idx := -1
	for i := range rs.control.Rules {
		r := &rs.control.Rules[i]
		if r.Remaining <= 0 {
			continue
		}
		if r.App != "" && r.App != rs.app {
			continue
		}
		if r.URL != "" && (inbound == nil || !strings.Contains(inbound.URL, r.URL)) {
			continue
		}
		if r.Fn != "" && !callsFn(r.Fn) {
			continue
		}
		idx = i
		break
	}
	if idx < 0 {
		return nil, false
	}
	matched := rs.control.Rules[idx]
	rs.control.Rules[idx].Remaining--
	var kept []DetailRule
	for _, r := range rs.control.Rules {
		if r.Remaining > 0 {
			kept = append(kept, r)
		}
	}
	latest := readControlFile(p)
	writeControlFile(p, controlFile{Rules: kept, Paused: latest.Paused})
	if st, err := os.Stat(p); err == nil {
		rs.seen = st.ModTime().UnixNano()
	} else {
		rs.seen = 0
	}
	return &matched, false
}

// mayApply tells whether a waiting rule could match a trace that starts now, for what has to be
// decided before the trace is written. Which functions it calls is not known yet. It changes
// nothing: check matches the rule, and counts it as used.
func (rs *ruleSource) mayApply(inbound *Inbound) bool {
	st, err := os.Stat(rs.path())
	if err != nil {
		return false
	}
	rs.mu.Lock()
	defer rs.mu.Unlock()
	rules := rs.control.Rules
	if st.ModTime().UnixNano() != rs.seen {
		rules = readControlFile(rs.path()).Rules
	}
	for _, r := range rules {
		if r.Remaining > 0 && (r.App == "" || r.App == rs.app) && (r.URL == "" || inbound != nil && strings.Contains(inbound.URL, r.URL)) {
			return true
		}
	}
	return false
}
