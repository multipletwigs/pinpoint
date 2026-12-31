package shim

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	pinpointgo "usepinpoint.dev/go/v2"
	"usepinpoint.dev/go/v2/internal/astwrap"
	"usepinpoint.dev/go/v2/internal/importcfg"
	"usepinpoint.dev/go/v2/internal/toolexec"
)

// EnsureLinks creates cached multi-call symlinks (shim/go and pinpoint-go-toolexec)
// pointing at the running pinpoint-go binary, returning (shimDir, toolexecPath).
func EnsureLinks() (string, string, error) {
	self, err := os.Executable()
	if err != nil {
		return "", "", err
	}
	self, _ = filepath.EvalSymlinks(self)
	selfHash := hashFile(self)

	base := cacheBaseDir()
	binRoot := filepath.Join(base, "links-"+selfHash)
	shimDir := filepath.Join(binRoot, "shim")
	if err := os.MkdirAll(shimDir, 0o755); err != nil {
		return "", "", err
	}
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	goLink := filepath.Join(shimDir, "go"+ext)
	toolLink := filepath.Join(binRoot, "pinpoint-go-toolexec"+ext)
	if err := ensureLink(self, goLink); err != nil {
		return "", "", err
	}
	if err := ensureLink(self, toolLink); err != nil {
		return "", "", err
	}
	return shimDir, toolLink, nil
}

func ensureLink(target, link string) error {
	if dst, err := os.Readlink(link); err == nil && dst == target {
		return nil
	}
	_ = os.Remove(link)
	if err := os.Symlink(target, link); err == nil {
		return nil
	}
	// Fallback for filesystems without symlink support: copy binary.
	data, err := os.ReadFile(target)
	if err != nil {
		return err
	}
	return os.WriteFile(link, data, 0o755)
}

func cacheBaseDir() string {
	base, err := os.UserCacheDir()
	if err != nil || base == "" {
		base = os.TempDir()
	}
	return filepath.Join(base, "pinpoint-go")
}

// Main runs the `go` PATH shim: intercepts build/run/test/install to inject -toolexec,
// and passes all other go subcommands straight through untouched.
func Main(args []string) {
	realGo, err := findRealGo()
	if err != nil {
		fmt.Fprintf(os.Stderr, "pinpoint-go: cannot locate real go binary: %v\n", err)
		os.Exit(127)
	}

	if len(args) == 0 || !isInstrumentableSubcmd(args[0]) || hasFlag(args[1:], "-toolexec") {
		passthrough(realGo, args, os.Environ())
		return
	}

	toolexecPath := os.Getenv("PINPOINT_GO_TOOLEXEC")
	if toolexecPath == "" {
		_, link, err := EnsureLinks()
		if err != nil {
			fmt.Fprintf(os.Stderr, "pinpoint-go: setup links failed: %v\n", err)
			os.Exit(1)
		}
		toolexecPath = link
	}

	race := hasFlag(args[1:], "-race")
	goEnv, err := queryGoEnv(realGo)
	if err != nil {
		fmt.Fprintf(os.Stderr, "pinpoint-go: go env failed: %v\n", err)
		os.Exit(1)
	}

	rtSrcDir, rtHash, err := ensureEmbeddedRT()
	if err != nil {
		fmt.Fprintf(os.Stderr, "pinpoint-go: extract embedded rt failed: %v\n", err)
		os.Exit(1)
	}

	selfPath, _ := os.Executable()
	selfPath, _ = filepath.EvalSymlinks(selfPath)
	toolHash := hashFile(selfPath)
	cwd, err := os.Getwd()
	if err != nil {
		fmt.Fprintf(os.Stderr, "pinpoint-go: %v\n", err)
		os.Exit(1)
	}
	cacheKey := goEnv.Goversion + "|" + toolHash + "|" + rtHash
	if roots := toolexec.CacheKey(cwd); roots != "" {
		cacheKey += "|" + roots
	}
	cacheKey = shortHash(cacheKey)
	goCache := filepath.Join(cacheBaseDir(), "gocache-"+cacheKey)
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
		if err := buildRTManifest(realGo, toolexecPath, rtSrcDir, goCache, manifestPath, race); err != nil {
			fmt.Fprintf(os.Stderr, "pinpoint-go: failed to prepare runtime archive: %v\n", err)
			os.Exit(1)
		}
	}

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

func ensureEmbeddedRT() (string, string, error) {
	h := sha256.New()
	var files []string
	err := fs.WalkDir(pinpointgo.EmbeddedRT, ".", func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		files = append(files, p)
		data, err := pinpointgo.EmbeddedRT.ReadFile(p)
		if err != nil {
			return err
		}
		_, _ = h.Write([]byte(p))
		_, _ = h.Write(data)
		return nil
	})
	if err != nil {
		return "", "", err
	}
	sum := hex.EncodeToString(h.Sum(nil)[:8])
	dstDir := filepath.Join(cacheBaseDir(), "rt-src-"+sum)
	marker := filepath.Join(dstDir, ".ready")
	if _, err := os.Stat(marker); err == nil {
		return dstDir, sum, nil
	}
	for _, rel := range files {
		data, err := pinpointgo.EmbeddedRT.ReadFile(rel)
		if err != nil {
			return "", "", err
		}
		outPath := filepath.Join(dstDir, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(outPath), 0o755); err != nil {
			return "", "", err
		}
		if err := os.WriteFile(outPath, data, 0o644); err != nil {
			return "", "", err
		}
	}
	_ = os.WriteFile(marker, []byte("ok\n"), 0o644)
	return dstDir, sum, nil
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
	ext := ""
	if runtime.GOOS == "windows" {
		ext = ".exe"
	}
	for _, dir := range filepath.SplitList(os.Getenv("PATH")) {
		if dir == "" {
			continue
		}
		cand := filepath.Join(dir, "go"+ext)
		st, err := os.Stat(cand)
		if err != nil || st.IsDir() {
			continue
		}
		if runtime.GOOS != "windows" && st.Mode()&0o111 == 0 {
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

func buildRTManifest(realGo, toolexecPath, rtSrcDir, goCache, manifestPath string, race bool) error {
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
	cmd.Dir = rtSrcDir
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
	if pkgs[astwrap.RTImportPath] == "" {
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

func shortHash(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:8])
}
