import type { CallOptions } from "./tree.ts";
import { renderCall, renderTree } from "./tree.ts";
import { renderTop } from "./top.ts";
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
    if (!name || !known.includes(name)) fail(`unknown option ${arg}`);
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

function list(argv: string[], load: Open, extras?: ReadExtras): string {
  const { flags, rest } = parseArgs(argv, ["file", "app", "last", "since"]);
  if (rest.length) fail(`unexpected argument ${rest[0]}`);
  const since = flags.since === undefined ? undefined : sinceTime(flags.since);
  const file = load(flags.file, true);
  if (!file.count) return "No traces recorded yet.";
  // The size is on every listing, so whoever is recording sees the file grow and clears it.
  return `${renderList(file, { app: flags.app, since, last: wholeNumber("--last", flags.last, 1), humanSpans: extras?.humanSpans })}\n\n${file.count} traces, ${size(file.bytes)}.${file.bytes >= LARGE / 8 ? ` ${clearHint}` : ""}`;
}

function show(argv: string[], load: Open): string {
  const { flags, rest } = parseArgs(argv, ["file", "app", "under", "fn", "width"], ["all", "io"]);
  if (rest.length > 1) fail(`unexpected argument ${rest[1]}`);
  const width = wholeNumber("--width", flags.width, 20);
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
  // A cut line ends in "…"; "pinpoint call <n>" has the whole value.
  const cut = width === undefined ? text : text.split("\n").map((line) => (line.length > width ? `${line.slice(0, width - 1)}…` : line)).join("\n");
  const counted = trace.calls - (trace.kept ?? trace.calls);
  return counted <= 0 ? cut : `${cut}\n\n${counted} quick ${counted === 1 ? "call is" : "calls are"} counted (×N), not written. "pinpoint call <n>" opens any #n; "pinpoint --help" explains the notation.`;
}

function call(argv: string[], load: Open): string {
  const { flags, rest } = parseArgs(argv, ["file", "app", "only", "max"]);
  if (!rest.length || rest.length > 2) fail('call needs a call number: "pinpoint call [<trace>] <n>"');
  const only = flags.only;
  if (only !== undefined && only !== "args" && only !== "result" && only !== "io") fail(`--only must be args, result or io, got ${only}`);
  const file = load(flags.file);
  const trace = file.record(pick(file, rest.length === 2 ? rest[0]! : "last", flags.app));
  const options: CallOptions = { only: only as CallOptions["only"], max: wholeNumber("--max", flags.max, 1) };
  return renderCall(trace, wholeNumber("the call number", rest.at(-1), 1)!, options);
}

function find(argv: string[], load: Open): string {
  const { flags, rest } = parseArgs(argv, ["file", "app"]);
  const [text, which, extra] = rest;
  if (!text || extra !== undefined) fail('find needs the text to look for: "pinpoint find <text> [<trace>]"');
  const file = load(flags.file);
  const indices = selectTraces(file, which ?? "all", flags.app);
  if (!indices.length) fail(file.count ? `no trace matches "${which}"` : "no traces recorded yet");
  return renderFind(file, text!, indices);
}

function top(argv: string[], load: Open): string {
  const { flags, rest } = parseArgs(argv, ["file", "app", "callers", "without", "under", "limit"], ["dirs"]);
  if (rest.length > 1) fail(`unexpected argument ${rest[1]}`);
  const file = load(flags.file);
  const trace = file.record(pick(file, rest[0] ?? "last", flags.app));
  return renderTop(trace, { dirs: flags.dirs !== undefined, callers: flags.callers, without: flags.without?.split(",").filter(Boolean), under: wholeNumber("--under", flags.under, 1), limit: wholeNumber("--limit", flags.limit, 1) });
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
