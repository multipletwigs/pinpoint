package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/multipletwigs/pinpoint-go/internal/importcfg"
)

func main() {
	realGo, err := findRealGo()
	if err != nil {
		fmt.Fprintf(os.Stderr, "pinpoint-go: cannot locate real go binary: %v\n", err)
		os.Exit(127)
	}

	args := os.Args[1:]
	if len(args) == 0 || !isInstrumentableSubcmd(args[0]) || hasFlag(args[1:], "-toolexec") {
		passthrough(realGo, args, os.Environ())
		return
	}

	toolexecPath := os.Getenv("PINPOINT_GO_TOOLEXEC")
	goPkgDir := os.Getenv("PINPOINT_GO_DIR")
	if toolexecPath == "" || goPkgDir == "" {
		// Fall back relative to shim binary location: <pkg>/bin/shim/go -> <pkg>/bin/pinpoint-go-toolexec
		if self, err := os.Executable(); err == nil {
			self, _ = filepath.EvalSymlinks(self)
			binDir := filepath.Dir(filepath.Dir(self))
			if toolexecPath == "" {
				toolexecPath = filepath.Join(binDir, "pinpoint-go-toolexec")
			}
			if goPkgDir == "" {
				goPkgDir = filepath.Dir(binDir)
			}
		}
	}

	if _, err := os.Stat(toolexecPath); err != nil {
		fmt.Fprintf(os.Stderr, "pinpoint-go: toolexec binary not found at %s\n", toolexecPath)
		passthrough(realGo, args, os.Environ())
		return
	}

	race := hasFlag(args[1:], "-race")
	goEnv, err := queryGoEnv(realGo)
	if err != nil {
		fmt.Fprintf(os.Stderr, "pinpoint-go: go env failed: %v\n", err)
		os.Exit(1)
	}

	cacheBase, err := os.UserCacheDir()
	if err != nil || cacheBase == "" {
		cacheBase = os.TempDir()
	}
	toolHash := hashFile(toolexecPath)
	rtHash := hashDir(filepath.Join(goPkgDir, "rt"))
	cacheKey := shortHash(goEnv.Goversion + "|" + toolHash + "|" + rtHash)
	goCache := filepath.Join(cacheBase, "pinpoint-go", "gocache-"+cacheKey)
	if err := os.MkdirAll(goCache, 0o755); err != nil {
		fmt.Fprintf(os.Stderr, "pinpoint-go: mkdir gocache: %v\n", err)
		os.Exit(1)
	}

	raceTag := "norace"
	if race {
		raceTag = "race"
	}
	manifestPath := filepath.Join(goCache, fmt.Sprintf("rt-manifest-%s-%s-%s.json", goEnv.GOOS, goEnv.GOARCH, raceTag))

	if !manifestValid(manifestPath) {
		if err := buildRTManifest(realGo, toolexecPath, goPkgDir, goCache, manifestPath, race); err != nil {
			fmt.Fprintf(os.Stderr, "pinpoint-go: failed to prepare runtime archive: %v\n", err)
			os.Exit(1)
		}
	}

	// Build final command: <realGo> <subcmd> -toolexec=<toolexecPath> <rest...>
	finalArgs := make([]string, 0, len(args)+1)
	finalArgs = append(finalArgs, args[0], "-toolexec="+toolexecPath)
	finalArgs = append(finalArgs, args[1:]...)

	env := setEnv(os.Environ(),
		"GOCACHE", goCache,
		"PINPOINT_GO_RT_MANIFEST", manifestPath,
		"PINPOINT_REAL_GO", realGo,
	)
	passthrough(realGo, finalArgs, env)
}

func isInstrumentableSubcmd(sub string) bool {
	switch sub {
	case "build", "run", "test", "install":
		return true
	default:
		return false
	}
}

func hasFlag(args []string, flag string) bool {
	for _, a := range args {
		if a == "--" {
			return false
		}
		if a == flag || strings.HasPrefix(a, flag+"=") {
			return true
		}
	}
	return false
}

func findRealGo() (string, error) {
	if p := os.Getenv("PINPOINT_REAL_GO"); p != "" {
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p, nil
		}
	}
	self, _ := os.Executable()
	selfReal, _ := filepath.EvalSymlinks(self)
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if dir == "" {
			continue
		}
		cand := filepath.Join(dir, "go")
		st, err := os.Stat(cand)
		if err != nil || st.IsDir() || st.Mode()&0o111 == 0 {
			continue
		}
		candReal, _ := filepath.EvalSymlinks(cand)
		if candReal == selfReal || cand == self {
			continue
		}
		return cand, nil
	}
	return "", errors.New("go not found in PATH")
}

type goEnvInfo struct {
	GOOS      string `json:"GOOS"`
	GOARCH    string `json:"GOARCH"`
	Goversion string `json:"GOVERSION"`
}

func queryGoEnv(realGo string) (goEnvInfo, error) {
	cmd := exec.Command(realGo, "env", "-json", "GOOS", "GOARCH", "GOVERSION")
	out, err := cmd.Output()
	if err != nil {
		return goEnvInfo{}, err
	}
	var info goEnvInfo
	if err := json.Unmarshal(out, &info); err != nil {
		return goEnvInfo{}, err
	}
	return info, nil
}

func manifestValid(path string) bool {
	m, err := importcfg.LoadManifest(path)
	if err != nil || len(m.Packages) == 0 {
		return false
	}
	for _, archive := range m.Packages {
		if archive == "" {
			continue
		}
		if _, err := os.Stat(archive); err != nil {
			return false
		}
	}
	return true
}

func buildRTManifest(realGo, toolexecPath, goPkgDir, goCache, manifestPath string, race bool) error {
	args := []string{
		"list",
		"-export",
		"-deps",
		"-json",
		"-tags=pinpoint_instrumented",
		"-toolexec=" + toolexecPath,
	}
	if race {
		args = append(args, "-race")
	}
	args = append(args, "./rt")

	cmd := exec.Command(realGo, args...)
	cmd.Dir = goPkgDir
	cmd.Env = setEnv(os.Environ(),
		"GOCACHE", goCache,
		"PINPOINT_BUILDING_RT", "1",
		"PINPOINT_REAL_GO", realGo,
	)
	var stdout, stderr bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("%v: %s", err, strings.TrimSpace(stderr.String()))
	}

	type listPkg struct {
		ImportPath string `json:"ImportPath"`
		Export     string `json:"Export"`
	}
	pkgs := map[string]string{}
	dec := json.NewDecoder(&stdout)
	for {
		var p listPkg
		if err := dec.Decode(&p); err != nil {
			if errors.Is(err, io.EOF) {
				break
			}
			return fmt.Errorf("decode go list output: %w", err)
		}
		if p.ImportPath != "" && p.Export != "" {
			pkgs[p.ImportPath] = p.Export
		}
	}
	if pkgs["github.com/multipletwigs/pinpoint-go/rt"] == "" {
		return errors.New("rt archive missing from go list -export output")
	}
	return importcfg.SaveManifest(manifestPath, &importcfg.Manifest{Packages: pkgs})
}

func passthrough(realGo string, args []string, env []string) {
	cmd := exec.Command(realGo, args...)
	cmd.Env = env
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			os.Exit(ee.ExitCode())
		}
		fmt.Fprintf(os.Stderr, "pinpoint-go: %v\n", err)
		os.Exit(1)
	}
}

func setEnv(env []string, kv ...string) []string {
	out := make([]string, 0, len(env)+len(kv)/2)
	override := map[string]string{}
	for i := 0; i+1 < len(kv); i += 2 {
		override[kv[i]] = kv[i+1]
	}
	seen := map[string]bool{}
	for _, entry := range env {
		eq := strings.IndexByte(entry, '=')
		if eq > 0 {
			k := entry[:eq]
			if v, ok := override[k]; ok {
				out = append(out, k+"="+v)
				seen[k] = true
				continue
			}
		}
		out = append(out, entry)
	}
	for i := 0; i+1 < len(kv); i += 2 {
		k := kv[i]
		if !seen[k] {
			out = append(out, k+"="+kv[i+1])
		}
	}
	return out
}

func hashFile(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:8])
}

func hashDir(dir string) string {
	h := sha256.New()
	entries, err := os.ReadDir(dir)
	if err != nil {
		return ""
	}
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".go") {
			continue
		}
		data, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			continue
		}
		_, _ = h.Write([]byte(e.Name()))
		_, _ = h.Write(data)
	}
	return hex.EncodeToString(h.Sum(nil)[:8])
}

func shortHash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:8])
}
