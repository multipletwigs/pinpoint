package toolexec

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"

	"usepinpoint.dev/go/v2/internal/astwrap"
	"usepinpoint.dev/go/v2/internal/importcfg"
)

const ModulePrefix = "usepinpoint.dev/go/v2"

// Main executes the -toolexec wrapper for a single Go toolchain invocation.
func Main(rawArgs []string) {
	if len(rawArgs) < 1 {
		fmt.Fprintln(os.Stderr, "pinpoint-go toolexec: missing tool argument")
		os.Exit(2)
	}
	tool := rawArgs[0]
	args := append([]string(nil), rawArgs[1:]...)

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
			fmt.Fprintf(os.Stderr, "pinpoint-go toolexec: compile hook error: %v\n", err)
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
				fmt.Fprintf(os.Stderr, "pinpoint-go toolexec: link hook error: %v\n", err)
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
		fmt.Fprintf(os.Stderr, "pinpoint-go toolexec: %v\n", err)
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

	if pkg == "runtime" {
		return patchRuntimeCompile(args)
	}
	if pkg == "os" {
		return patchOSCompile(args)
	}
	if buildingRT || manifestPath == "" {
		return args, nil, nil
	}
	if strings.HasPrefix(pkg, ModulePrefix) {
		return args, nil, nil
	}
	if pkg == "net/http" {
		return patchNetHTTPCompile(args, manifestPath)
	}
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

// Roots returns the directories whose code is instrumented for a build started in cwd, sorted, and
// the directory they are set from: the one with pinpoint.json, or cwd if there is none.
//
// With apps it is the directories of all of them, whatever cwd is. Packages the apps share are built
// once and cached, so rt chooses the app when the program starts.
func Roots(cwd string) (base string, roots []string) {
	for dir := cwd; ; dir = filepath.Dir(dir) {
		data, err := os.ReadFile(filepath.Join(dir, "pinpoint.json"))
		if err != nil {
			if dir == filepath.Dir(dir) {
				return cwd, []string{cwd}
			}
			continue
		}
		var proj pinpointProject
		if json.Unmarshal(data, &proj) != nil {
			return cwd, []string{cwd}
		}
		for _, raw := range proj.Apps {
			roots = append(roots, appDirsFromRaw(dir, raw)...)
		}
		if len(roots) == 0 && proj.Root != "" {
			roots = appDirsFromRaw(dir, proj.Root)
		}
		if len(roots) == 0 {
			roots = []string{cwd}
		}
		slices.Sort(roots)
		return dir, slices.Compact(roots)
	}
}

// CacheKey names what Roots returns for cwd, for the build cache: Go does not know that the compiled
// code depends on pinpoint.json. It is "" when everything beside pinpoint.json is instrumented, so
// most projects share one cache.
//
// Go's own key has the directory of each package, so relative paths are enough, except when another
// pinpoint.json can cover the same packages: when this one is below the top of its module or workspace.
func CacheKey(cwd string) string {
	base, roots := Roots(cwd)
	var parts []string
	for dir := filepath.Dir(base); ; dir = filepath.Dir(dir) {
		if exists(filepath.Join(dir, "go.mod")) || exists(filepath.Join(dir, "go.work")) {
			parts = append(parts, "in "+relative(dir, base))
		}
		if dir == filepath.Dir(dir) {
			break
		}
	}
	if len(roots) != 1 || roots[0] != base {
		for _, root := range roots {
			parts = append(parts, relative(base, root))
		}
	}
	return strings.Join(parts, "\n")
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

func relative(base, path string) string {
	rel, err := filepath.Rel(base, path)
	if err != nil {
		return path
	}
	return rel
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
	cwd, err := os.Getwd()
	if err != nil {
		return nil, nil, err
	}
	_, roots := Roots(cwd)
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
			continue
		}
		if !res.Changed {
			continue
		}
		anyChanged = true
		dst := filepath.Join(tmpDir, fmt.Sprintf("%d_%s", idx, filepath.Base(absPath)))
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
