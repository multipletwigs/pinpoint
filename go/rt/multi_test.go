package rt

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"testing"
	"time"
)

// The same table is in packages/pinpoint/test/multi.test.mjs: both recorders must agree.
func TestMetaPath(t *testing.T) {
	for app, want := range map[string]string{
		"":             "t.jsonl.meta.json",
		"api":          "t.jsonl.api.meta.json",
		"Job_runner-2": "t.jsonl.Job_runner-2.meta.json",
		"web.v2":       "t.jsonl.web_v2.meta.json",
		"a/b\\c d":     "t.jsonl.a_b_c_d.meta.json",
		"../up":        "t.jsonl.___up.meta.json",
		"café":         "t.jsonl.caf_.meta.json",
		"e\u0301":      "t.jsonl.e_.meta.json",
		"\U0001F680go": "t.jsonl._go.meta.json",
		"\ufffd":       "t.jsonl._.meta.json",
	} {
		if got := metaPath("t.jsonl", app); got != want {
			t.Errorf("metaPath(%q) = %q, want %q", app, got, want)
		}
	}
}

func metaSites(t *testing.T, file string) []string {
	t.Helper()
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var meta TraceMeta
	if err := json.Unmarshal(data, &meta); err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, site := range meta.Sites {
		if site.File != "" {
			names = append(names, site.Name)
		}
	}
	return names
}

func TestAppsSharingATraceFileKeepTheirOwnMeta(t *testing.T) {
	out := filepath.Join(t.TempDir(), "t.jsonl")
	run := func(app string, names ...string) {
		r := NewRuntime(Config{App: app, Out: out, CapBits: 4}, nil)
		for i, name := range names {
			r.RegisterSite("main.go", i+1, name)
		}
		r.writeMeta()
	}
	run("api", "handleOld")
	run("api", "handleApi")
	run("worker", "runJob")
	run("worker") // nothing instrumented: a wrapper process
	if got := metaSites(t, out+".api.meta.json"); !slices.Equal(got, []string{"handleApi"}) {
		t.Errorf("api: %v", got)
	}
	if got := metaSites(t, out+".worker.meta.json"); !slices.Equal(got, []string{"runJob"}) {
		t.Errorf("worker: %v", got)
	}
	if left, _ := filepath.Glob(out + "*"); len(left) != 2 {
		t.Errorf("files: %v", left)
	}
}

// callsFn runs between the first read of the control file and the write, which is where another
// process gets in.
func TestRuleSeesWhatAnotherProcessWrote(t *testing.T) {
	rule := DetailRule{Fn: "f", Detail: "full", Remaining: 2}
	other := DetailRule{URL: "/other", Detail: "full", Remaining: 1}
	start := controlFile{Rules: []DetailRule{rule}}
	for name, c := range map[string]struct {
		meanwhile  func(path string)
		applies    bool
		paused     bool
		left       controlFile
		nextPaused bool
	}{
		"nothing":        {func(string) {}, true, false, controlFile{Rules: []DetailRule{{Fn: "f", Detail: "full", Remaining: 1}}}, false},
		"the app paused": {func(p string) { _ = writeControlFile(p, controlFile{Rules: start.Rules, Paused: []string{"api"}}) }, false, true, controlFile{Rules: start.Rules, Paused: []string{"api"}}, true},
		"a rule added": {func(p string) { _ = writeControlFile(p, controlFile{Rules: []DetailRule{rule, other}}) }, true, false,
			controlFile{Rules: []DetailRule{{Fn: "f", Detail: "full", Remaining: 1}, other}}, false},
		"the rule used up": {func(p string) { _ = os.Remove(p) }, false, false, controlFile{}, false},
	} {
		t.Run(name, func(t *testing.T) {
			rs := newRuleSource(filepath.Join(t.TempDir(), "t.jsonl"), "api")
			if err := writeControlFile(rs.path(), start); err != nil {
				t.Fatal(err)
			}
			calls := 0
			got, paused := rs.check(nil, func(string) bool {
				if calls++; calls == 1 {
					c.meanwhile(rs.path())
				}
				return true
			})
			if (got != nil) != c.applies || paused != c.paused {
				t.Errorf("rule %v, paused %v", got, paused)
			}
			want, _ := json.Marshal(c.left)
			if left, _ := json.Marshal(readControlFile(rs.path())); string(left) != string(want) {
				t.Errorf("left %s, want %s", left, want)
			}
			if _, paused := rs.check(nil, func(string) bool { return false }); paused != c.nextPaused {
				t.Errorf("next trace paused: %v", paused)
			}
		})
	}
}

func TestRuleWithAControlFileThatCannotBeUsed(t *testing.T) {
	rs := newRuleSource(filepath.Join(t.TempDir(), "t.jsonl"), "api")
	always := func(string) bool { return true }
	rule := controlFile{Rules: []DetailRule{{Fn: "f", Detail: "full", Remaining: 1}}}
	// Broken between the two reads: no rule, and the file is left as it is.
	_ = writeControlFile(rs.path(), rule)
	got, paused := rs.check(nil, func(string) bool {
		_ = os.WriteFile(rs.path(), []byte("{"), 0o644)
		return true
	})
	if data, _ := os.ReadFile(rs.path()); got != nil || paused || string(data) != "{" {
		t.Errorf("rule %v, paused %v, file %q", got, paused, data)
	}
	// Not writable (its temporary name is a directory): the rule is still used only twice.
	_ = os.Remove(rs.path())
	rule.Rules[0].Remaining = 2
	_ = writeControlFile(rs.path(), rule)
	if err := os.Mkdir(rs.path()+"."+strconv.Itoa(os.Getpid())+".tmp", 0o755); err != nil {
		t.Fatal(err)
	}
	used := 0
	for range 5 {
		if got, _ := rs.check(nil, always); got != nil {
			used++
		}
	}
	if used != 2 {
		t.Errorf("used %d times", used)
	}
}

func TestControlFileWrittenAtTheSameTimeIsRead(t *testing.T) {
	rs := newRuleSource(filepath.Join(t.TempDir(), "t.jsonl"), "api")
	at := time.Unix(1767225600, 0)
	for _, app := range []string{"job", "api"} {
		_ = writeControlFile(rs.path(), controlFile{Paused: []string{app}})
		if err := os.Chtimes(rs.path(), at, at); err != nil {
			t.Fatal(err)
		}
		if _, paused := rs.check(nil, func(string) bool { return true }); paused != (app == "api") {
			t.Errorf("after %q was paused: %v", app, paused)
		}
	}
}
