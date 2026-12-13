# traces

Records what a Node.js process did, call by call: every function call with its arguments, return value or error and timing, plus the HTTP requests it made. Each incoming request becomes one trace, short enough for an agent to read.

No app files change on disk. The recorder rewrites your modules as Node loads them.

Status: early. The package name `@human/traces` is a placeholder, it is not published to npm, and the license is not chosen yet (`UNLICENSED`).

## Use

Requires Node.js 22.15 or later.

```sh
pnpm install
pnpm build

# Record. Everything after -- is your normal start command.
node packages/traces/dist/cli.js run -- node server.ts
node packages/traces/dist/cli.js run --out /tmp/t.jsonl --root ./src -- npx tsx server.ts

# Read.
node packages/traces/dist/cli.js view traces.jsonl last      # every call, as a tree
node packages/traces/dist/cli.js spine traces.jsonl /orders  # only the path to I/O and errors
pnpm dev                                                     # viewer: open the .jsonl file in the page
```

`traces run` adds `--import <register>` to `NODE_OPTIONS`, so every Node.js process the command starts is recorded. It works with plain JavaScript, Node's built-in type stripping, and tsx (whichever of the two registers first).

A trace is written about 30 ms after the last call under a request finishes. Traces still open when the process exits are written then, with unfinished calls marked `open`.

## Output

`traces.jsonl` has one JSON object per line (`TraceRecord` in `packages/traces/src/types.ts`): the incoming request, its status, and the call tree. `traces.jsonl.meta.json` holds recorder statistics and the table of instrumented functions.

`traces view`:

```
GET /?org=acme → 400  11 calls
  route toy.ts:103(IncomingMessage{…}, ServerResponse{…})   +0.01ms 0.38ms
    postTransfer toy.ts:95(IncomingMessage{…}, ServerResponse{…}) ✗ Error: org acme over limit  +0.01ms 3.32ms
      createTransfer toy.ts:51("acme", 14) ✗ Error: org acme over limit  +0.04ms 3.29ms
        quote toy.ts:40() → 42  +0.04ms 0.9ms
          ⇢ GET http://127.0.0.1:4581/price → 200  +0.31ms 0.45ms
        checkLimits toy.ts:46("acme") → false  +0.38ms 2.92ms
  catch→ toy.ts:118(Error: org acme over limit)   +3.35ms 0.06ms  [after parent returned]
```

## Settings

`traces run` sets the first two from `--out` and `--root`. All are environment variables read by the recorder.

| Variable | Default | Meaning |
| --- | --- | --- |
| `TRACES_OUT` | `traces.jsonl` | File to append traces to. |
| `TRACES_ROOT` | current directory | Only code under this directory is recorded. `node_modules` never is. |
| `TRACES_SYNC_CONTEXT` | `root` | How a sync call passes its trace to callbacks it schedules. `none`: it does not, so such callbacks start their own trace. `root`: callbacks stay in the trace, filed under the outermost sync call of that tick. `every`: exact parents, about 130 ns more per call. |
| `TRACES_SNAPSHOT` | `ref` | `ref`: describe arguments and return values when the trace is written. `call`: describe them at call time, which is slower but shows values before later mutation. |
| `TRACES_QUIET_MS` | `30` | How long a trace must be idle before it is written. |
| `TRACES_CAP_BITS` | `20` | The recorder keeps the last 2^n calls in memory. |
| `TRACES_DUMP` | unset | Directory to write each module before and after rewriting, for debugging. |

## What it does not do

- Generators, constructors and getters/setters are not recorded (calls made inside them are).
- The recorder never runs app code to describe a value: getters show as `<getter>`, proxies as `Proxy`, class instances as `Name{…}`.
- A sync function that returns a promise is recorded at the moment it returns (`→ Promise`). Your promise is returned untouched; the settle time is on the async function that produced it.
- Worker threads are not recorded.

## Layout

- `packages/traces`: the recorder and CLI. `transform.ts` rewrites a module, `runtime.ts` records calls into typed-array columns, `edges.ts` captures HTTP through `diagnostics_channel`, `register.ts` wires them into Node's load hook, `view/` renders text.
- `apps/viewer`: a Vite + React page that loads a `.jsonl` file and shows a collapsible tree.

There are no automated tests yet.
