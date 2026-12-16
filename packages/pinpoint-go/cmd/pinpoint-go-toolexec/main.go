package main

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/multipletwigs/pinpoint-go/internal/astwrap"
	"github.com/multipletwigs/pinpoint-go/internal/importcfg"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprintln(os.Stderr, "pinpoint-go-toolexec: missing tool argument")
		os.Exit(2)
	}
	tool := os.Args[1]
	args := append([]string(nil), os.Args[2:]...)

	// Pass version/id queries directly to the underlying tool.
	for _, a := range args {
		if a == "-V=full" || a == "-V" {
			execTool(tool, args)
			return
		}
	}

	toolName := strings.TrimSuffix(filepath.Base(tool), ".exe")
	buildingRT := os.Getenv("PINPOINT_BUILDING_RT") == "1"
	manifestPath := os.Getenv("PINPOINT_GO_RT_MANIFEST")

	switch toolName {
	case "compile":
		patchedArgs, cleanup, err := handleCompile(args, buildingRT, manifestPath)
		if cleanup != nil {
			defer cleanup()
		}
		if err != nil {
			fmt.Fprintf(os.Stderr, "pinpoint-go-toolexec: compile hook error: %v\n", err)
			os.Exit(1)
		}
		execTool(tool, patchedArgs)
	case "link":
		if !buildingRT && manifestPath != "" {
			patchedArgs, cleanup, err := handleLink(args, manifestPath)
			if cleanup != nil {
				defer cleanup()
			}
			if err != nil {
				fmt.Fprintf(os.Stderr, "pinpoint-go-toolexec: link hook error: %v\n", err)
				os.Exit(1)
			}
			execTool(tool, patchedArgs)
			return
		}
		execTool(tool, args)
	default:
		execTool(tool, args)
	}
}

func execTool(tool string, args []string) {
	cmd := exec.Command(tool, args...)
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			os.Exit(ee.ExitCode())
		}
		fmt.Fprintf(os.Stderr, "pinpoint-go-toolexec: %v\n", err)
		os.Exit(1)
	}
}

func packageImportPath(args []string) string {
	if p := os.Getenv("TOOLEXEC_IMPORTPATH"); p != "" {
		return p
	}
	for i := 0; i < len(args)-1; i++ {
		if args[i] == "-p" {
			return args[i+1]
		}
	}
	return ""
}

func findImportCfgIndex(args []string) int {
	for i := 0; i < len(args)-1; i++ {
		if args[i] == "-importcfg" {
			return i + 1
		}
	}
	return -1
}

func handleLink(args []string, manifestPath string) ([]string, func(), error) {
	cfgIdx := findImportCfgIndex(args)
	if cfgIdx < 0 {
		return args, nil, nil
	}
	manifest, err := importcfg.LoadManifest(manifestPath)
	if err != nil {
		return nil, nil, err
	}
	tmpDir, err := os.MkdirTemp("", "pinpoint-link-*")
	if err != nil {
		return nil, nil, err
	}
	cleanup := func() { _ = os.RemoveAll(tmpDir) }
	newCfg := filepath.Join(tmpDir, "importcfg.link")
	if err := importcfg.PatchFile(args[cfgIdx], newCfg, manifest); err != nil {
		cleanup()
		return nil, nil, err
	}
	out := append([]string(nil), args...)
	out[cfgIdx] = newCfg
	return out, cleanup, nil
}

func handleCompile(args []string, buildingRT bool, manifestPath string) ([]string, func(), error) {
	pkg := packageImportPath(args)

	// 1. Patch Go's `runtime` package: add scalar GLS fields + newproc1 propagation + exported accessors.
	if pkg == "runtime" {
		return patchRuntimeCompile(args)
	}

	// 2. Patch Go's `os` package: invoke runtime.PinpointRunExit() in os.Exit.
	if pkg == "os" {
		return patchOSCompile(args)
	}

	// While pre-compiling pinpoint-go/rt itself, do not instrument other packages.
	if buildingRT || manifestPath == "" {
		return args, nil, nil
	}

	// Never instrument pinpoint-go itself.
	if strings.HasPrefix(pkg, "github.com/multipletwigs/pinpoint-go") {
		return args, nil, nil
	}

	// 3. Patch `net/http`: inbound ServeHTTP + outbound Transport.RoundTrip.
	if pkg == "net/http" {
		return patchNetHTTPCompile(args, manifestPath)
	}

	// 4. Instrument user packages whose source files lie inside PINPOINT_ROOT.
	return patchUserCompile(args, manifestPath)
}

func patchRuntimeCompile(args []string) ([]string, func(), error) {
	tmpDir, err := os.MkdirTemp("", "pinpoint-runtime-*")
	if err != nil {
		return nil, nil, err
	}
	cleanup := func() { _ = os.RemoveAll(tmpDir) }
	out := append([]string(nil), args...)

	for i, a := range out {
		if !strings.HasSuffix(a, ".go") {
			continue
		}
		base := filepath.Base(a)
		if base != "runtime2.go" && base != "proc.go" {
			continue
		}
		raw, err := os.ReadFile(a)
		if err != nil {
			continue
		}
		var patched []byte
		var changed bool
		if base == "runtime2.go" {
			patched, changed, err = astwrap.PatchRuntime2(a, raw)
		} else {
			patched, changed, err = astwrap.PatchRuntimeProc(a, raw)
		}
		if err != nil {
			cleanup()
			return nil, nil, fmt.Errorf("patch runtime/%s: %w", base, err)
		}
		if changed {
			dst := filepath.Join(tmpDir, base)
			if err := os.WriteFile(dst, patched, 0o644); err != nil {
				cleanup()
				return nil, nil, err
			}
			out[i] = dst
		}
	}
	glsPath := filepath.Join(tmpDir, "pinpoint_gls.go")
	if err := os.WriteFile(glsPath, []byte(astwrap.RuntimeGLSSource), 0o644); err != nil {
		cleanup()
		return nil, nil, err
	}
	out = append(out, glsPath)
	return out, cleanup, nil
}

func patchOSCompile(args []string) ([]string, func(), error) {
	tmpDir, err := os.MkdirTemp("", "pinpoint-os-*")
	if err != nil {
		return nil, nil, err
	}
	cleanup := func() { _ = os.RemoveAll(tmpDir) }
	out := append([]string(nil), args...)
	for i, a := range out {
		if filepath.Base(a) != "proc.go" {
			continue
		}
		raw, err := os.ReadFile(a)
		if err != nil {
			continue
		}
		patched, changed, err := astwrap.PatchOSProc(a, raw)
		if err != nil {
			cleanup()
			return nil, nil, fmt.Errorf("patch os/proc.go: %w", err)
		}
		if changed {
			dst := filepath.Join(tmpDir, "proc.go")
			if err := os.WriteFile(dst, patched, 0o644); err != nil {
				cleanup()
				return nil, nil, err
			}
			out[i] = dst
		}
	}
	return out, cleanup, nil
}

func patchNetHTTPCompile(args []string, manifestPath string) ([]string, func(), error) {
	manifest, err := importcfg.LoadManifest(manifestPath)
	if err != nil {
		return nil, nil, err
	}
	tmpDir, err := os.MkdirTemp("", "pinpoint-http-*")
	if err != nil {
		return nil, nil, err
	}
	cleanup := func() { _ = os.RemoveAll(tmpDir) }
	out := append([]string(nil), args...)

	for i, a := range out {
		if !strings.HasSuffix(a, ".go") {
			continue
		}
		base := filepath.Base(a)
		if base != "server.go" && base != "roundtrip.go" {
			continue
		}
		raw, err := os.ReadFile(a)
		if err != nil {
			continue
		}
		var patched []byte
		var changed bool
		if base == "server.go" {
			patched, changed, err = astwrap.PatchHTTPServer(a, raw)
		} else {
			patched, changed, err = astwrap.PatchHTTPRoundTrip(a, raw)
		}
		if err != nil {
			cleanup()
			return nil, nil, fmt.Errorf("patch net/http/%s: %w", base, err)
		}
		if changed {
			dst := filepath.Join(tmpDir, base)
			if err := os.WriteFile(dst, patched, 0o644); err != nil {
				cleanup()
				return nil, nil, err
			}
			out[i] = dst
		}
	}

	hooksPath := filepath.Join(tmpDir, "pinpoint_http_hooks.go")
	if err := os.WriteFile(hooksPath, []byte(astwrap.NetHTTPHooksSource), 0o644); err != nil {
		cleanup()
		return nil, nil, err
	}
	out = append(out, hooksPath)

	if cfgIdx := findImportCfgIndex(out); cfgIdx >= 0 {
		newCfg := filepath.Join(tmpDir, "importcfg")
		if err := importcfg.PatchFile(out[cfgIdx], newCfg, manifest); err != nil {
			cleanup()
			return nil, nil, err
		}
		out[cfgIdx] = newCfg
	}
	return out, cleanup, nil
}

type pinpointProject struct {
	Root string         `json:"root"`
	Apps map[string]any `json:"apps"`
}

func appDirsFromRaw(projDir string, raw any) []string {
	var list []string
	switch v := raw.(type) {
	case string:
		list = []string{v}
	case []any:
		for _, item := range v {
			if s, ok := item.(string); ok && s != "" {
				list = append(list, s)
			}
		}
	case map[string]any:
		switch d := v["dirs"].(type) {
		case string:
			list = []string{d}
		case []any:
			for _, item := range d {
				if s, ok := item.(string); ok && s != "" {
					list = append(list, s)
				}
			}
		}
	}
	out := make([]string, 0, len(list))
	for _, p := range list {
		if !filepath.IsAbs(p) {
			p = filepath.Join(projDir, p)
		}
		if abs, err := filepath.Abs(p); err == nil {
			out = append(out, abs)
		}
	}
	return out
}

func rootsFromPinpointJSON(cwd string) []string {
	dir, err := filepath.Abs(cwd)
	if err != nil {
		return nil
	}
	for {
		p := filepath.Join(dir, "pinpoint.json")
		data, err := os.ReadFile(p)
		if err == nil {
			var proj pinpointProject
			if json.Unmarshal(data, &proj) != nil {
				return nil
			}
			if len(proj.Apps) > 0 {
				// If PINPOINT_APP names a registered app, use its dirs directly.
				if named := os.Getenv("PINPOINT_APP"); named != "" {
					if raw, ok := proj.Apps[named]; ok {
						if dirs := appDirsFromRaw(dir, raw); len(dirs) > 0 {
							return dirs
						}
					}
				}
				// Otherwise match the app whose first directory (or go.mod root) holds cwd.
				var bestDirs []string
				bestLen := -1
				for _, raw := range proj.Apps {
					dirs := appDirsFromRaw(dir, raw)
					if len(dirs) == 0 {
						continue
					}
					home := dirs[0]
					if (cwd == home || strings.HasPrefix(cwd, home+string(filepath.Separator))) && len(home) > bestLen {
						bestDirs = dirs
						bestLen = len(home)
					}
				}
				if len(bestDirs) > 0 {
					return bestDirs
				}
				// Fallback: include all registered app dirs so builds from repo root still instrument matching apps.
				var all []string
				for _, raw := range proj.Apps {
					all = append(all, appDirsFromRaw(dir, raw)...)
				}
				return all
			}
			if proj.Root != "" {
				r := proj.Root
				if !filepath.IsAbs(r) {
					r = filepath.Join(dir, r)
				}
				if abs, err := filepath.Abs(r); err == nil {
					return []string{abs}
				}
			}
			return nil
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			return nil
		}
		dir = parent
	}
}

func targetRoots() []string {
	var roots []string
	if env := os.Getenv("PINPOINT_ROOT"); env != "" {
		for _, p := range filepath.SplitList(env) {
			if p == "" {
				continue
			}
			if abs, err := filepath.Abs(p); err == nil {
				roots = append(roots, abs)
			}
		}
	}
	if len(roots) == 0 {
		if cwd, err := os.Getwd(); err == nil {
			if projRoots := rootsFromPinpointJSON(cwd); len(projRoots) > 0 {
				roots = projRoots
			} else {
				roots = append(roots, cwd)
			}
		}
	}
	return roots
}

func shouldInstrumentFile(path string, roots []string) bool {
	if !strings.HasSuffix(path, ".go") {
		return false
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return false
	}
	base := filepath.Base(abs)
	if strings.HasPrefix(base, "_cgo_") || base == "_testmain.go" {
		return false
	}
	if strings.Contains(abs, string(filepath.Separator)+"vendor"+string(filepath.Separator)) {
		return false
	}
	if strings.Contains(abs, string(filepath.Separator)+"node_modules"+string(filepath.Separator)) {
		return false
	}
	for _, r := range roots {
		if abs == r || strings.HasPrefix(abs, r+string(filepath.Separator)) {
			return true
		}
	}
	return false
}

func patchUserCompile(args []string, manifestPath string) ([]string, func(), error) {
	roots := targetRoots()
	var candidates []int
	for i, a := range args {
		if strings.HasPrefix(a, "-") {
			continue
		}
		if shouldInstrumentFile(a, roots) {
			candidates = append(candidates, i)
		}
	}
	if len(candidates) == 0 {
		return args, nil, nil
	}

	manifest, err := importcfg.LoadManifest(manifestPath)
	if err != nil {
		return nil, nil, err
	}

	tmpDir, err := os.MkdirTemp("", "pinpoint-user-*")
	if err != nil {
		return nil, nil, err
	}
	cleanup := func() { _ = os.RemoveAll(tmpDir) }
	out := append([]string(nil), args...)
	anyChanged := false

	for idx, argPos := range candidates {
		origPath := out[argPos]
		absPath, err := filepath.Abs(origPath)
		if err != nil {
			absPath = origPath
		}
		raw, err := os.ReadFile(absPath)
		if err != nil {
			continue
		}
		res, err := astwrap.RewriteUserFile(absPath, raw)
		if err != nil {
			// If a file cannot be parsed (e.g. non-standard generated file), leave it untouched.
			continue
		}
		if !res.Changed {
			continue
		}
		anyChanged = true
		dst := filepath.Join(tmpDir, fmt.Sprintf("%d_%s", idx, filepath.Base(absPath)))
		// Prepend //line so stack traces, runtime.Caller, and debug info point to the exact original path!
		withLine := append([]byte(fmt.Sprintf("//line %s:1\n", absPath)), res.Code...)
		if err := os.WriteFile(dst, withLine, 0o644); err != nil {
			cleanup()
			return nil, nil, err
		}
		out[argPos] = dst
	}

	if !anyChanged {
		cleanup()
		return args, nil, nil
	}

	if cfgIdx := findImportCfgIndex(out); cfgIdx >= 0 {
		newCfg := filepath.Join(tmpDir, "importcfg")
		if err := importcfg.PatchFile(out[cfgIdx], newCfg, manifest); err != nil {
			cleanup()
			return nil, nil, err
		}
		out[cfgIdx] = newCfg
	}
	return out, cleanup, nil
}
