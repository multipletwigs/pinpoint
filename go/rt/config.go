package rt

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

type Config struct {
	Enabled  bool
	App      string
	Root     string
	Out      string
	QuietMs  int
	CapBits  uint
	Detail   string // "spine" or "full"
	MinMs    float64
	Snapshot string // "call": values are described when the call is made, for concurrency safety

	// The directories of this app and of the other apps in pinpoint.json. Both are empty without apps.
	dirs, otherDirs []string
}

// projectFile is pinpoint.json, the only place settings come from. The Node.js CLI checks it.
// How much a trace holds is not a setting: "pinpoint detail" changes it on the running app.
type projectFile struct {
	Root string   `json:"root"`
	Out  string   `json:"out"`
	Apps *appList `json:"apps"`
}

func readConfig() Config {
	cwd, _ := os.Getwd()
	return configFor(cwd, mainFile(), os.Getenv("npm_lifecycle_event"))
}

// configFor reads the settings for a program started in cwd by the package script `script`, if any,
// whose main function is in the file `main`.
func configFor(cwd, main, script string) Config {
	projDir, proj := findProject(cwd)
	if proj == nil {
		proj = &projectFile{}
	}

	out := "traces.jsonl"
	if proj.Out != "" {
		out = resolveFrom(projDir, proj.Out)
	}
	if abs, err := filepath.Abs(out); err == nil {
		out = abs
	}

	root := cwd
	if proj.Root != "" {
		root = resolveFrom(projDir, proj.Root)
	}
	if abs, err := filepath.Abs(root); err == nil {
		root = abs
	}

	enabled, name := true, moduleName(cwd)
	var dirs, otherDirs []string
	if proj.Apps != nil {
		var own *app
		own, enabled = proj.Apps.choose(projDir, cwd, mainDir(cwd, main), script)
		for i := range *proj.Apps {
			if a := &(*proj.Apps)[i]; a == own {
				dirs = a.in(projDir)
			} else {
				otherDirs = append(otherDirs, a.in(projDir)...)
			}
		}
		if own != nil {
			name, root = own.name, commonDir(dirs)
		} else {
			otherDirs = nil
		}
	}

	return Config{
		Enabled:  enabled,
		App:      name,
		Root:     root,
		Out:      out,
		QuietMs:  30,
		CapBits:  18, // 262,144 calls
		Detail:   "spine",
		MinMs:    5,
		Snapshot: "call",

		dirs:      dirs,
		otherDirs: otherDirs,
	}
}

func findProject(from string) (string, *projectFile) {
	dir, err := filepath.Abs(from)
	if err != nil {
		return "", nil
	}
	for {
		p := filepath.Join(dir, "pinpoint.json")
		data, err := os.ReadFile(p)
		if err == nil {
			var pf projectFile
			if json.Unmarshal(data, &pf) == nil {
				return dir, &pf
			}
			return "", nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return "", nil
		}
		dir = parent
	}
}

func resolveFrom(base, p string) string {
	if filepath.IsAbs(p) {
		return filepath.Clean(p)
	}
	return filepath.Join(base, p)
}

// moduleName is the last part of the module path in the nearest go.mod, or the program's name.
func moduleName(cwd string) string {
	for dir := cwd; ; {
		data, err := os.ReadFile(filepath.Join(dir, "go.mod"))
		if err == nil {
			for _, line := range strings.Split(string(data), "\n") {
				line = strings.TrimSpace(line)
				if strings.HasPrefix(line, "module ") {
					mod := strings.TrimSpace(strings.TrimPrefix(line, "module "))
					if idx := strings.LastIndexByte(mod, '/'); idx >= 0 {
						return mod[idx+1:]
					}
					return mod
				}
			}
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	if len(os.Args) > 0 {
		return filepath.Base(os.Args[0])
	}
	return "app"
}

func isInside(dir, parent string) bool {
	if dir == parent {
		return true
	}
	sep := string(filepath.Separator)
	return strings.HasPrefix(dir, strings.TrimSuffix(parent, sep)+sep)
}
