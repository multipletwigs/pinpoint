# pinpoint-go

Zero-code-change compile-time execution tracer for Go, producing the exact same `.jsonl` trace format and `.meta.json` read by the Pinpoint CLI (`pinpoint list`, `show`, `call`, `find`, `top`, `diff`, `detail`, `pause`) and browser viewer (`pinpoint view`).

## How it works

1. **`cmd/pinpoint-go-shim` (`bin/shim/go`)**: Prepended to `PATH` by `pinpoint run`. Passes non-build commands (`go env`, `go list`, `go mod`, `go fmt`, etc.) through untouched, and wraps `go build`, `go run`, `go test`, and `go install` with `-toolexec` and an isolated `GOCACHE`.
2. **`rt` (`github.com/multipletwigs/pinpoint-go/rt`)**: A zero-dependency, stdlib-only Go tracing runtime pre-compiled against the instrumented `runtime` package and injected into `importcfg` and `importcfg.link` with **no changes to the target app's `go.mod` or source files**.
3. **`cmd/pinpoint-go-toolexec` (`bin/pinpoint-go-toolexec`)**:
   - Patches `runtime/runtime2.go` and `runtime/proc.go` (`newproc1`) to add scalar `uint64` goroutine-local storage (`pinpointCall`, `pinpointInbound`, `pinpointInRec`) inherited across `go` statements with zero GC write barriers and zero `//go:linkname` directives.
   - Patches `os/proc.go` (`os.Exit`) to flush in-flight traces before exit.
   - Patches `net/http` (`serverHandler.ServeHTTP` and `(*Transport).RoundTrip`) to trace incoming HTTP requests and outgoing HTTP calls with up to 64 KB of request and response bodies.
   - Rewrites user packages under `PINPOINT_ROOT` using byte-offset AST splicing so original source line numbers remain intact.

## Build & Test

```sh
cd packages/pinpoint-go
make build
make test
```

## Use with `pinpoint run`

Once built, `pinpoint run` automatically detects `packages/pinpoint-go/bin` and instruments Go commands alongside Node.js:

```sh
cd examples/go-server
node ../../packages/pinpoint/dist/cli.js run go run .
node ../../packages/pinpoint/dist/cli.js run go test -race -v ./...
```
