# Pinpoint

Show your agent what the code did. Pinpoint records a Node.js or Go process call by call (arguments, results, errors, timing and the HTTP requests it made) and prints it in a compact form written for an AI agent to read.

Site: https://pinpoint-orpin.vercel.app

## Live demo

Try the guided checkout demo without cloning the repository. It records two requests, shows where their totals diverge, and verifies the fix.

```sh
npx usepinpoint demo
```

### Interactive print shop

Run `pnpm install` once in this repo, then start the interactive print shop and Pinpoint viewer together.

```sh
pnpm shop
```

Open [the shop](http://localhost:3000) and click **WELCOME**, then **SPRING10**. Both promise 10% off the same $100 bag. Compare the two `GET /api/cart` requests in the viewer linked in your terminal. The shop reads [the coupon file](examples/shop/checkout/coupons.json) on every request, so you can edit it and click the same code again without restarting. Orders are simulated.

Under **Try an error**, click **Broken coupon** (500), **Out of stock** (409) or **Payment outage** (502). Each sends one request using the current quantities and leaves your bag unchanged. In the payment trace, expand `chargeCard` to see the local payment service return 503 and its response body.

The shop saves traces in `examples/shop/traces.jsonl`. To run just the shop with Node and no dependencies, use `node examples/shop/server.mjs`.

### Guided terminal demo

For a scripted walkthrough, run

```sh
pnpm --silent demo
```

Two $100 carts each have a 10% coupon. Both requests return HTTP 200. One cart costs **−$900**.

1. Pause on the two totals and ask the audience what they'd check first. For a live agent diagnosis, type `a` and press Enter. Paste the question and both recorded call trees into your coding agent.
2. Press Enter to follow cart 42 through the code, then again to compare the two requests. Point out what `findRate` returned before the discount calculation ran.
3. Press Enter to correct the coupon data and send both requests again. Check that both totals are now $90.

The demo starts a real Node server on loopback and uses the Pinpoint recorder. Each run saves the shop, coupon data and traces in a fresh temporary directory. The fix is scripted. The agent step is optional and nothing is sent to an agent automatically.

Use `pnpm --silent demo --view` to finish in the viewer on the original failing request, or `--auto` to skip the pauses. The built CLI also supports `pinpoint demo` with the same flags.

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
| `pinpoint human [<trace>]` | Group calls into named spans for the terminal and browser viewer. Use `--expand all` to see the calls inside each span. |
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
