package astwrap

import (
	"bytes"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func TestRewriteUserFilePreservesLineNumbersAndSyntax(t *testing.T) {
	src := `package main

import "fmt"

type Svc struct{}

func (s *Svc) Quote(org string, n int) (int, error) {
	fn := func(x int) int { return x * 2 }
	go func() {
		fmt.Println("bg", fn(n))
	}()
	return fn(n), nil
}

func named(a int) (res int, _ error) {
	res = a + 1
	return
}

func generic[T any](v T) T {
	return v
}

func main() {
	s := &Svc{}
	_, _ = s.Quote("acme", 7)
}
`
	res, err := RewriteUserFile("/app/main.go", []byte(src))
	if err != nil {
		t.Fatalf("RewriteUserFile: %v", err)
	}
	if !res.Changed {
		t.Fatal("expected file to be changed")
	}
	if err := SanityCheck("/app/main.go", res.Code); err != nil {
		t.Fatalf("rewritten code failed to parse:\n%s\nerr: %v", string(res.Code), err)
	}

	// Verify line numbers of user statements are IDENTICAL before and after rewrite!
	origLines := strings.Split(src, "\n")
	newLines := strings.Split(string(res.Code), "\n")
	for i, line := range origLines {
		if strings.Contains(line, `fmt.Println("bg"`) || strings.Contains(line, `res = a + 1`) || strings.Contains(line, `s.Quote("acme"`) {
			if i >= len(newLines) || !strings.Contains(newLines[i], strings.TrimSpace(line)) {
				t.Fatalf("line %d shifted!\norig: %q\nnew:  %q", i+1, line, newLines[i])
			}
		}
	}

	// Verify closure naming and main flush defer.
	gotNames := map[string]bool{}
	for _, s := range res.Sites {
		gotNames[s.Name] = true
	}
	for _, want := range []string{"Svc.Quote", "fn", "Quote.go→", "named", "generic", "main"} {
		if !gotNames[want] {
			t.Errorf("missing expected site name %q; got %+v", want, res.Sites)
		}
	}
	if !bytes.Contains(res.Code, []byte("defer __pinpoint_rt.FlushAll();")) {
		t.Error("expected main() to inject defer __pinpoint_rt.FlushAll()")
	}
}

func TestStdlibPatchesAgainstLiveGOROOT(t *testing.T) {
	goroot := runtime.GOROOT()
	cases := []struct {
		rel   string
		patch func(string, []byte) ([]byte, bool, error)
	}{
		{"src/runtime/runtime2.go", PatchRuntime2},
		{"src/runtime/proc.go", PatchRuntimeProc},
		{"src/os/proc.go", PatchOSProc},
		{"src/net/http/server.go", PatchHTTPServer},
		{"src/net/http/roundtrip.go", PatchHTTPRoundTrip},
	}
	for _, tc := range cases {
		p := filepath.Join(goroot, tc.rel)
		raw, err := os.ReadFile(p)
		if err != nil {
			t.Fatalf("read %s: %v", p, err)
		}
		out, changed, err := tc.patch(p, raw)
		if err != nil {
			t.Fatalf("patch %s: %v", tc.rel, err)
		}
		if !changed {
			t.Fatalf("patch %s reported unchanged", tc.rel)
		}
		if err := SanityCheck(p, out); err != nil {
			t.Fatalf("patched %s syntax error: %v", tc.rel, err)
		}
	}

	// Also verify injected helper files parse cleanly.
	fset := token.NewFileSet()
	if _, err := parser.ParseFile(fset, "pinpoint_gls.go", RuntimeGLSSource, parser.AllErrors); err != nil {
		t.Fatalf("RuntimeGLSSource parse error: %v", err)
	}
	if _, err := parser.ParseFile(fset, "pinpoint_http_hooks.go", NetHTTPHooksSource, parser.AllErrors); err != nil {
		t.Fatalf("NetHTTPHooksSource parse error: %v", err)
	}
}
