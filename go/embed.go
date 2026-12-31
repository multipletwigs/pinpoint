package pinpointgo

import "embed"

// EmbeddedRT bundles the stdlib-only rt package and go.mod so a single `go install`
// binary can compile rt.a against the user's local Go toolchain with zero external files.
//
//go:embed go.mod rt/apps.go rt/config.go rt/control.go rt/edges.go rt/gls_runtime.go rt/gls_stub.go rt/preview.go rt/runtime.go rt/types.go
var EmbeddedRT embed.FS
