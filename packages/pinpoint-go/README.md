# pinpoint-go

Zero-code-change compile-time execution tracer for Go, producing the exact same `.jsonl` trace format and `.meta.json` read by the Pinpoint CLI (`pinpoint list`, `show`, `call`, `find`, `top`, `diff`, `detail`, `pause`) and browser viewer (`pinpoint view`).

## Install

### Standalone Go binary (`go install`)

```sh
go install github.com/multipletwigs/pinpoint/packages/pinpoint-go/cmd/pinpoint-go@latest
```

Record any Go app or test suite with no changes to your source files or `go.mod`:

```sh
pinpoint-go run go run .
pinpoint-go run go test -race -v ./...
pinpoint-go run air
```

Then read traces with Pinpoint:

```sh
npx usepinpoint list
npx usepinpoint show
npx usepinpoint view
```

### Through `usepinpoint` (Node.js + Go monorepos)

`usepinpoint` installs the `pinpoint-go` release it was tested with on the first run that uses Go, and keeps it in your user cache directory. A `pinpoint-go` on your `PATH` is used instead if it is that same release:

```sh
npx usepinpoint run go run .
npx usepinpoint run go test -race ./...
```

## How it works

`pinpoint-go` is a single self-contained multi-call binary (zero third-party Go dependencies) that embeds its stdlib-only tracing runtime (`rt/`):

1. **Shim mode (`go`)**: Prepended to `PATH` via a cached symlink. Passes non-build commands (`go env`, `go list`, `go mod`, `go fmt`, etc.) through untouched, pre-compiles the embedded `rt` package into an isolated `GOCACHE`, and wraps `go build`, `go run`, `go test`, and `go install` with `-toolexec`.
2. **Toolexec mode (`pinpoint-go-toolexec`)**:
   - Patches `runtime/runtime2.go` and `runtime/proc.go` (`newproc1`) to add scalar `uint64` goroutine-local storage inherited across `go` statements with zero GC write barriers and zero `//go:linkname` directives.
   - Patches `os/proc.go` (`os.Exit`) to flush in-flight traces before exit.
   - Patches `net/http` (`serverHandler.ServeHTTP` and `(*Transport).RoundTrip`) to trace incoming HTTP requests and outgoing HTTP calls with up to 64 KB of request and response bodies.
   - Rewrites user packages under the `root` or `apps` in `pinpoint.json` using byte-offset AST splicing so original source line numbers remain intact.
   - Patches `-importcfg` and `importcfg.link` so `rt` links cleanly without touching `go.mod`.

## Local development

```sh
cd packages/pinpoint-go
make build
make test
```

In this repository `pinpoint run` builds and uses the recorder from this directory.

## Release

The Go recorder has its own version. Pushing a tag is the whole release:

```sh
git tag -m "pinpoint-go 0.2.0" packages/pinpoint-go/v0.2.0
git push origin packages/pinpoint-go/v0.2.0
```

Then set `GO_RECORDER` in `packages/pinpoint/src/go.ts` to that version, so the next `usepinpoint` release uses it. A published version cannot be changed. From v2 the module path has to end in `/v2`.
