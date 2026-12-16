# Pinpoint

Show your agent what the code did. Pinpoint records a Node.js or Go process call by call (arguments, results, errors, timing and the HTTP requests it made) and prints it in a compact form written for an AI agent to read.

Site: https://pinpoint-orpin.vercel.app

## Start

Put it in front of the command you already use:

```sh
npx usepinpoint run pnpm dev
npx usepinpoint run go run .
```

Or install it, which gives you the `pinpoint` command:

```sh
npm install --save-dev usepinpoint
```

Standalone Go binary (0 Go dependencies):

```sh
go install github.com/multipletwigs/pinpoint/packages/pinpoint-go/cmd/pinpoint-go@latest
pinpoint-go run go run .
```

No app files or `go.mod` change. Each request becomes one trace, and so does each timer tick or job.

## Read

| Command | What it answers |
| --- | --- |
| `pinpoint list` | What happened: one line per trace. |
| `pinpoint show [<trace>]` | What a request did: its call tree. |
| `pinpoint call [<trace>] <n>` | What went in and out of call `#n`, in full. |
| `pinpoint find <text>` | Where a value appears. |
| `pinpoint top [<trace>]` | Where the calls went. |
| `pinpoint diff <trace> <trace>` | What differs between two runs. |
| `pinpoint clear` | Delete the recorded traces. |
| `pinpoint pause <app>` | Stop writing one app's traces for now; `pinpoint resume` starts again. |
| `pinpoint view` | The same traces as a page in the browser, for you: pick a call, type a question, paste it into your agent. |

`<trace>` is a number from `pinpoint list`, part of a URL, or `last`. `pinpoint --help` explains the rest; an agent needs nothing else.

## Tell your agent

An agent that does not know the project is recorded reads the code and guesses. Put a few lines in its instructions:

```sh
pinpoint prompt >> AGENTS.md
```

They tell it to look at the trace before reasoning from the code, how to record a run of its own, and to run `pinpoint --help` once. `CLAUDE.md` or a system prompt works the same way.

## Where it runs

- **Node.js 22.15 or newer** (TypeScript or JavaScript): Express, Hono, Fastify, Koa, Next.js (`next dev`), Effect, `node:http` and plain scripts, with no setup.
- **Go 1.24 or newer**: `net/http`, Chi, Gin, Echo, goroutines, `go run`, `go test -race` and `air`, with zero edits to source files or `go.mod`.

## Your traces stay local

Traces are written to a file on your machine and sent nowhere. They hold whatever the app handled, secrets included, so keep the file out of version control.

## More

- [Reference](https://github.com/multipletwigs/pinpoint/blob/main/docs/reference.md): reading a trace, several apps, settings, limits.
- [Examples](https://github.com/multipletwigs/pinpoint/tree/main/examples): seven small apps to try it on.

MIT licensed.
