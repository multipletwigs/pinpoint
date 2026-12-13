# Roadmap

What is planned after the Node.js version ships. Nothing here is started unless it says so.

## Ship the Node.js version first

- Automated tests: fixture apps recorded and compared against expected traces.
- Stray one-call traces (a callback that ran one quick function) counted, not listed.
- `pinpoint clear --except <traces>`: keep the traces already cited.
- `--json` on `pinpoint show` and `pinpoint call`, for analysis the CLI does not do.
- A warning when a `pinpoint detail --fn` rule has matched nothing for a while.
- Database and Redis commands as recorded I/O (today only outgoing HTTP is).
- Linking a request to the worker job and the other services that finish it.
- The recorder's own frame removed from async stack traces.
- The viewer shows request bodies and full values.

## Bundled servers (Next.js)

`next dev` with Turbopack works (tried on Next.js 16): pages, route handlers and middleware are recorded under their request, named after the original files. Still to do:

- `next build` and `next start`: the production build has no source maps by default, so nothing is recorded. Decide whether to support it (`productionBrowserSourceMaps` does not cover the server) or say it is for development.
- Webpack mode, the Pages Router and other bundlers that write a separate `.map` (Vite SSR, esbuild, tsup): expected to work the same way, not tried.
- After a hot reload the rewritten chunk loads again and its functions are listed a second time in the meta file. Check a long editing session.
- The framework's error overlay reads the same maps: lines are right, columns on rewritten lines are off.
- A request whose response streams for more than 10 seconds is written in parts.

## A written trace file format

The format is whatever `runtime.ts` emits. Before a second recorder exists it needs a spec, since every later change then costs once per recorder. The CLI is already independent of the language that wrote the file.

## Other languages

In the order they look worth doing. The difficulty notes are estimates, not findings.

- **Python.** Looks easiest: the interpreter reports calls and returns (`sys.monitoring`, 3.12 and later) and `contextvars` follows async calls, so no code is rewritten.
- **Go.** No runtime hook, so source is rewritten at build time (`go build -toolexec`). Linking calls across goroutines is the open problem: there is no goroutine-local storage.
- **Rust: investigate recording through a debugger.** Debug info describes every type, so arguments can be read without `Debug` and without changing the build. To find out:
  - the cost of a breakpoint per call and return, and how far selecting functions or modules gets;
  - how to turn the polls of an `async fn` back into one call with a duration;
  - record then replay (`rr`, Linux only): record cheaply, extract the call tree offline;
  - kernel probes (uprobes with eBPF, DTrace on macOS): cheaper per call, weaker on values.
  
  First step: a research note against primary sources (LLDB scripting, `rr`, Rust debug info) and a prototype on a small async program that measures per-call cost.

## Browser apps

Record a frontend the same way: calls, arguments, results, and the requests a click led to. See the open questions before starting:

- Rewrite modules in the dev server (a Vite plugin running the same transform) in place of Node's load hook.
- The browser has no way to follow a call across an `await` without patching promises, which the recorder does not do. What starts a trace (a click, a navigation, a render pass) and what joins it needs its own design.
- Traces leave the page through the dev server, which appends them to the same file.
- Outgoing requests: the browser has no diagnostics channel, so bodies mean wrapping `fetch`.
- A header on outgoing requests would join a click's trace to the API trace it caused.
