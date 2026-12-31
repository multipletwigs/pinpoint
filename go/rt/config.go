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
}

// projectFile is pinpoint.json, the only place settings come from. The Node.js CLI checks it.
// How much a trace holds is not a setting: "pinpoint detail" changes it on the running app.
type projectFile struct {
	Root string                 `json:"root"`
	Out  string                 `json:"out"`
	Apps map[string]interface{} `json:"apps"`
}

func readConfig() Config {
	cwd, _ := os.Getwd()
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

	return Config{
		Enabled:  true,
		App:      detectAppName(cwd, projDir, proj),
		Root:     root,
		Out:      out,
		QuietMs:  30,
		CapBits:  18, // 262,144 calls
		Detail:   "spine",
		MinMs:    5,
		Snapshot: "call",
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
		return p
	}
	return filepath.Join(base, p)
}

func detectAppName(cwd, projDir string, proj *projectFile) string {
	// First check registered apps in pinpoint.json matching cwd.
	if proj != nil && len(proj.Apps) > 0 {
		best := ""
		bestLen := -1
		for name, raw := range proj.Apps {
			var dirs []string
			switch v := raw.(type) {
			case string:
				dirs = []string{v}
			case []interface{}:
				for _, item := range v {
					if s, ok := item.(string); ok {
						dirs = append(dirs, s)
					}
				}
			case map[string]interface{}:
				switch d := v["dirs"].(type) {
				case string:
					dirs = []string{d}
				case []interface{}:
					for _, item := range d {
						if s, ok := item.(string); ok {
							dirs = append(dirs, s)
						}
					}
				}
			}
			if len(dirs) > 0 {
				home := resolveFrom(projDir, dirs[0])
				if isInside(cwd, home) && len(home) > bestLen {
					best = name
					bestLen = len(home)
				}
			}
		}
		if best != "" {
			return best
		}
	}
	// Otherwise read module basename from nearest go.mod.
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
	return strings.HasPrefix(dir, parent+string(filepath.Separator))
}
