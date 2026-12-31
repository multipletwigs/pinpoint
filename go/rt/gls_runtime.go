//go:build pinpoint_instrumented

package rt

import "runtime"

// Direct calls into the exported scalar GLS accessors injected into package runtime
// by pinpoint-go-toolexec. Zero //go:linkname, zero GC write barriers, ~2ns per call.

func glsGetCall() uint64             { return runtime.PinpointGetCall() }
func glsSetCall(id uint64) uint64    { return runtime.PinpointSetCall(id) }
func glsGetInbound() uint64          { return runtime.PinpointGetInbound() }
func glsSetInbound(id uint64) uint64 { return runtime.PinpointSetInbound(id) }
func glsEnterRec() bool              { return runtime.PinpointEnterRec() }
func glsExitRec()                    { runtime.PinpointExitRec() }
func registerRuntimeExit(fn func())  { runtime.PinpointOnExit(fn) }
func mainFile() string               { return runtime.PinpointMainFile() }
