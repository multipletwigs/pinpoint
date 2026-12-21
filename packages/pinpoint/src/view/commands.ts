import type { TraceRecord } from "../types.ts";
import type { CallOptions } from "./tree.ts";
import { numberedCalls, renderCall, renderTree } from "./tree.ts";
import { renderBy, renderThrew, renderTop } from "./top.ts";
import { renderDiff } from "./diff.ts";
import { renderFind, renderList, selectTraces } from "./list.ts";
import { size, type TraceFile } from "./tracefile.ts";

/** A command that cannot be run as written. The message says what to change. */
export class UsageError extends Error {}

const fail = (message: string): never => {
  throw new UsageError(message);
};

/** Splits `--flag value` pairs (only those in `known`) and bare `--switch`es (in `switches`) from positional arguments. */
export function parseArgs(argv: string[], known: string[], switches: string[] = []): { flags: Record<string, string>; rest: string[] } {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      rest.push(arg);
      continue;
    }
    const [name, inlineValue] = arg.slice(2).split(/=(.*)/s);
    if (name && switches.includes(name)) {
      flags[name] = "true";
      continue;
    }
    if (!name || !known.includes(name)) fail(`unknown option ${arg}; this command takes ${[...known, ...switches].map((f) => `--${f}`).join(", ")}`);
    const value = inlineValue ?? argv[++i];
    if (value === undefined) fail(`${arg} needs a value`);
    flags[name!] = value!;
  }
  return { flags, rest };
}

export const wholeNumber = (name: string, value: string | undefined, min: number): number | undefined => {
  if (value === undefined) return undefined;
  const n = Number(value.replace(/^#/, ""));
  if (!Number.isInteger(n) || n < min) fail(`${name} must be a whole number, ${min} or more`);
  return n;
};

/** A file this large gets a reminder to clear it on every listing (an eighth of it) and every read. */
export const LARGE = 256 * 1024 * 1024;
export const clearHint = "Clear what you no longer need: pinpoint clear, or pinpoint clear --keep <n> for the newest n.";

/** Opens the trace file a command names with `--file`, or the default one. `quiet` leaves out any note about its size. */
export type Open = (file: string | undefined, quiet?: boolean) => TraceFile;

/** The one trace `which` names (the newest, when it names several). */
function pick(file: TraceFile, which: string, app: string | undefined): number {
  const index = selectTraces(file, which, app).at(-1);
  if (index === undefined) fail(file.count ? `no trace matches "${which}"${app ? ` for app ${app}` : ""} (there are ${file.count}; see "pinpoint list")` : "no traces recorded yet");
  return index!;
}

/** `5m` (also s, h): that long ago. `14:05` or `14:05:30`: that local time today. Otherwise a full date and time. */
function sinceTime(value: string): number {
  const ago = /^(\d+)([smh])$/.exec(value);
  if (ago) return Date.now() - Number(ago[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[ago[2] as "s" | "m" | "h"];
  const today = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value);
  if (today) return new Date().setHours(Number(today[1]), Number(today[2]), Number(today[3] ?? 0), 0);
  const at = Date.parse(value);
  if (Number.isNaN(at)) fail(`--since takes 5m, 30s or 2h (that long ago), 14:05 (local time today) or a full date and time, got ${value}`);
  return at;
}

export interface ReadExtras {
  /** Span counts per `traceKey(header)`, for `pinpoint list`. */
  humanSpans?: Record<string, number>;
}

/** Past this many lines, a command's output says how to narrow it. */
const LONG_LIST = 30;
const LONG_TREE = 150;
const MANY_HITS = 20;

function list(argv: string[], load: Open, extras?: ReadExtras): string {
  const { flags, rest } = parseArgs(argv, ["file", "app", "last", "since"]);
  if (rest.length) fail(`unexpected argument ${rest[0]}`);
  const since = flags.since === undefined ? undefined : sinceTime(flags.since);
  const file = load(flags.file, true);
  if (!file.count) return "No traces recorded yet.";
  const listed = renderList(file, { app: flags.app, since, last: wholeNumber("--last", flags.last, 1), humanSpans: extras?.humanSpans });
  const notes: string[] = [];
  if (flags.last === undefined && flags.since === undefined && listed.split("\n").length > LONG_LIST) notes.push("--last 10 lists the newest, --since 5m the recent ones.");
  // The size is on every listing, so whoever is recording sees the file grow and clears it.
  if (file.bytes >= LARGE / 8) notes.push(clearHint);
  return `${listed}\n\n${file.count} traces, ${size(file.bytes)}.${notes.map((n) => ` ${n}`).join("")}`;
}

/**
 * The written call whose quick calls were counted most, named the way `pinpoint detail full --fn`
 * takes it: by name when that is a plain name, else by file:line.
 */
function mostCounted(trace: TraceRecord): { handle: number; name: string; fn: string; calls: number } | undefined {
  let best: { handle: number; name: string; fn: string; calls: number } | undefined;
  numberedCalls(trace).forEach((n, i) => {
    const calls = n.hiddenCalls ?? 0;
    if (calls > 0 && (best === undefined || calls > best.calls)) {
      const plain = /^[\w$.]+$/.test(n.fn.name) && n.fn.name !== "anonymous";
      best = { handle: i + 1, name: n.fn.name, fn: plain || !n.fn.file ? n.fn.name : `${n.fn.file}:${n.fn.line}`, calls };
    }
  });
  return best;
}

function show(argv: string[], load: Open): string {
  const { flags, rest } = parseArgs(argv, ["file", "app", "under", "fn"], ["all", "io"]);
  if (rest.length > 1) fail(`unexpected argument ${rest[1]}`);
  const file = load(flags.file);
  const trace = file.record(pick(file, rest[0] ?? "last", flags.app));
  const text = renderTree(trace, {
    handles: true,
    compact: flags.all === undefined,
    summary: flags.all === undefined,
    under: wholeNumber("--under", flags.under, 1),
    fn: flags.fn?.split(",").filter(Boolean),
    io: flags.io !== undefined,
  });
  const notes: string[] = [];
  const lines = text.split("\n").length;
  if (flags.under === undefined && flags.fn === undefined && flags.io === undefined && lines > LONG_TREE) {
    notes.push(`${lines} lines. To narrow it: --under <n> for call #n and what is under it, --fn <name> for one function's calls, --io for the outgoing requests.`);
  }
  const counted = trace.calls - (trace.kept ?? trace.calls);
  if (counted > 0) {
    const most = mostCounted(trace);
    notes.push(
      `${counted} quick ${counted === 1 ? "call is" : "calls are"} counted (×N), not written.` +
        (most ? ` ${most.calls === counted ? "All" : `${most.calls}`} are under #${most.handle} ${most.name}; "pinpoint detail full --fn ${most.fn}", then run it again, writes them all.` : "") +
        ` "pinpoint --help" explains the notation.`,
    );
  }
  return notes.length ? `${text}\n\n${notes.join("\n")}` : text;
}

function call(argv: string[], load: Open): string {
  const { flags, rest } = parseArgs(argv, ["file", "app", "max"]);
  if (!rest.length || rest.length > 2) fail('call needs a call number: "pinpoint call [<trace>] <n>"');
  const file = load(flags.file);
  const trace = file.record(pick(file, rest.length === 2 ? rest[0]! : "last", flags.app));
  const options: CallOptions = { max: wholeNumber("--max", flags.max, 1) };
  return renderCall(trace, wholeNumber("the call number", rest.at(-1), 1)!, options);
}

function find(argv: string[], load: Open): string {
  const { flags, rest } = parseArgs(argv, ["file", "app"]);
  const [text, which, extra] = rest;
  if (!text || extra !== undefined) fail('find needs the text to look for: "pinpoint find <text> [<trace>]"');
  const file = load(flags.file);
  const indices = selectTraces(file, which ?? "all", flags.app);
  if (!indices.length) fail(file.count ? `no trace matches "${which}"` : "no traces recorded yet");
  const found = renderFind(file, text!, indices);
  // One line per place, and "(+N more places in this trace)" for those left out.
  let places = 0;
  for (const line of found.split("\n")) places += line.startsWith("  (+") ? Number(/\d+/.exec(line)?.[0] ?? 0) : line.startsWith("  ") ? 1 : 0;
  if (which === undefined && flags.app === undefined && indices.length > 1 && places > MANY_HITS) {
    return `${found}\n\nFound in ${places} places. To narrow it: pinpoint find ${JSON.stringify(text)} <trace>, or --app <name>.`;
  }
  return found;
}

function top(argv: string[], load: Open): string {
  const { flags, rest } = parseArgs(argv, ["file", "app", "since", "last", "callers", "without", "under", "fn", "by", "limit"], ["dirs", "threw"]);
  if (rest.length > 1) fail(`unexpected argument ${rest[1]}`);
  const which = rest[0] ?? (flags.since !== undefined || flags.last !== undefined ? "all" : "last");
  if (which !== "all" && (flags.since !== undefined || flags.last !== undefined)) fail('--since and --last choose traces for "all": pinpoint top all --since 5m');
  if ((flags.fn === undefined) !== (flags.by === undefined)) fail('--fn and --by go together: pinpoint top all --fn <name> --by result');
  const file = load(flags.file);
  let indices: number[];
  if (which === "all") {
    const since = flags.since === undefined ? undefined : sinceTime(flags.since);
    indices = selectTraces(file, "all", flags.app).filter((i) => since === undefined || Date.parse(file.header(i).wall) >= since);
    const last = wholeNumber("--last", flags.last, 1);
    if (last !== undefined) indices = indices.slice(-last);
    if (!indices.length) fail(file.count ? "no trace matches" : "no traces recorded yet");
  } else indices = [pick(file, which, flags.app)];
  const records = indices.map((i) => file.record(i));
  const limit = wholeNumber("--limit", flags.limit, 1);
  const text =
    flags.threw !== undefined
      ? renderThrew(records, indices.map((i) => i + 1), { limit })
      : flags.fn !== undefined
      ? renderBy(records, { fn: flags.fn, by: flags.by!.split(",").map((b) => b.trim()).filter(Boolean), limit })
      : renderTop(records, { dirs: flags.dirs !== undefined, callers: flags.callers, without: flags.without?.split(",").filter(Boolean), under: wholeNumber("--under", flags.under, 1), limit });
  if (which === "all" || file.count < 2 || flags.under !== undefined) return text;
  return `${text}\n\nThis is one trace of ${file.count}; "pinpoint top all" counts them together (--since 5m for recent ones).`;
}

function diff(argv: string[], load: Open): string {
  const { flags, rest } = parseArgs(argv, ["file", "app", "limit"], ["values"]);
  if (rest.length !== 2) fail('diff needs two traces: "pinpoint diff <trace> <trace>"');
  const file = load(flags.file);
  const [a, b] = rest.map((which) => pick(file, which, flags.app)) as [number, number];
  const first = file.record(a);
  return renderDiff(first, file.record(b), { a: String(a + 1), b: String(b + 1) }, { values: flags.values !== undefined, limit: wholeNumber("--limit", flags.limit, 1) });
}

/** The commands that only read traces. */
export const READ_COMMANDS = ["list", "show", "call", "find", "top", "diff"] as const;
const readers: Record<string, (argv: string[], open: Open, extras?: ReadExtras) => string> = { list, show, call, find, top, diff };

/** What a reading command prints. Throws a `UsageError` when it cannot be run as written. */
export function readCommand(command: (typeof READ_COMMANDS)[number], argv: string[], open: Open, extras?: ReadExtras): string {
  return readers[command]!(argv, open, extras);
}
