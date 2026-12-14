/** What `pinpoint --help` prints. Written for an agent: it is the only instruction it needs. */
export const USAGE = `pinpoint: record what a Node.js process did, call by call, and read it back

  pinpoint run <command> [args...]    Record: run a command with the recorder loaded.
                                    Example: pinpoint run pnpm dev
  pinpoint list                       What happened: one numbered line per trace.
  pinpoint show [<trace>]             What a trace did: its call tree.
  pinpoint call [<trace>] <n>         What went in and out of call #n, in full.
  pinpoint find <text> [<trace>]      Where a value appears: an address, an id, any text.
  pinpoint top [<trace>]              Where the calls went: totals per function or directory.
  pinpoint diff <trace> <trace>       What differs between two traces: a failing run and a
                                    passing one, or before and after a change.
  pinpoint detail full                Write every call of the next trace, counted ones included.
  pinpoint clear                      Start clean: delete the recorded traces.

<trace> is a number from "pinpoint list", part of a request URL (or, for work no request
started, of its function name), or "last" (the default).

A trace is one of:
    GET /orders → 200         every call made while handling one incoming request
    [background] syncPrices   work no request started: a timer or cron tick, a queue job;
                              named after the first named function it called
    [startup]                 everything that ran while the process started

To investigate something, record it yourself. Traces already in the file come from other
runs and other code, so do not read those.
    pinpoint clear              then send the request, or wait for the tick or job
    pinpoint list               your run is all that is listed
    pinpoint show <trace>       then "pinpoint call" and "pinpoint find" to follow values
    pinpoint detail full ...    when the calls you need are counted (×N): ask, then run it again
    pinpoint clear --keep <n>   when you are done, and whenever "pinpoint list" shows the file is
                              large: a running app adds megabytes a minute
Look in the trace before reasoning from the code: what ran, with which values, is recorded.
A trace appearing in "pinpoint list" after your request confirms the app is being recorded.
If none does, the app was not started with "pinpoint run" or a dev script that loads the recorder.

pinpoint list [--last <n>] [--since <time>] [--app <name>]
    Each line: the trace's number, the local time it started, the app, what it is, and its
    calls. "8/31 calls" means 31 calls ran and 8 are written out; the rest are counted. The
    last line is the number of traces and the size of the file.
    --last   only the newest n
    --since  only traces started since then: 5m, 30s or 2h ago, 14:05 (local time today), or
             a full date and time

pinpoint show [<trace>] [--under <n>] [--fn <name>,...] [--io] [--width <chars>] [--all] [--app <name>]
    Each call has a handle, #n. Reading the output:
      #2–#9 a › b › c    a chain of calls that each only called the next
      :88                line 88 of the file named on the line above
      12ms               the call's whole duration; left out under 1 ms
      (…)                arguments with nothing readable in them
      ✗                  the call threw        ⇢  an outgoing HTTP request (req/res below it)
      ✗ from #4          the call threw what call #4 threw first, somewhere under it
      name ×N            N quick calls that were counted, with a first and last sample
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
    --width  cut each line to this many characters; "pinpoint call <n>" has the whole value
    --all    every call on its own line, with start offsets and exact times

pinpoint call [<trace>] <n> [--only args|result|io] [--max <chars>] [--app <name>]
    The arguments and the returned or thrown value of call #n with nested objects opened up,
    and the request and response body of each outgoing call it made. Values longer than
    --max (default 4000) are cut and say how long they are.

pinpoint find <text> [<trace>] [--app <name>]
    Searches arguments, results, outgoing URLs and bodies, and function names. Without <trace>
    it searches every trace. Each hit names the trace and the call, ready for "pinpoint call".

pinpoint top [<trace>] [--under <n>] [--dirs] [--callers <name>] [--without <name>,...]
           [--limit <n>] [--app <name>]
    One row per function: how often it ran and how many calls each run set off beneath it
    ("under each"). Sorted by how often it ran.
    --under      count only call #n and what is under it
    --dirs       one row per directory: the calls that ran there, and how many times code
                 outside it called into it. Many calls from few entries is work that fans out.
    --callers    for a function (a name, or file:line): who called it, how often, and how many
                 calls that set off. For a directory: the calls into it from outside.
    --without    leave out functions or directories you have already ruled out, with everything
                 they call; separate several with commas
    Calls inside counted (×N) calls have no name, so for complete numbers record the request
    again after "pinpoint detail full".

pinpoint diff <trace> <trace> [--values] [--limit <n>] [--app <name>]
    The first trace is A, the second B. Differences are listed earliest first, since what
    comes later is usually a consequence of the first one:
      ~ name args  A#4 (…) | B#4 (…)        (with --values) called with different arguments
      ~ name returned  A#4 … | B#4 …        (with --values) returned something different
      ! name  A#2 returned … | B#2 threw …  one returned and the other threw, or both threw
                          something different; "threw from B#6" names the call that threw first
      - A#12 name(args)   called only in A, with how many calls are under it
      + B#14 name(args)   called only in B
      × name  A ×3 | B ×5 called a different number of times
      - ⇢ / + ⇢           an outgoing request made in only one
      ⏱ name  A#3 4ms | B#3 31ms            at least twice as slow, and by 5 ms or more
    A#n and B#n are handles in each trace, for "pinpoint call <trace> <n>".
    --values  also report calls whose arguments or returned value differ. Off by default,
              since ids and times differ in every run.

pinpoint detail full [--fn <name>] [--url <part>] [--app <name>] [--count <n>]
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
    "pinpoint detail off" removes the rules.

pinpoint clear [--keep <n>]
    Deletes every trace, or all but the newest n. Safe while the recorder is running. Clear
    before reproducing a problem so the list holds only that run. Trace numbers are positions
    in the file, so clearing renumbers what is kept: note what you need from a trace first.

Setup: a pinpoint.json in this directory or one above it (paths relative to that file):
    { "out": ".pinpoint/traces.jsonl", "apps": { "api": ["apps/api", "packages"], "proxy": "apps/proxy" } }
  "out" is the trace file. With "apps", only processes started in the package that holds an
  app's first directory are recorded, under that name, and code in all of its directories is
  recorded. Two apps in one
  directory are told apart by the package script that starts each:
    "worker": { "dirs": ["apps/api", "packages"], "script": "dev:worker" }
  For one app: { "root": "src" }.
  Every reading command takes --file <file> to read another trace file.

`;
