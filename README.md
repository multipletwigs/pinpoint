# Pinpoint

Records what a Node.js process did, call by call: every function call with its arguments, return value or error and timing, plus the HTTP requests it made with their bodies. Each incoming request becomes one trace, and so does each piece of work no request started: a cron tick, a timer, a queue job. A CLI prints traces in a compact form written for an AI agent to read.

No app files change on disk. The recorder rewrites your modules as Node loads them.

Status: early. The npm package is `usepinpoint` (the command it installs is `pinpoint`). MIT licensed.

## Use

```sh
npm install --save-dev usepinpoint    # or: pnpm add -D usepinpoint
```

`pinpoint` below is the command the package installs: `npx pinpoint`, `pnpm pinpoint`, or plain `pinpoint` inside a package script. To try it without installing, use the package's name: `npx usepinpoint run node server.js` (a bare `npx pinpoint` in a project without it fetches an unrelated package). Working on Pinpoint itself: `pnpm install && pnpm build`, then `node packages/pinpoint/dist/cli.js`.

| Command | What it answers |
| --- | --- |
| `pinpoint run <command>` | Record: run a command (`pinpoint run pnpm dev`) with the recorder loaded into every Node.js process it starts. |
| `pinpoint list` | What happened: one numbered line per trace. |
| `pinpoint show [<trace>]` | What a request did: its call tree. |
| `pinpoint call [<trace>] <n>` | What went in and out of call `#n`, in full. |
| `pinpoint find <text> [<trace>]` | Where a value appears: an address, an id, any text. |
| `pinpoint top [<trace>]` | Where the calls went: totals per function or directory, and who set them off. |
| `pinpoint diff <trace> <trace>` | What differs between two traces: a failing run and a passing one, or before and after a change. |
| `pinpoint clear` | Start clean: delete the recorded traces. |

`<trace>` is a number from `pinpoint list`, part of a request URL (or, for work no request started, of its function name), or `last` (the default). `pinpoint --help` has every flag and explains the notation; an agent needs nothing else to use the tool.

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
pinpoint show 3 --width 160         # cut long lines
pinpoint call 3 7                   # everything recorded for call #7
pinpoint find acct_123              # every trace and call that value appears in
```

### Reading a trace

```
toy  GET /?org=acme → 400  8/11 calls
  #1–#3 createServer→ › run→ › route  2ms  (+1 counted calls; --under 1 --all)
    #4 postTransfer toy.ts:95(…) ✗ Error: org acme over limit  8ms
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
- `✗` marks a call that threw, `⇢` an outgoing HTTP request, with the start of its request and response body below.
- `name ×N` is N quick calls that were counted, with the first and last as samples.

A trace with a dozen or more written calls starts with up to four lines: where it threw, its slowest calls, its outgoing requests and what was still running, each with the `#n` to open.

`pinpoint show --all` prints every call on its own line with start offsets and exact times.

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
- To record on every `pnpm dev`, put `pinpoint run` in front of the script's command, and keep the old command under another name for a run without recording:
  ```json
  "dev": "pinpoint run turbo run dev",
  "dev:plain": "turbo run dev"
  ```
- `pinpoint list` shows the app on each line; `--app <name>` filters `list`, `show`, `call`, `find` and `top`, and pins a `pinpoint detail` rule to one app.
- For a single app, `{ "root": "src" }` is enough. Without a `pinpoint.json`, the app is named after the package the process was started from, and code under the current directory is recorded.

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

### Viewer

`pnpm dev` starts a page that opens a `.jsonl` file and shows each trace as a tree; click a call to see its input and output.

## Node.js versions

As tested on macOS arm64:

| Setup | Works on |
| --- | --- |
| Plain JavaScript | 22.15.0 and later |
| TypeScript through Node's type stripping | 22.22.2 and later tested (22.15.0 cannot load `.ts`) |
| tsx loaded before the recorder (`pinpoint run tsx app.ts`) | 22.15.0 and later |
| tsx loaded after the recorder (`pinpoint run node --import tsx app.ts`) | 22.22.3 and later in 22, 24.11.1 and later in 24. Earlier versions fail at startup with `ERR_INVALID_RETURN_PROPERTY_VALUE`. |

## What is stored

The trace file has one JSON object per line (`TraceRecord` in `packages/pinpoint/src/types.ts`): the app, the incoming request and its status when there is one, and the call tree. `<file>.meta.json` holds recorder statistics and the table of instrumented functions. The file grows until `pinpoint clear`: an app with frequent timers adds a trace per tick, which came to about 5 MB a minute on one project. `pinpoint list` ends with the number of traces and the file's size, with a reminder to clear from 32 MB up, and every reading command repeats that reminder from 256 MB. The CLI reads the file a trace at a time, so a large file is slow to search but never too large to open. Trace numbers are positions in the file, so `pinpoint clear --keep <n>` renumbers what it keeps.

Not every call is written. A call is kept when it, or a call under it, made an outgoing request, threw, took at least 5 ms, or was still running. The rest are counted on their nearest kept ancestor and grouped by function, with the first and last call of each group as samples. A request that makes 22,000 quick calls to one function is written as one `×22000` line.

Each kept call stores a short preview of its arguments and result for the tree, and a fuller one (nested objects, class instances, Map and Set contents, strings up to 4,000 characters, 20,000 characters in all) for `pinpoint call`. An object that was already shown in an earlier trace (a connection pool, a config, a client) is stored closed and marked `[long-lived]`, since its contents are the same every time; a trace recorded under `pinpoint detail full` stores it open. Outgoing requests made with `fetch` or undici store up to 64 KB of the request and of the response body, decompressed; a JSON-RPC method is shown on the request's line.

Traces hold whatever the app handled, secrets included. Keep the file out of version control.

## Settings

Environment variables read by the recorder. They win over `pinpoint.json`.

| Variable | Default | Meaning |
| --- | --- | --- |
| `PINPOINT_OUT` | `traces.jsonl` | File to append traces to. |
| `PINPOINT_ROOT` | current directory | Only code under this directory is recorded (several, separated by `:`). `node_modules` never is. |
| `PINPOINT_APP` | name of the package the process started from | Names this process in its traces. |
| `PINPOINT_SYNC_CONTEXT` | `root` | How a sync call passes its trace to callbacks it schedules. `none`: it does not, so such callbacks start their own trace. `root`: callbacks stay in the trace, filed under the outermost sync call of that tick. `every`: exact parents, about 130 ns more per call. |
| `PINPOINT_DETAIL` | `spine` | `spine`: write kept calls and count the rest. `full`: write every call. |
| `PINPOINT_MIN_MS` | `5` | Calls at least this slow are kept. |
| `PINPOINT_CACHE` | `node_modules/.cache/pinpoint` | Directory for cached rewrite plans, so later starts skip parsing. Defaults to the nearest `node_modules` at or above the root; with none there is no cache. `off` disables it. |
| `PINPOINT_SNAPSHOT` | `ref` | `ref`: describe arguments and return values when the trace is written. `call`: describe them at call time, which is slower but shows values before later mutation; the fuller preview is not stored in this mode. |
| `PINPOINT_QUIET_MS` | `30` | How long a trace must be idle before it is written. |
| `PINPOINT_CAP_BITS` | `20` | The recorder keeps the last 2^n calls in memory. |
| `PINPOINT_DUMP` | unset | Directory to write each module before and after rewriting, for debugging. |

## What it does not do

- Async generators, constructors and getters/setters are not recorded (calls made inside them are).
- The recorder never runs app code to describe a value: getters show as `<getter>`, proxies as `Proxy`.
- Calls into `node_modules` are not recorded, so a database or Redis command shows only if your own code wraps it. Outgoing HTTP is the exception.
- Requests made with Node's `http` module show method, URL and status, not bodies.
- A request, the worker job that finishes it and the calls another service makes for it are separate traces; they are not linked.
- A sync function that returns a promise is recorded at the moment it returns. Your promise is returned untouched; the settle time is on the async function that produced it.
- Under tsx, files loaded with `require()` are not recorded (tsx compiles them outside Node's load hook). Files loaded with `import` are.
- Worker threads are not recorded.
- Stack traces keep the right file and line, and gain one recorder frame per async function. The column can be off on a line the recorder rewrote (one-line functions, expression arrows, `return` lines) unless tsx loads before the recorder.

## Layout

- `packages/pinpoint`: the recorder and CLI. `transform.ts` plans and applies the rewrite of a module, `cache.ts` keeps those plans between runs, `runtime.ts` records calls into typed-array columns and writes traces, `preview.ts` describes values, `edges.ts` captures HTTP through `diagnostics_channel`, `config.ts` and `project.ts` read the settings and `pinpoint.json`, `control.ts` passes `pinpoint detail` rules to a running recorder, `register.ts` wires them into Node's load hook, `view/` holds the reading commands and renders their text for `cli.ts`; everything in it except `file.ts` also runs in a browser.
- `apps/viewer`: a Vite + React page that loads a `.jsonl` file and shows a collapsible tree.
- `apps/site`: the landing page, a small Vite app with no framework, one dependency (a syntax highlighter) and no external requests (`pnpm site`). Its example is written by hand in the notation `pinpoint show` prints.

There are no automated tests yet.
