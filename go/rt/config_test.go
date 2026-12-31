package rt

import (
	"os"
	"path/filepath"
	"testing"
)

// project writes files, given as path to text, to a new directory and returns it.
func project(t *testing.T, files map[string]string) string {
	t.Helper()
	root := real(t.TempDir())
	for name, text := range files {
		file := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(file), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

func TestConfigChoosesApp(t *testing.T) {
	const shared = `{ "apps": { "api": ["services/api", "pkg"], "worker": { "dirs": "services/worker" } } }`
	const scripts = `{ "apps": {
		"plain": ["api"],
		"dev": { "dirs": ["api"], "script": "dev" },
		"jobs": { "dirs": ["api"], "script": "dev:worker" }
	} }`
	const onlyScripts = `{ "apps": { "dev": { "dirs": ["api"], "script": "dev" } } }`
	const modules = `{ "apps": { "billing": ["billing/internal"], "web": "web/server" } }`

	for _, c := range []struct {
		name, json        string
		cwd, main, script string
		app               string // "" when the program is not recorded
		root              string
	}{
		{name: "started in the app", json: shared, cwd: "services/api", main: "services/api/main.go", app: "api", root: "."},
		{name: "started at the top", json: shared, cwd: ".", main: "services/api/main.go", app: "api", root: "."},
		{name: "started in another app", json: shared, cwd: "services/worker", main: "services/api/main.go", app: "api", root: "."},
		{name: "one directory", json: shared, cwd: ".", main: "services/worker/cmd/main.go", app: "worker", root: "services/worker"},
		{name: "test of a shared package", json: shared, cwd: "pkg/db", main: "_testmain.go", app: "api", root: "."},
		{name: "test of no app", json: shared, cwd: "other", main: "_testmain.go"},
		{name: "no app", json: shared, cwd: "other", main: "other/main.go"},
		{name: "no app, started at the top", json: shared, cwd: ".", main: "other/main.go"},
		{name: "name that starts the same", json: shared, cwd: ".", main: "services/api2/main.go"},
		{name: "built elsewhere", json: shared, cwd: ".", main: "/build/services/api/main.go", app: "top", root: "."},
		{name: "built elsewhere, started in the app", json: shared, cwd: "services/worker", main: "/build/main.go", app: "worker", root: "services/worker"},
		{name: "unknown source", json: shared, cwd: ".", main: "", app: "top", root: "."},

		{name: "script", json: scripts, cwd: "api", main: "api/main.go", script: "dev:worker", app: "jobs", root: "api"},
		{name: "another script", json: scripts, cwd: "api", main: "api/main.go", script: "start", app: "plain", root: "api"},
		{name: "script did not start it", json: onlyScripts, cwd: ".", main: "api/main.go"},
		{name: "script did not start it, built elsewhere", json: onlyScripts, cwd: "api", main: "/build/main.go"},

		{name: "module of the first directory", json: modules, cwd: "billing", main: "billing/cmd/main.go", app: "billing", root: "billing/internal"},
		{name: "module of the first directory, started at the top", json: modules, cwd: ".", main: "billing/cmd/main.go", app: "billing", root: "billing/internal"},
		{name: "module of main before that of cwd", json: modules, cwd: "web", main: "billing/cmd/main.go", app: "billing", root: "billing/internal"},
		{name: "npm package of the first directory", json: modules, cwd: "web", main: "web/cmd/main.go", app: "web", root: "web/server"},
		{name: "the module at the top is no app's", json: modules, cwd: ".", main: "cmd/main.go"},

		{name: "deepest directory", json: `{ "apps": { "all": ".", "api": "api" } }`, cwd: ".", main: "api/main.go", app: "api", root: "api"},
		{name: "first listed", json: `{ "apps": { "z": "api", "a": "api", "b": "api" } }`, cwd: ".", main: "api/main.go", app: "z", root: "api"},
		{name: "nothing above both", json: `{ "apps": { "z": ["api", "/pinpoint-elsewhere"] } }`, cwd: ".", main: "api/main.go", app: "z", root: "/"},
		{name: "no apps", json: `{ "root": "api" }`, cwd: ".", main: "other/main.go", app: "top", root: "api"},
	} {
		t.Run(c.name, func(t *testing.T) {
			dir := project(t, map[string]string{
				"pinpoint.json": c.json, "go.mod": "module example.com/top\n",
				"billing/go.mod": "module example.com/billing\n", "web/package.json": "{}",
			})
			abs := func(p string) string {
				if p == "" || p == "_testmain.go" || filepath.IsAbs(p) {
					return p
				}
				return filepath.Join(dir, p)
			}
			for _, p := range []string{c.cwd, filepath.Dir(c.main)} {
				if filepath.IsAbs(p) {
					continue
				}
				if err := os.MkdirAll(abs(p), 0o755); err != nil {
					t.Fatal(err)
				}
			}
			got := configFor(abs(c.cwd), abs(c.main), c.script)
			if got.Enabled != (c.app != "") {
				t.Fatalf("Enabled = %v, app %q", got.Enabled, got.App)
			}
			if !got.Enabled {
				return
			}
			if got.App != c.app || got.Root != abs(c.root) {
				t.Errorf("got app %q, root %q; want %q, %q", got.App, got.Root, c.app, abs(c.root))
			}
		})
	}
}

func TestOnlyAnotherAppsCodeIsSkipped(t *testing.T) {
	dir := project(t, map[string]string{"pinpoint.json": `{ "apps": { "api": ["api", "pkg"], "worker": ["worker", "pkg", "queue"] } }`})
	cfg := configFor(dir, filepath.Join(dir, "api/main.go"), "")
	for file, want := range map[string]bool{"api/a.go": false, "pkg/p.go": false, "worker/w.go": true, "queue/q.go": true, "/build/worker/w.go": false} {
		if !filepath.IsAbs(file) {
			file = filepath.Join(dir, file)
		}
		if got := cfg.skips(file); got != want {
			t.Errorf("skips(%s) = %v", file, got)
		}
	}
}
