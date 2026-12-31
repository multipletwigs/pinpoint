package rt

import (
	"encoding/json"
	"os"
	"slices"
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
	known   bool        // control is what the file in seen holds
	seen    os.FileInfo // nil when there was no file
	stuck   bool        // the file could not be written: rules are counted down in memory until it changes
	control controlFile
}

func newRuleSource(out, app string) *ruleSource {
	return &ruleSource{out: out, app: app}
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

func writeControlFile(path string, c controlFile) error {
	if len(c.Rules) == 0 && len(c.Paused) == 0 {
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	if c.Rules == nil {
		c.Rules = []DetailRule{}
	}
	data, err := json.MarshalIndent(c, "", " ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	tmp := path + "." + strconv.Itoa(os.Getpid()) + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	return os.Rename(tmp, path)
}

// sameControl compares more than the time: every write makes a new file, and two can have the same time.
func sameControl(a, b os.FileInfo) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return a.ModTime().Equal(b.ModTime()) && a.Size() == b.Size() && os.SameFile(a, b)
}

func (rs *ruleSource) paused() bool {
	return rs.app != "" && slices.Contains(rs.control.Paused, rs.app)
}

// match returns the index of the first rule that applies, or -1.
func (rs *ruleSource) match(inbound *Inbound, callsFn func(string) bool) int {
	return slices.IndexFunc(rs.control.Rules, func(r DetailRule) bool {
		return r.Remaining > 0 &&
			(r.App == "" || r.App == rs.app) &&
			(r.URL == "" || (inbound != nil && strings.Contains(inbound.URL, r.URL))) &&
			(r.Fn == "" || callsFn(r.Fn))
	})
}

// Check returns (rule, paused). Matches packages/pinpoint/src/control.ts semantics.
func (rs *ruleSource) check(inbound *Inbound, callsFn func(string) bool) (*DetailRule, bool) {
	rs.mu.Lock()
	defer rs.mu.Unlock()

	p := rs.path()
	now, err := os.Stat(p)
	if err != nil {
		now = nil
	}
	if !rs.known || !sameControl(now, rs.seen) {
		rs.known, rs.seen = true, now
		rs.stuck = false
		if now != nil {
			rs.control = readControlFile(p)
		} else {
			rs.control = controlFile{}
		}
	}
	if rs.paused() {
		return nil, true
	}
	idx := rs.match(inbound, callsFn)
	if idx < 0 {
		return nil, false
	}
	if !rs.stuck {
		// Read again before writing: since the last read an app may have been paused, a rule
		// added, or this one used up by another process. Without a lock two processes can still
		// use the same rule in the moment before the write; that costs one more detailed trace.
		rs.control = readControlFile(p)
		// The next trace reads the file again: what is written here may be replaced at once.
		rs.known = false
		if rs.paused() {
			return nil, true
		}
		if idx = rs.match(inbound, callsFn); idx < 0 {
			return nil, false
		}
	}
	matched := rs.control.Rules[idx]
	rs.control.Rules[idx].Remaining--
	rs.control.Rules = slices.DeleteFunc(rs.control.Rules, func(r DetailRule) bool { return r.Remaining <= 0 })
	if writeControlFile(p, rs.control) != nil {
		// A rule that cannot be counted down in the file still applies to this trace.
		rs.stuck = true
		rs.known, rs.seen = true, now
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
	if !rs.known || !sameControl(st, rs.seen) {
		rules = readControlFile(rs.path()).Rules
	}
	for _, r := range rules {
		if r.Remaining > 0 && (r.App == "" || r.App == rs.app) && (r.URL == "" || inbound != nil && strings.Contains(inbound.URL, r.URL)) {
			return true
		}
	}
	return false
}
