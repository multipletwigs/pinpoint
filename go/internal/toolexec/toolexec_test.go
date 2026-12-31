package toolexec

import (
	"os"
	"path/filepath"
	"testing"
)

func TestCacheKeyFollowsRoots(t *testing.T) {
	dir := t.TempDir()
	write := func(name, text string) {
		t.Helper()
		file := filepath.Join(dir, name)
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	key := func(cwd string) string { return CacheKey(filepath.Join(dir, cwd)) }
	// settings are written to pinpoint.json in turn; the key is read in two directories.
	keys := func(settings string) (top, api string) {
		write("pinpoint.json", settings)
		return key("."), key("api")
	}
	write("go.mod", "")
	write("api/main.go", "")

	if key(".") != "" {
		t.Error("a project without pinpoint.json does not share the common cache")
	}
	for _, settings := range []string{`{ "root": "." }`, `{ "apps": { "all": "." } }`} {
		if top, api := keys(settings); top != "" || api != "" {
			t.Errorf("%s does not share the common cache: %q, %q", settings, top, api)
		}
	}

	seen := map[string]string{"": "the default"}
	for _, settings := range []string{`{ "root": "api" }`, `{ "apps": { "api": ["api", "pkg"] } }`, `{ "apps": { "api": ["api", "pkg"], "worker": "worker" } }`} {
		top, api := keys(settings)
		if top != api {
			t.Errorf("%s: the key depends on the working directory: %q, %q", settings, top, api)
		}
		if other, ok := seen[top]; ok {
			t.Errorf("%s has the key of %s", settings, other)
		}
		seen[top] = settings
	}
	first, _ := keys(`{ "apps": { "a": ["api", "pkg"], "b": "pkg" } }`)
	if second, _ := keys(`{ "apps": { "b": ["pkg", "api"] } }`); first != second {
		t.Errorf("the same directories have two keys: %q, %q", first, second)
	}

	// Both files cover packages of this module, with the same paths relative to each.
	write("pinpoint.json", `{ "root": "." }`)
	write("api/pinpoint.json", `{ "root": "." }`)
	if key(".") == key("api") {
		t.Error("a pinpoint.json inside the module has the key of the one at its top")
	}
}
