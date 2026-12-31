/** The top of `pinpoint --help`: what to do first, then the commands. */
const HEAD = `pinpoint: what a Node.js or Go process did, call by call, recorded and read back

Start here. A trace is everything one request, timer tick or job did: each call with its
arguments, result, error and timing, and each outgoing HTTP request with its bodies.
Look in the trace before reasoning from the code: what ran, with which values, is recorded.
Back every claim about what the code did with the trace and call it comes from. Before writing
a script over the trace file, try top, find, diff and detail: they count, search and compare.

  You were given a trace and calls ("call #27 of trace 24"):
    pinpoint call 24 27            what went in and out of that call, in full
    pinpoint show 24 --under 27    what it called
    pinpoint show 24               the whole trace

  You want to see what something does, or why it fails. Record it yourself: other traces in
  the file come from other runs and other code.
    pinpoint clear              then send the request, or wait for the tick or job
    pinpoint list               your run is all that is listed
    pinpoint show <trace>       its call tree; every call has a handle, #n
    pinpoint call <trace> <n>   one call in full; "pinpoint find <text>" follows a value
    pinpoint detail full ...    when the calls you need are only counted (×N): ask, run it again
    pinpoint clear --keep <n>   when you are done, and whenever "pinpoint list" shows the file is
                                large: a running app adds megabytes a minute

  Nothing listed after your request? Either the app is not running under
  "pinpoint run <command>" (or a dev script that does that), or it is paused — run
  "pinpoint pause" to check and "pinpoint resume" to unpause. A trace appearing in
  "pinpoint list" after your request confirms it is recording.

Commands. "pinpoint <command> --help" prints only that command's part of this page.
  pinpoint run <command> [args...]    Record: run a command with the recorder loaded.
                                      Example: pinpoint run pnpm dev
  pinpoint list                       What happened: one numbered line per trace.
  pinpoint show [<trace>]             What a trace did: its call tree.
  pinpoint human [<trace>]            Human-optimized view: group calls into named spans,
                                      or read and expand saved spans in the terminal.
  pinpoint call [<trace>] <n>         What went in and out of call #n, in full.
  pinpoint find <text> [<trace>]      Where a value appears: an address, an id, any text.
  pinpoint top [<trace>]              Where the calls went: totals per function or directory.
  pinpoint diff <trace> <trace>       What differs between two traces: a failing run and a
                                      passing one, or before and after a change.
  pinpoint detail full                Write every call of the next trace, counted ones included.
  pinpoint clear                      Start clean: delete the recorded traces.
  pinpoint pause / resume [<app>...]  Pause or unpause trace collection without restarting.
  pinpoint view [<trace>]             For a person: the traces as a page in the browser.
  pinpoint help setup                 How to configure pinpoint.json and register apps.

<trace> is a number from "pinpoint list", part of a request URL (or, for work no request
started, of its function name), or "last" (the default).
--app <name> takes one app, or several separated by commas.

A trace is one of:
    GET /orders → 200         every call made while handling one incoming request
    [background] syncPrices   work no request started: a timer or cron tick, a queue job;
                              named after the first named function it called
    [startup]                 everything that ran while the process started`;

/** Each command's options, by command. Also what `pinpoint <command> --help` prints. */
const SECTIONS: Record<string, string> = {
  run: `pinpoint run <command> [args...]
    Runs the command with the recorder loaded into every Node.js and Go process it starts
    (go run, go test, go build, air, node, tsx, next dev, pnpm dev), and writes traces to the
    trace file. Nothing in the app or go.mod changes. "pinpoint run -- <command>" is for a
    command that starts with a dash.
    Go needs Go 1.24 or newer. Its recorder is installed once, on the first run that uses Go.
    Examples: pinpoint run pnpm dev  |  pinpoint run go run .  |  pinpoint run go test ./...`,
  list: `pinpoint list [--last <n>] [--since <time>] [--app <name>]
    Each line: the trace's number, the local time it started, the app, what it is, and its
    calls. "8/31 calls" means 31 calls ran and 8 are written out; the rest are counted. The
    last line is the number of traces and the size of the file.
    --last   only the newest n
    --since  only traces started since then: 5m, 30s or 2h ago, 14:05 (local time today), or
             a full date and time`,
  show: `pinpoint show [<trace>] [--under <n>] [--fn <name>,...] [--io] [--all] [--app <name>]
    Each call has a handle, #n. Reading the output:
      #2–#9 a › b › c    a chain of calls that each only called the next
      a › #4 b("x") › c  a call in a chain that was given something readable, with its handle
      :88                line 88 of the file named on the line above
      12ms               the call's whole duration; left out under 1 ms
      (…)                arguments with nothing readable in them
      ✗                  the call threw        ⇢  an outgoing HTTP request (req/res below it)
      ✗ from #4          the call threw what call #4 threw first, somewhere under it
      name ×N            N quick calls that were counted, with a first and last sample
      (+64 inside those: leaf ×40, …)
                         what those quick calls called: the functions called most, as counts
      #3–#42 a › b ×20   a loop: 20 calls to a in a row, each of which only called b
      [did not finish]   a generator dropped part-way: a failure or interruption passed through it
      [resumed after N]  a generator carrying on from an earlier trace, N ms after it was suspended
      [long-lived]       an object that existed before this trace (a pool, a config), shown
                         closed in "pinpoint call"; record with "pinpoint detail full" to open it
    A larger trace starts with up to four lines: where it threw, its slowest calls, its
    outgoing requests and what was still running, each with the #n to open.
    --under  only call #n and what is under it
    --fn     only calls to these functions (names, or file:line), separated by commas
    --io     only the outgoing HTTP requests, each under the call that made it
    --all    every call on its own line, with start offsets and exact times`,
  human: `pinpoint human [<trace>] [--expand <n[,m]|all>] [--clear] [--app <name>]
    Saves or prints a human-optimized span view for a trace: calls grouped into named sections
    with plain-English descriptions and grounded timing bars. Saved alongside the trace file
    in <traces>.human.json and rendered live in "pinpoint view" as well.

    Save spans atomically by piping the JSON on stdin:
      pinpoint human 12 <<'EOF'
      {
        "summary": "Checkout applied a 10x discount (-$1000) and failed charging the card.",
        "spans": [
          { "title": "Load cart & coupons", "description": "Read coupons.json for cart 42.", "calls": ["1-5"] },
          { "title": "Apply SPRING10 discount", "description": "findRate returned 10 instead of 0.10.", "calls": ["6-7"], "status": "warn" },
          { "title": "Charge card", "description": "POST /charge returned 503.", "calls": ["8-9"], "status": "error" }
        ]
      }
      EOF
    Each span's "calls" accepts numbers, "#n", or ranges ("1-5"). Timing, errors and HTTP
    counts are computed from the real calls; "status" ("ok" | "warn" | "error") and multi-line
    "details" (shown on --expand and when expanded/selected in "pinpoint view") are optional.
    --expand  unfold span #n (e.g. --expand 2, --expand 1,3, or --expand all) into raw calls
    --clear   remove the saved human view for this trace`,
  call: `pinpoint call [<trace>] <n> [--max <chars>] [--app <name>]
    The arguments and the returned or thrown value of call #n with nested objects opened up,
    and the request and response body of each outgoing call it made. Values longer than
    --max (default 4000) are cut and say how long they are.`,
  find: `pinpoint find <text> [<trace>] [--app <name>]
    Searches arguments, results, outgoing URLs and bodies, and function names. Without <trace>
    it searches every trace. Each hit names the trace and the call, ready for "pinpoint call".`,
  top: `pinpoint top [<trace>|all] [--since <time>] [--last <n>] [--under <n>] [--dirs]
           [--callers <name>] [--without <name>,...] [--fn <name> --by <what>] [--threw] [--limit <n>] [--app <name>]
    One row per function: how often it ran and how many calls each run set off beneath it
    ("under each"). Sorted by how often it ran.
    all          count every trace together; --since and --last (as in "pinpoint list") choose
                 which, and either one alone means all
    --under      count only call #n and what is under it (one trace)
    --dirs       one row per directory: the calls that ran there, and how many times code
                 outside it called into it. Many calls from few entries is work that fans out.
    --callers    for a function (a name, or file:line): who called it, how often, and how many
                 calls that set off. For a directory: the calls into it from outside.
    --without    leave out functions or directories you have already ruled out, with everything
                 they call; separate several with commas
    --fn --by    the calls to one function, counted by what they returned or were given:
                 --by result       what each returned, or that it threw
                 --by type         the "type" field of its arguments (any field name works)
                 --by type,result  both, one row per pair
                 --by args         the arguments as a whole
                 e.g. pinpoint top all --fn filterEvent --by type,result
    --threw      what went wrong: calls that threw where the error began (not the calls it passed
                 through), and generators that did not finish (how an Effect failure or
                 interruption shows), by function and error, each with a "pinpoint call" to open.
                 e.g. pinpoint top all --threw --since 10m
    Of the calls inside counted (×N) calls only the functions called most are named, and their
    values are not kept, so for complete numbers record again after "pinpoint detail full".`,
  diff: `pinpoint diff <trace> <trace> [--values] [--limit <n>] [--app <name>]
    The first trace is A, the second B. Differences are listed earliest first, since what
    comes later is usually a consequence of the first one:
      ~ name args  A#4 (…) | B#4 (…)        (with --values) called with different arguments
      ~ name returned  A#4 … | B#4 …        (with --values) returned something different
      ! name  A#2 returned … | B#2 threw …  one returned and the other threw, or both threw
                          something different; "threw from B#6" names the call that threw first
      - A#12 name(args)   called only in A, with how many calls are under it
      + B#14 name(args)   called only in B
      × name  A ×3 | B ×5 called a different number of times
      … inside counted calls   made by calls that are only counted, so not which one made it;
                          "pinpoint detail full" before each run writes them all
      - ⇢ / + ⇢           an outgoing request made in only one
      ⏱ name  A#3 4ms | B#3 31ms            at least twice as slow, and by 5 ms or more
    A#n and B#n are handles in each trace, for "pinpoint call <trace> <n>".
    A function that an edit moved to another line is still compared; a line under the
    differences names the ones matched that way.
    --values  also report calls whose arguments or returned value differ. Off by default,
              since ids and times differ in every run.`,
  detail: `pinpoint detail full [--fn <name>] [--url <part>] [--app <name>] [--count <n>]
    Asks the running recorder to write every call (or every call under --fn) of the next
    matching trace, counted ones included. No restart: send the request again, or wait for the
    next tick or job. Always say which trace you mean, or the next trace from any process
    uses the rule up:
    --url    a request whose URL contains this
    --fn     the next trace that calls this function (a name, or file:line); the way to
             target a cron job or queue handler, which has no URL
    --app    only traces from this app
    --count  apply to this many traces (default 1)
    "pinpoint detail" lists the rules still waiting; a rule that stays there has matched nothing.
    "pinpoint detail --min-ms <n>" changes how slow a call must be to be written (default 5).
    "pinpoint detail off" removes the rules.`,
  clear: `pinpoint clear [--keep <n>]
    Deletes every trace, or all but the newest n. Safe while the recorder is running. Clear
    before reproducing a problem so the list holds only that run. Trace numbers are positions
    in the file, so clearing renumbers what is kept: note what you need from a trace first.`,
  pause: `pinpoint pause [<app>...]    pinpoint resume [<app>...]
    Stops or restarts writing traces for one or more apps without restarting anything.
    "pinpoint pause" alone lists what is paused; "pinpoint resume" alone unpauses every app.
    An app is the name in the third column of "pinpoint list". Already-written traces stay,
    and a paused app never consumes waiting "pinpoint detail" rules.

    When to pause:
    - A noisy worker, cron ticker or health-check poller is flooding "pinpoint list" or
      growing the trace file while you investigate another app.
    - Before bulk/high-volume work (DB seeds, migrations, load tests) you do not need traced.
    - When leaving a dev server running while you are not actively debugging.

    When to resume (unpause):
    - Right before reproducing a bug or inspecting that app (resume -> clear -> reproduce).
    - Whenever an app you expect is missing from "pinpoint list" (run "pinpoint pause" to
      check if it was left paused, then "pinpoint resume <app>").`,
  view: `pinpoint view [<trace>] [--app <name>[,<name>...]] [--port <n>] [--no-open]
    Serves a page on this machine that lists the traces, new ones as they are written, and
    shows each as a tree. It is for a person to look through; it runs until stopped, so an
    agent reads with the commands above. Picking a trace or a call there and typing a question
    copies a short message for an agent with the trace number, call handles and the
    "pinpoint show" / "pinpoint call" command to inspect it.
    --app    filter the trace list to one or more services (comma-separated)
    Each git worktree with a trace file has its own address, http://localhost:4747/<worktree>/.
    Run in another directory while a viewer is up, it adds that directory's traces to it.`,
};

const SETUP = `Settings (pinpoint.json)
  Every setting lives in pinpoint.json, in the nearest directory at or above where a process
  runs. "pinpoint run" writes one with the defaults where there is none. Paths are relative to
  the file. An unknown setting is an error.

  Single app:
    {
      "root": "src",
      "out": ".pinpoint/traces.jsonl"
    }

  Several apps (monorepo or polyglot Node.js + Go):
    {
      "out": ".pinpoint/traces.jsonl",
      "apps": {
        "api":    { "dirs": ["apps/api/src", "packages"], "script": "dev" },
        "worker": { "dirs": ["apps/api/src", "packages"], "script": "dev:worker" },
        "web":    "apps/web/src",
        "billing": "services/billing"
      }
    }
  Each entry in "apps" is one of:
    "dir"                                a single source directory
    ["dir1", "dir2"]                     app code plus shared packages to record with it
    { "dirs": [...], "script": "name" }  only processes started by that package.json script

  How processes match registered apps:
  - With "apps", only processes started inside the package/directory holding an app's first
    directory are recorded (under that app name); code in all of its listed directories is
    recorded. Every other process loads the recorder and does nothing.
  - Two Node.js apps sharing a directory (e.g. api and worker) are told apart by "script".
    Two Go apps need different first directories.
  - Filter commands by app with --app <name> (list, show, call, find, top, detail, view).

  Every setting, with its default:
    "root": "."               directory whose code is recorded (without "apps")
    "out": "traces.jsonl"     trace file (every reading command also accepts --file <file>)
    "apps"                    registered apps, above
    "agentRules": true        keep a short Pinpoint block in an existing AGENTS.md or CLAUDE.md
    "go"                      record Go. Without it, Go is recorded when the command is go or air,
                              or when "root" or an app's first directory is in a Go module. Set
                              true if a command such as "pnpm dev" starts Go code elsewhere.
  How much each trace holds is not a setting: "pinpoint detail" changes it on the running app.

  Wiring into your project:
  - Put "pinpoint run" in front of your dev script, and keep a plain fallback:
      "dev": "pinpoint run turbo run dev",   "dev:plain": "turbo run dev"
  - The block "agentRules" keeps sits between <!-- BEGIN/END:pinpoint-agent-rules -->; the
    rest of the file is left alone, and no file is created.
  - Add the trace file (e.g. .pinpoint/ or traces.jsonl*) to .gitignore: traces contain
    request payloads, arguments and secrets handled by the app.`;

/** What `pinpoint --help` prints. Written for an agent: it is the only instruction it needs. */
export const USAGE = `${[HEAD, ...Object.values(SECTIONS), SETUP].join("\n\n")}\n`;

/** One command's part of the help, or undefined for a name that is not a command. */
export const usageOf = (command: string): string | undefined =>
  command === "setup" ? SETUP : SECTIONS[command === "resume" ? "pause" : command];

