# Pinpoint reference

Everything the short [README](../README.md) leaves out.

Records what a Node.js or Go process did, call by call: every function call with its arguments, return value or error and timing, plus the HTTP requests it made with their bodies. Each incoming request becomes one trace, and so does each piece of work no request started: a cron tick, a timer, a queue job. A CLI prints traces in a compact form written for an AI agent to read.

No app files change on disk. The Node.js recorder rewrites your modules as Node loads them; the Go recorder rewrites your packages as they are compiled. Both write the same trace file, so every command below reads either. How the Go recorder works, and how to use it without npm, is in [its README](https://github.com/multipletwigs/pinpoint/blob/main/go/README.md). Where this page describes how something is recorded, it means Node.js unless it says Go.

## Use

```sh
npm install --save-dev usepinpoint    # or: pnpm add -D usepinpoint
```

`pinpoint` below is the command the package installs: `npx pinpoint`, `pnpm pinpoint`, or plain `pinpoint` inside a package script. To try it without installing, use the package's name: `npx usepinpoint run node server.js` (a bare `npx pinpoint` in a project without it fetches an unrelated package). Working on Pinpoint itself: `pnpm install && pnpm build`, then `node packages/pinpoint/dist/cli.js`.

| Command | What it answers |
| --- | --- |
| `pinpoint run <command>` | Record: run a command (`pinpoint run pnpm dev`) with the recorder loaded into every Node.js and Go process it starts. |
| `pinpoint list` | What happened: one numbered line per trace. |
| `pinpoint show [<trace>]` | What a request did: its call tree. |
| `pinpoint human [<trace>]` | The same trace for a person: its calls grouped into named spans. |
| `pinpoint call [<trace>] <n>` | What went in and out of call `#n`, in full. |
| `pinpoint find <text> [<trace>]` | Where a value appears: an address, an id, any text. |
| `pinpoint top [<trace>]` | Where the calls went: totals per function or directory, and who set them off. |
| `pinpoint diff <trace> <trace>` | What differs between two traces: a failing run and a passing one, or before and after a change. |
| `pinpoint detail full` | Write every call of the next trace, the counted ones included. |
| `pinpoint clear` | Start clean: delete the recorded traces. |
| `pinpoint pause <app>` | Stop writing one app's traces for now; `pinpoint resume` starts again. |
| `pinpoint view` | The traces as a page in the browser. |

`<trace>` is a number from `pinpoint list`, part of a request URL (or, for work no request started, of its function name), or `last` (the default). `pinpoint --help` has every flag and explains the notation; an agent needs nothing else to use the tool. It opens with what to do first, and `pinpoint <command> --help` prints one command's part. If the project has an `AGENTS.md` or `CLAUDE.md`, `pinpoint run` keeps a short block in it (between `<!-- BEGIN:pinpoint-agent-rules -->` and `<!-- END:pinpoint-agent-rules -->`) so the agent knows the project is recorded and looks at the trace before it reasons from the code. It never creates the file. `"agentRules": false` in `pinpoint.json` turns it off. This reference ships in the package, at `node_modules/usepinpoint/dist/docs/reference.md`.

### Investigating something

Record the behaviour yourself. Traces already in the file come from other runs and possibly other code.

```sh
pinpoint run node server.ts         # once: start the app with the recorder loaded
pinpoint clear                      # before reproducing a problem
                                  # send the request, or do whatever sets the behaviour off
pinpoint list                       # your run is all that is listed
pinpoint list --last 10 --since 5m  # the newest few, or a time window
pinpoint show /orders               # or: pinpoint show 3
pinpoint show 3 --under 7           # only call #7 and what is under it
pinpoint show 3 --fn settleLegs,quote   # only calls to those functions
pinpoint show 3 --io                # only the outgoing HTTP requests
pinpoint call 3 7                   # everything recorded for call #7
pinpoint find acct_123              # every trace and call that value appears in
```

### Reading a trace

```
toy  GET /?org=acme → 400  8/11 calls
  #1–#3 createServer→ › run→ › route  2ms  (+1 counted calls; --under 1 --all)
    #4 postTransfer toy.ts:95(…) ✗ from #5  8ms
      #5 withSpan :17("service", ƒ anon) ✗ Error: org acme over limit  8ms
        #6 withSpan("service")→ :97()  2ms
          #7 createTransfer :51("acme", 14) ✗ Error: org acme over limit  7ms
            #8 quote :40() → 42  7ms
              ⇢ GET http://127.0.0.1:48211/price → 200  +1.9ms 5ms
                res {"price":42}
            checkLimits :46 ×1 ("acme") → false  3ms
```

- `#1–#3 a › b › c` is a chain of calls that each only called the next.
- `:51` is line 51 of the file named on the line above.
- A time is the call's whole duration; it is left out under 1 ms.
- `(…)` is arguments with nothing readable in them.
- `✗` marks a call that threw (`✗ from #5`: what call `#5` threw first), `⇢` an outgoing HTTP request, with the start of its request and response body below.
- `name ×N` is N quick calls that were counted, with the first and last as samples.
- `(+64 inside those: leaf ×40, twig ×20, +4 more)` is what those quick calls went on to call: up to five functions by number of calls (three in the short form), as counts with no values.

A trace with a dozen or more written calls starts with up to four lines: where it threw, its slowest calls, its outgoing requests and what was still running, each with the `#n` to open.

`pinpoint show --all` prints every call on its own line with start offsets and exact times.

### Grouping calls for a person

`pinpoint human` keeps a second view of a trace: its calls grouped into spans, each with a title and a description in plain words. An agent that has read the trace writes it, as JSON on stdin:

```sh
pinpoint human 12 <<'EOF'
{
  "summary": "Checkout applied a 10x discount and failed charging the card.",
  "spans": [
    { "title": "Apply SPRING10 discount", "description": "findRate returned 10 instead of 0.10.", "calls": ["6-7"], "status": "warn" },
    { "title": "Charge card", "description": "POST /charge returned 503.", "calls": ["8-9"], "status": "error" }
  ]
}
EOF
pinpoint human 12               # print the saved spans
pinpoint human 12 --expand 2    # with the calls inside span 2; "all" for every span
pinpoint human 12 --clear       # remove them
```

Times, errors and requests are computed from the recorded calls, not taken from the JSON. The viewer shows the same spans; "Raw calls" there switches back to the tree, and on a trace without spans "Group with agent" copies a prompt that asks for them. They are kept beside the trace file, in `<file>.human.json`, until their trace is cleared.

### Where the calls went

When a trace makes far more calls than its job suggests, `pinpoint top` finds where they are and what sets them off:

```sh
pinpoint top 3 --dirs               # calls per directory, and how often each was called into
pinpoint top 3 --callers src/audit  # which calls came into that directory from outside
pinpoint top 3 --callers redact     # who called that function, and how many calls each set off
pinpoint top 3 --without src/audit  # the rest, once that part is ruled out
pinpoint top 3 --under 7            # the same totals for call #7 and what is under it
```

A normal trace names only the calls it keeps; the rest are counted. `top` says when that leaves calls out of its rows and prints the `pinpoint detail full` command that records the request in full.

`top all` counts every trace together, and `--since` or `--last` (as in `pinpoint list`) chooses which. With `--fn` and `--by`, it counts one function's calls by what they were given or returned, so "how many of these were dropped, and of which kind" needs no script:

```sh
pinpoint top all --since 10m                          # where the calls went, across every recent trace
pinpoint top all --fn filter --by result              # what filter returned: null 1062, {…} 82
pinpoint top all --fn src/stream.ts:295 --by type,result  # by the type field of its arguments, and the result
```

`--by result` groups by kind: a short value as is, an object as `{…}`, an error as `threw` and its first line. Any other word is a field name, looked up in the arguments and then in the result. A name that several functions share is refused with the list of them, to pick one by `file:line`. Calls that were only counted kept no values; `top` says how many, and which `pinpoint detail full --fn` command writes them.

`--threw` lists what went wrong, counted where it began: calls that threw while nothing under them did, and generators that did not finish, which is how a failure or an interruption shows in Effect code. Rows are grouped by function and error, and each ends with a `pinpoint call` that opens one of them:

```sh
pinpoint top all --threw --since 10m   # 1  filterEvent events.ts:30  —  Error: closed stream  —  pinpoint call 4 6
```

### What becomes a trace

- **A request:** every call made while handling one incoming HTTP request.
- **Startup:** everything that runs with no caller while the process starts is gathered into one `[startup]` trace. Startup ends at the first request, after a second with no new top-level call, or five seconds after the recorder loaded, whichever comes first.
- **Stopping:** traces still in flight are written when the process exits, including when Ctrl-C or a `kill` ends it and the app has no handler of its own for that signal.
- **Background work:** each timer or cron tick, queue job or event handler that no request started. `pinpoint list` shows it as `[background]` with the name of the first named function it called, and `pinpoint show <part of that name>` opens it.

A request's trace is written about 30 ms after its response has finished and its last call is done; other traces, about 30 ms after their last call. Traces still open when the process exits are written then, with unfinished calls marked `open`.

### Generators and Effect

A generator function is recorded as one call, from its first `next()` to its return. The time it spends suspended at a `yield` counts toward it, as an `await` does for an async function.

Code written with [Effect](https://effect.website) is generators that Effect's fiber loop drives, with none of your functions on the stack between them. The recorder follows the fiber, so a trace nests the way the code reads: an `Effect.gen` or `Effect.fn` body, the generators it yields to, the callbacks Effect runs for it (`Effect.map`, `Effect.sync`) and the fibers it forks with `concurrency`. `Effect.fn("charge")(function* …)` is listed as `charge`, `const main = Effect.gen(function* …)` as `main`, and an unnamed `Effect.gen` block inside `checkout` as `checkout.gen`.

Three notes appear on generator calls:

- `[did not finish]`: a failure or an interruption passed through the generator, so it was never run to its end. Effect drops a generator this way when an effect it yielded fails.
- `[still running]`: it was suspended when the trace was written. A trace whose only unfinished calls are suspended generators is written after a second with nothing running.
- `[resumed after 5003ms]`: it carried on after its trace was written, or after startup ended or its request was answered. The rest of it is a new trace, which starts with the suspended generators it is inside. A loop that sleeps between rounds gives one trace per round this way, and a trace older than five seconds is cut the same way the next time nothing in it is running.

Callbacks a fiber runs outside any generator (the stages of a stream, say) are gathered into one trace per burst of that fiber's work, under a `fiber` line. A handler that only wakes a fiber, such as the reply to a database query, leaves no trace of its own: the work it sets off is in the trace of the generator that was waiting.

Tried with Effect 4.2; Effect 3 is not followed. Async generators are not recorded yet.

### Next.js and other bundled servers

A bundler runs its own output, not your files. When a loaded file has a source map beside it (a separate `.map` file, as `next dev` writes into `.next`), the recorder reads the map and records only the functions that come from your source, under their original file and line. The framework's code and the packages bundled with it are left alone. Register the app by its source directory, as below (`"web": "apps/web/src"`); the build folder needs no entry.

A framework that starts your code for one request in several places (a layout, a page, each server component) gets one trace per request, with a `request` line at the top standing for the request itself.

Tried with `next dev` on Next.js 16 (Turbopack): pages, route handlers and middleware. A production build (`next build`, `next start`) has no server source maps, so nothing is recorded there.

### Several apps

A `pinpoint.json` in the directory you run from, or one above it, sets where traces go and which processes are recorded. Paths are relative to that file.

```json
{
  "out": ".pinpoint/traces.jsonl",
  "apps": {
    "api": { "dirs": ["apps/api/src", "packages"], "script": "dev" },
    "worker": { "dirs": ["apps/api/src", "packages"], "script": "dev:worker" },
    "proxy": "apps/proxy"
  }
}
```

- With `apps`, only processes started in the package that holds an app's first directory are recorded, under that name. Code in all of the app's directories is recorded. Every other process loads the recorder and does nothing.
- Two apps that share a directory (an API and a worker) are told apart by the package script that starts each: `"worker": { "dirs": ["apps/api/src", "packages"], "script": "dev:worker" }`. An app with a `script` is only recorded for processes that script started.
- A Go program is the app whose directories hold its `main` package, wherever it was built or started: with `"api": ["cmd/api", "internal"]`, `go run ./cmd/api` in the top directory is `api`. So list the directory of the `main` package. If no app has it, the program is the app whose first directory is in the same Go module or npm package, below the directory of `pinpoint.json`. A `script` works as above, so that app is not recorded under a plain `go run`. A binary that was built outside the project and matches no app is recorded all the same.
- To record on every `pnpm dev`, put `pinpoint run` in front of the script's command, and keep the old command under another name for a run without recording:
  ```json
  "dev": "pinpoint run turbo run dev",
  "dev:plain": "turbo run dev"
  ```
- `pinpoint list` shows the app on each line; `--app <name>` filters `list`, `show`, `human`, `call`, `find`, `top`, `diff` and `view`, and pins a `pinpoint detail` rule to one app.
- For a single app, `{ "root": "src" }` is enough. The `pinpoint.json` that `pinpoint run` writes where there is none records code under the directory it was run in, and names the app after the package the process was started from.

### More detail on the next trace

Quick calls are counted, not written. To have them written for one trace, ask the running recorder and send the request again; no restart is needed:

```sh
pinpoint detail full --fn createTransfer --url /transfers
pinpoint detail          # rules still waiting
pinpoint detail off
```

The rule applies to the next matching trace only (`--count` for more). `full` without `--fn` writes every call of the trace; `--min-ms 1` lowers the slow-call threshold instead.

Say which trace you mean, or the next trace from any process uses the rule up. `--url` picks a request and `--app` one app. A `--fn` rule waits for the next trace that calls that function, which is how to target work that has no URL:

```sh
pinpoint detail full --fn refreshMetrics --app worker   # the next cron tick that runs it
```

### Pausing an app

A worker that ticks every second fills the list while you are looking at the api. Stop writing its traces, and start again, without restarting anything:

```sh
pinpoint pause worker     # the worker keeps running; its traces are not written
pinpoint pause            # what is paused
pinpoint resume worker    # or "pinpoint resume" for every app
```

The viewer has the same switch: one button per app above the trace list. A paused app's calls are still counted in memory, so resuming needs no restart, but nothing is written and no `pinpoint detail` rule is used up. Traces already in the file stay.

### Viewer

`pinpoint view` opens a page in the browser that lists the traces, newest first and new ones as they are written, and shows each as a tree. Click a call to pick it; "Show values" on the line under the tree opens its arguments, its result and the bodies of the requests it made, in full, and stays open or closed as you left it.

```sh
pinpoint view                # the newest trace
pinpoint view /orders        # the newest trace whose URL contains /orders
pinpoint view --app api      # filter the trace list to one or more services (comma-separated)
pinpoint view --port 5000 --no-open
```

When more than one service is registered in `pinpoint.json` or present in the trace file, the filter dropdown at the top of the trace list filters by one or more services without pausing recording, and stays in the URL (`?app=api,worker`).

"Clear traces" at the top deletes the recorded traces, as `pinpoint clear` does; it asks once more before it does.

**Reading the tree.** Calls that each only called the next (a stack of middleware) share one line, `#1–#14 fetch › use › requestId › …`, as in `pinpoint show`, and a call in the run that was given something readable keeps its arguments beside its name; the arrow opens the run up and each name in it can be clicked.

The quick calls under a call (the `×N` lines of `pinpoint show`) are one closed line, `▸ 12 quick calls`, which opens into a row per function. A callback passed to something built in (`map→`, `then→`, `setTimeout→`) is set in grey italics, so the functions the app names stand out.

A trace opens with every written call shown and each chain folded into one line. **Expand all**, under the timeline, puts each call of a chain on its own line; **Collapse** folds them again.

**Scrubbing.** The strip above the tree is the whole trace in time. Move over it and the tree follows to what was running at that moment. Drag across it to select a stretch of time: the calls made in it are picked (the first 30) and the rest fade. A click on the strip clears the selection.

**Asking an agent.** The box under the tree is about the trace, or about the calls you picked: click one, Cmd-click (Ctrl-click) to add or remove another, Shift-click to pick every call shown from the last one clicked to this one. Hold Cmd (Ctrl) and drag a box, as on a canvas, to pick every row it touches; a new box starts over, and with Shift held it adds. A click on empty space lets go of what is picked. Type a question and press Enter (or press the copy shortcut with no text selected): the page copies a short message to paste into your agent with your question, the trace number (and picked call handles), the directory to work in, and the `pinpoint show` / `pinpoint call` command so the agent can inspect the trace itself. "Show the message" displays it first.

**Worktrees.** One viewer shows every git worktree of the repository that has a trace file, each at its own address: `http://localhost:4747/<worktree directory>/?trace=3&call=7` (several calls as `call=2,6,7`). The menu at the top switches between them. Running `pinpoint view` in another directory while a viewer is up adds that directory's traces to it and exits, so there is one address to keep open. The viewer stops when the first command is stopped.

The server listens on this machine only (port 4747, or the next free one) and answers only its own page: requests that name another host or come from another site's page are refused, since traces hold whatever the app handled.

The page also opens a `.jsonl` file dropped onto it. To work on the page itself, run `pinpoint view --no-open` and `pnpm dev` beside it, and open `http://localhost:5173/<worktree>/`.

## Versions

Go 1.24 or newer. What is recorded, and how the recorder is installed, is in [its README](https://github.com/multipletwigs/pinpoint/blob/main/go/README.md).

Node.js 22.15 or newer. As tested on macOS arm64:

| Setup | Works on |
| --- | --- |
| Plain JavaScript | 22.15.0 and later |
| TypeScript through Node's type stripping | 22.22.2 and later tested (22.15.0 cannot load `.ts`) |
| tsx loaded before the recorder (`pinpoint run tsx app.ts`) | 22.15.0 and later |
| tsx loaded after the recorder (`pinpoint run node --import tsx app.ts`) | 22.22.3 and later in 22, 24.11.1 and later in 24. Earlier versions fail at startup with `ERR_INVALID_RETURN_PROPERTY_VALUE`. |

## What is stored

The trace file has one JSON object per line (`TraceRecord` in `packages/pinpoint/src/types.ts`): the app, the incoming request and its status when there is one, and the call tree. `<file>.<app>.meta.json` holds recorder statistics and the table of instrumented functions of one app (`<file>.meta.json` when the app has no name); no command reads it, and `pinpoint clear` deletes it. The file grows until `pinpoint clear`: an app with frequent timers adds a trace per tick, which came to about 5 MB a minute on one project. `pinpoint list` ends with the number of traces and the file's size, with a reminder to clear from 32 MB up, and every reading command repeats that reminder from 256 MB. The CLI reads the file a trace at a time, so a large file is slow to search but never too large to open. Trace numbers are positions in the file, so `pinpoint clear --keep <n>` renumbers what it keeps.

Not every call is written. A call is kept when it, or a call under it, made an outgoing request, threw, took at least 5 ms, or was still running. The rest are counted on their nearest kept ancestor and grouped by function, with the first and last call of each group as samples. What those calls called in turn is a count per function, for the five called most. A request that makes 22,000 quick calls to one function is written as one `×22000` line.

Each kept call stores a short preview of its arguments and result for the tree, and a fuller one (nested objects, class instances, Map and Set contents, strings up to 4,000 characters, 20,000 characters in all) for `pinpoint call`. Of a class instance, the fuller preview shows the fields that carry data: those named as private (`_events`), holding a function or never set are counted (`…+12`), and an instance held inside another is opened less far, so a database client is a few lines, not a page. An object that was already shown in an earlier trace (a connection pool, a config, a client) is stored closed and marked `[long-lived]`, since its contents are the same every time; a trace recorded under `pinpoint detail full` stores it open. Outgoing requests made with `fetch` or undici store up to 64 KB of the request and of the response body, decompressed; a JSON-RPC method is shown on the request's line.

Traces hold whatever the app handled, secrets included. Keep the file out of version control.

## Settings

Every setting lives in `pinpoint.json`, in the nearest directory at or above where a process runs; there are no environment variables. `pinpoint run` writes one with the defaults where there is none. Paths are relative to the file, and an unknown setting is an error.

| Setting | Default | Meaning |
| --- | --- | --- |
| `root` | `.` | Only code under this directory is recorded. `node_modules` never is. Ignored when `apps` is set. |
| `out` | `traces.jsonl` | File to append traces to. |
| `apps` | none | Registered apps, by name; see [Several apps](#several-apps). |
| `agentRules` | `true` | `pinpoint run` keeps a short Pinpoint block in an existing `AGENTS.md` or `CLAUDE.md`. `false` leaves them alone. |
| `go` | detected | Whether `pinpoint run` records Go. Without it, Go is recorded when the command is `go` or `air`, or when `root` or an app's first directory is in a Go module. Set `true` if a command such as `pnpm dev` starts Go code elsewhere. |

How much a trace holds is not a setting. `pinpoint detail` changes it on the running app, for the next traces only; see [More detail on the next trace](#more-detail-on-the-next-trace).

## What it does not do

The limits of the Node.js recorder:

- Async generators, constructors and getters/setters are not recorded (calls made inside them are).
- The recorder never runs app code to describe a value: getters show as `<getter>`, proxies as `Proxy`.
- Calls into `node_modules` are not recorded, so a database or Redis command shows only if your own code wraps it. Outgoing HTTP is the exception.
- Requests made with Node's `http` module show method, URL and status or error, not bodies.
- A request, the worker job that finishes it and the calls another service makes for it are separate traces; they are not linked.
- A sync function that returns a promise is recorded at the moment it returns. Your promise is returned untouched; the settle time is on the async function that produced it.
- Under tsx, files loaded with `require()` are not recorded (tsx compiles them outside Node's load hook). Files loaded with `import` are.
- A worker thread is recorded like a process of its own: its calls are in separate traces, not under the call that started it or sent it a message.
- Stack traces keep the right file and line, and gain one recorder frame per async function. The column can be off on a line the recorder rewrote (one-line functions, expression arrows, `return` lines) unless tsx loads before the recorder.

## Layout

- `packages/pinpoint`: the recorder and CLI. `transform.ts` plans and applies the rewrite of a module, `cache.ts` keeps those plans between runs, `runtime.ts` records calls into typed-array columns and writes traces, `preview.ts` describes values, `edges.ts` captures HTTP through `diagnostics_channel`, `config.ts` and `project.ts` read the settings and `pinpoint.json`, `control.ts` passes `pinpoint detail` rules to a running recorder, `register.ts` wires them into Node's load hook, `go.ts` finds or installs the Go recorder, `agents.ts` keeps the block in `AGENTS.md`, `human.ts` stores the spans of `pinpoint human`, `view/` holds the reading commands and renders their text for `cli.ts`; everything in it except `file.ts` also runs in a browser.
- `go`: the Go recorder, a program with no dependencies. `cmd/pinpoint-go` is its command, `internal/` rewrites packages as the Go toolchain compiles them, and `rt` is the runtime built into the recorded program.
- `apps/viewer`: the Vite + React page behind `pinpoint view`. Its build goes into `packages/pinpoint/dist/viewer`, which `serve.ts` serves along with the trace files; `view/ask.ts` writes the message it copies for an agent.
- `apps/site`: the landing page, a small Vite app with no framework, one dependency (a syntax highlighter) and no external requests (`pnpm site`). Its example is written by hand in the notation `pinpoint show` prints.
- `examples`: small apps to record, and the demo shop (`pnpm shop`).

`pnpm test` builds the package and runs its tests, `packages/pinpoint/test/*.test.mjs`. `go test ./...` in `go` runs the Go recorder's.
