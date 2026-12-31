package main

import (
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime/debug"
	"strings"
	"syscall"

	"github.com/multipletwigs/pinpoint/packages/pinpoint-go/internal/shim"
	"github.com/multipletwigs/pinpoint/packages/pinpoint-go/internal/toolexec"
)

// version is the release this was installed from (`go install ...@v0.2.0`), or "devel" for a local
// build. The Node.js CLI compares it with the release it needs.
func version() string {
	info, ok := debug.ReadBuildInfo()
	if !ok || !strings.HasPrefix(info.Main.Version, "v") {
		return "devel"
	}
	return strings.TrimPrefix(info.Main.Version, "v")
}

const usage = `pinpoint-go: zero-code-change compile-time execution tracer for Go

Install:
  go install github.com/multipletwigs/pinpoint/packages/pinpoint-go/cmd/pinpoint-go@latest

Usage:
  pinpoint-go run <command> [args...]   Record any Go command (go run, go test, go build, air)
  pinpoint-go shim-dir                  Print path to the cached go shim directory (for PATH)
  pinpoint-go toolexec <tool> [args...] Run as a go -toolexec wrapper directly
  pinpoint-go version                   Print version

Examples:
  pinpoint-go run go run .
  pinpoint-go run go test -race -v ./...
  pinpoint-go run air

Read recorded traces with Pinpoint:
  npx usepinpoint list
  npx usepinpoint show
  npx usepinpoint view
`

func main() {
	// Multi-call dispatch when invoked via cached symlinks `go` or `pinpoint-go-toolexec`.
	invoked := strings.TrimSuffix(filepath.Base(os.Args[0]), ".exe")
	switch invoked {
	case "go":
		shim.Main(os.Args[1:])
		return
	case "pinpoint-go-toolexec":
		toolexec.Main(os.Args[1:])
		return
	}

	if len(os.Args) < 2 {
		fmt.Print(usage)
		return
	}

	switch os.Args[1] {
	case "-h", "--help", "help":
		fmt.Print(usage)
	case "version", "-v", "--version":
		fmt.Printf("pinpoint-go %s\n", version())
	case "toolexec":
		toolexec.Main(os.Args[2:])
	case "shim-dir":
		shimDir, _, err := shim.EnsureLinks()
		if err != nil {
			fmt.Fprintf(os.Stderr, "pinpoint-go: %v\n", err)
			os.Exit(1)
		}
		fmt.Println(shimDir)
	case "run":
		args := os.Args[2:]
		if len(args) > 0 && args[0] == "--" {
			args = args[1:]
		}
		if len(args) == 0 {
			fmt.Fprintln(os.Stderr, `pinpoint-go: run needs a command, e.g. "pinpoint-go run go run ."`)
			os.Exit(2)
		}
		runCommand(args[0], args[1:])
	default:
		fmt.Fprintf(os.Stderr, "pinpoint-go: unknown command %q\n\n%s", os.Args[1], usage)
		os.Exit(2)
	}
}

func runCommand(program string, args []string) {
	shimDir, toolLink, err := shim.EnsureLinks()
	if err != nil {
		fmt.Fprintf(os.Stderr, "pinpoint-go: %v\n", err)
		os.Exit(1)
	}

	env := os.Environ()
	newPath := shimDir + string(os.PathListSeparator) + os.Getenv("PATH")
	env = replaceOrAddEnv(env, "PATH", newPath)
	env = replaceOrAddEnv(env, "PINPOINT_GO_TOOLEXEC", toolLink)

	// Resolve target executable using the updated PATH so `pinpoint-go run go ...` hits our shim.
	resolved := program
	if !strings.ContainsAny(program, `/\`) {
		origPath := os.Getenv("PATH")
		_ = os.Setenv("PATH", newPath)
		if p, err := exec.LookPath(program); err == nil {
			resolved = p
		}
		_ = os.Setenv("PATH", origPath)
	}

	cmd := exec.Command(resolved, args...)
	cmd.Env = env
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr

	if err := cmd.Start(); err != nil {
		fmt.Fprintf(os.Stderr, "pinpoint-go: could not start %s: %v\n", program, err)
		os.Exit(127)
	}

	sigCh := make(chan os.Signal, 2)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM, syscall.SIGHUP)
	go func() {
		for sig := range sigCh {
			if cmd.Process != nil {
				_ = cmd.Process.Signal(sig)
			}
		}
	}()

	err = cmd.Wait()
	signal.Stop(sigCh)
	close(sigCh)
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			os.Exit(ee.ExitCode())
		}
		os.Exit(1)
	}
}

func replaceOrAddEnv(env []string, key, val string) []string {
	prefix := key + "="
	for i, e := range env {
		if strings.HasPrefix(e, prefix) {
			env[i] = prefix + val
			return env
		}
	}
	return append(env, prefix+val)
}
