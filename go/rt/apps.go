package rt

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
)

// app is one entry of "apps" in pinpoint.json.
type app struct {
	name   string
	dirs   []string
	script string
}

// appList holds the apps in the order of the file: the first one wins a tie.
type appList []app

func (l *appList) UnmarshalJSON(data []byte) error {
	dec := json.NewDecoder(bytes.NewReader(data))
	if _, err := dec.Token(); err != nil {
		return err
	}
	*l = appList{}
	for dec.More() {
		name, err := dec.Token()
		if err != nil {
			return err
		}
		var dirs json.RawMessage
		if err := dec.Decode(&dirs); err != nil {
			return err
		}
		a := app{}
		a.name, _ = name.(string)
		if dirs[0] == '{' {
			var long struct {
				Dirs   json.RawMessage `json:"dirs"`
				Script string          `json:"script"`
			}
			if err := json.Unmarshal(dirs, &long); err != nil {
				return err
			}
			dirs, a.script = long.Dirs, long.Script
		}
		var dir string
		if json.Unmarshal(dirs, &dir) == nil {
			a.dirs = []string{dir}
		} else if err := json.Unmarshal(dirs, &a.dirs); err != nil {
			return err
		}
		if len(a.dirs) > 0 {
			*l = append(*l, a)
		}
	}
	return nil
}

// in returns the app's directories as absolute paths.
func (a *app) in(projDir string) []string {
	dirs := make([]string, len(a.dirs))
	for i, dir := range a.dirs {
		dirs[i] = resolveFrom(projDir, dir)
	}
	return dirs
}

// choose returns the app this program is, or nil, and whether to record it. The app is the one whose
// directories hold the main package, so it does not matter where the program was built or started;
// failing that, the one whose first directory is in the same module or npm package as the main
// package, or as the working directory. An app with a script is only a match when that package script
// started the program, as in config.ts.
//
// A program that is no app is not recorded, unless its source is not in this project: a program that
// was built somewhere else, such as in another container, cannot be told apart.
func (l appList) choose(projDir, cwd, main, script string) (*app, bool) {
	own, found := l.best(script, func(a *app) int {
		deepest := 0
		for _, dir := range a.in(projDir) {
			if main != "" && isInside(main, real(dir)) {
				deepest = max(deepest, len(dir))
			}
		}
		return deepest
	})
	for _, at := range []string{main, real(cwd)} {
		if found || at == "" {
			continue
		}
		own, found = l.best(script, func(a *app) int {
			home := packageDir(resolveFrom(projDir, a.dirs[0]), projDir)
			if isInside(at, real(home)) {
				return len(home)
			}
			return 0
		})
	}
	known := main != "" && isInside(main, real(projDir))
	return own, own != nil || !found && !known
}

// best returns the app that matches with the highest depth. One with a script wins over one without.
// found is also true when apps match but their scripts did not start this program.
func (l appList) best(script string, depth func(*app) int) (best *app, found bool) {
	bestDepth := 0
	for i := range l {
		a := &l[i]
		n := depth(a)
		if n == 0 {
			continue
		}
		found = true
		if a.script != "" && a.script != script {
			continue
		}
		better := best == nil || n > bestDepth
		if best != nil && (a.script != "") != (best.script != "") {
			better = a.script != ""
		}
		if better {
			best, bestDepth = a, n
		}
	}
	return best, found
}

// mainDir is the directory of the program's main package, or "" if it is not known.
func mainDir(cwd, mainFile string) string {
	// "go test" generates main, and starts it in the directory of the package under test.
	if filepath.Base(mainFile) == "_testmain.go" {
		return real(cwd)
	}
	if !filepath.IsAbs(mainFile) {
		return ""
	}
	return real(filepath.Dir(mainFile))
}

// packageDir is the nearest directory with a go.mod or package.json, from `from` up to but not
// including `stop`, the pinpoint.json directory; `from` if none has one. One at `stop` holds every
// app of a single-module repository, so it says nothing about which app this is.
func packageDir(from, stop string) string {
	for dir := from; dir != stop && isInside(dir, stop); dir = filepath.Dir(dir) {
		for _, name := range []string{"go.mod", "package.json"} {
			if _, err := os.Stat(filepath.Join(dir, name)); err == nil {
				return dir
			}
		}
	}
	return from
}

// commonDir is the deepest directory that holds all of dirs.
func commonDir(dirs []string) string {
	common := dirs[0]
	for _, dir := range dirs {
		for !isInside(dir, common) {
			common = filepath.Dir(common)
		}
	}
	return common
}

// real resolves symbolic links, so a directory reached in two ways is the same one.
func real(dir string) string {
	if resolved, err := filepath.EvalSymlinks(dir); err == nil {
		return resolved
	}
	return dir
}

// skippedSite is the site of a function that is not this app's: calls to it are not recorded.
const skippedSite = ^uint32(0)

// skips reports whether a file belongs to another app only. Every app's code is instrumented.
func (c *Config) skips(file string) bool {
	return insideAny(file, c.otherDirs) && !insideAny(file, c.dirs)
}

func insideAny(file string, dirs []string) bool {
	for _, dir := range dirs {
		if isInside(file, dir) {
			return true
		}
	}
	return false
}
