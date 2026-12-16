package rt

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strconv"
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
	Snapshot string // "call" (default in Go for concurrency safety) or "shallow"
}

type projectFile struct {
	Root string                 `json:"root"`
	Out  string                 `json:"out"`
	Apps map[string]interface{} `json:"apps"`
}

func readConfig() Config {
	cwd, _ := os.Getwd()
	projDir, proj := findProject(cwd)

	out := os.Getenv("PINPOINT_OUT")
	if out == "" && proj != nil && proj.Out != "" {
		out = resolveFrom(projDir, proj.Out)
	}
	if out == "" {
		out = "traces.jsonl"
	}
	if abs, err := filepath.Abs(out); err == nil {
		out = abs
	}

	root := os.Getenv("PINPOINT_ROOT")
	if root != "" {
		parts := filepath.SplitList(root)
		if len(parts) > 0 && parts[0] != "" {
			root = parts[0]
		}
	} else if proj != nil && proj.Root != "" {
		root = resolveFrom(projDir, proj.Root)
	} else {
		root = cwd
	}
	if abs, err := filepath.Abs(root); err == nil {
		root = abs
	}

	app := os.Getenv("PINPOINT_APP")
	if app == "" {
		app = detectAppName(cwd, projDir, proj)
	}

	quietMs := envInt("PINPOINT_QUIET_MS", 30)
	if quietMs <= 0 {
		quietMs = 30
	}
	capBits := envInt("PINPOINT_CAP_BITS", 18) // 262,144 calls default in Go
	if capBits < 8 || capBits > 24 {
		capBits = 18
	}
	detail := os.Getenv("PINPOINT_DETAIL")
	if detail != "full" {
		detail = "spine"
	}
	minMs := envFloat("PINPOINT_MIN_MS", 5.0)
	if minMs < 0 {
		minMs = 5.0
	}
	snap := os.Getenv("PINPOINT_SNAPSHOT")
	if snap == "" {
		snap = "call"
	}

	return Config{
		Enabled:  os.Getenv("PINPOINT_DISABLED") != "1",
		App:      app,
		Root:     root,
		Out:      out,
		QuietMs:  quietMs,
		CapBits:  uint(capBits),
		Detail:   detail,
		MinMs:    minMs,
		Snapshot: snap,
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

func envInt(key string, fallback int) int {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return fallback
	}
	return n
}

func envFloat(key string, fallback float64) float64 {
	v := os.Getenv(key)
	if v == "" {
		return fallback
	}
	n, err := strconv.ParseFloat(v, 64)
	if err != nil {
		return fallback
	}
	return n
}
