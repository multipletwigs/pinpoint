import { siteMatches, type Site, type TraceNode, type TraceRecord } from "../types.ts";
import { headline } from "./shared.ts";
import { numberedCalls } from "./tree.ts";

export interface TopOptions {
  /** Total by directory instead of by function. */
  dirs?: boolean;
  /**
   * Instead of the table: who called this. A function (a name, or file:line) lists its callers;
   * a directory lists the calls that came into it from code outside it.
   */
  callers?: string;
  /** Leave these out, with everything they call: functions (a name, or file:line) or directories. */
  without?: string[];
  /** Count only the call with this handle (from `renderTree`) and what is under it. */
  under?: number;
  /** Rows to print (default 20). */
  limit?: number;
}

interface Row {
  label: string;
  calls: number;
  /** By function: calls made beneath all of its runs together. By directory: calls into it from outside. */
  extra: number;
}

/** Every call under `n`, counted ones included. */
const all = (n: TraceNode): number => (n.hiddenCalls ?? 0) + n.children.reduce((sum, c) => sum + 1 + all(c), 0);
const place = (fn: Site): string => (fn.file ? `${fn.name} ${fn.file}:${fn.line}` : fn.name);
/** The directory part of a recorded file, which always uses forward slashes. */
const dirOf = (fn: Site): string => (fn.file ? (fn.file.includes("/") ? fn.file.slice(0, fn.file.lastIndexOf("/")) || "/" : ".") : fn.name);
const inside = (fn: Site, dir: string): boolean => dirOf(fn) === dir || dirOf(fn).startsWith(`${dir}/`);
const cell = (v: number | string, width: number): string => String(v).padStart(width);
const rate = (n: number): string => n.toFixed(n < 10 ? 1 : 0);

/** The line `top` starts with: the one trace, or how many traces are counted together. */
function heading(records: TraceRecord[], calls: number): string {
  if (records.length === 1) return `${headline(records[0]!)}  ${calls} calls  ${records[0]!.ms ?? "?"}ms`;
  return `${records.length} traces  ${calls} calls`;
}

/**
 * Where a trace's calls went (or several traces', counted together): one row per function with how often it ran and how many calls each
 * run set off beneath it, or one row per directory with how many calls ran there and how many
 * times outside code called into it. Many calls from few entries marks work that fans out;
 * `callers` then shows who sets it off. Times are left out: a call's duration includes what it
 * awaits, so time cannot be divided between functions in async code.
 */
export function renderTop(traces: TraceRecord | TraceRecord[], options: TopOptions = {}): string {
  const records = Array.isArray(traces) ? traces : [traces];
  const wanted = options.callers?.replace(/\/+$/, "");
  let wantsDir = false;
  const rows = new Map<string, Row>();
  const callers = new Map<string, Row>();
  /** Calls to the function `callers` names that ran inside counted calls, where no caller is kept. */
  let callerUnknown = 0;
  const tally = (into: Map<string, Row>, label: string, calls: number, extra: number): void => {
    const row = into.get(label) ?? { label, calls: 0, extra: 0 };
    row.calls += calls;
    row.extra += extra;
    into.set(label, row);
  };
  /** One or more calls to `fn` made by `caller`, with the calls they set off beneath them. */
  const add = (fn: Site, caller: Site | undefined, calls: number, under: number): void => {
    if (options.dirs) tally(rows, dirOf(fn), calls, caller && dirOf(caller) !== dirOf(fn) ? calls : 0);
    else tally(rows, place(fn), calls, under);
    if (wanted === undefined) return;
    if (!caller) {
      if (siteMatches(fn, wanted) || inside(fn, wanted)) callerUnknown += calls;
      return;
    }
    if (siteMatches(fn, wanted)) tally(callers, place(caller), calls, calls + under);
    else if (inside(fn, wanted)) {
      wantsDir = true;
      if (!inside(caller, wanted)) tally(callers, `${place(caller)}  calls  ${place(fn)}`, calls, calls + under);
    }
  };
  const without = (options.without ?? []).map((w) => w.replace(/\/+$/, ""));
  const hasWithout = without.length > 0;
  const left = (fn: Site): boolean => hasWithout && without.some((w) => siteMatches(fn, w) || inside(fn, w));
  let start: TraceNode | undefined;
  if (options.under !== undefined) {
    if (records.length !== 1) return "--under names a call in one trace; give the trace instead of all";
    const numbered = numberedCalls(records[0]!);
    start = numbered[options.under - 1];
    if (!start) return `no call #${options.under} in this trace (handles run from #1 to #${numbered.length})`;
  }
  const total = start ? 1 + all(start) : records.reduce((sum, r) => sum + r.calls, 0);
  let unnamed = 0;
  let leftOut = 0;
  // Single O(N) bottom-up pass: returns the number of non-excluded calls beneath `n`.
  const visit = (n: TraceNode, parent: TraceNode | undefined): number => {
    if (hasWithout && left(n.fn)) {
      leftOut += 1 + all(n);
      return 0;
    }
    let direct = 0;
    let hiddenLeft = 0;
    for (const h of n.hidden ?? []) {
      direct += h.calls;
      if (hasWithout && left(h.fn)) {
        leftOut += h.calls;
        hiddenLeft += h.calls;
      } else add(h.fn, n.fn, h.calls, 0);
    }
    unnamed += (n.hiddenCalls ?? direct) - direct;
    // What the counted calls called is known by function, not by caller.
    for (const f of n.hiddenInside ?? []) {
      unnamed -= f.calls;
      if (hasWithout && left(f.fn)) leftOut += f.calls;
      else add(f.fn, undefined, f.calls, 0);
    }
    let under = (n.hiddenCalls ?? 0) - hiddenLeft;
    for (const c of n.children) {
      if (hasWithout && left(c.fn)) leftOut += 1 + all(c);
      else under += 1 + visit(c, n);
    }
    add(n.fn, parent?.fn, 1, under);
    return under;
  };
  for (const root of start ? [start] : records.map((r) => r.tree)) visit(root, undefined);

  const limit = options.limit ?? 20;
  const where = records.length === 1 ? "this trace" : "these traces";
  const out = [heading(records, records.reduce((sum, r) => sum + r.calls, 0))];
  if (start) out.push(`under #${options.under} ${place(start.fn)}: ${total} calls`);
  if (without.length) out.push(`without ${without.join(", ")}: ${leftOut} calls left out, ${total - leftOut} remain`);
  const print = (found: Row[], line: (r: Row) => string): void => {
    for (const r of found.slice(0, limit)) out.push(line(r));
    if (found.length > limit) out.push(`(${limit} of ${found.length} shown; --limit ${found.length} for all)`);
  };
  if (wanted !== undefined) {
    const found = [...callers.values()].sort((a, b) => b.extra - a.extra);
    const times = found.reduce((sum, r) => sum + r.calls, 0);
    if (!found.length && callerUnknown) out.push(`${wanted} ran ${callerUnknown} times in ${where}, all inside counted calls, so who called it was not kept.`);
    else if (!found.length) out.push(wantsDir ? `nothing outside ${wanted} calls into it in ${where}` : `no call to ${wanted}, and no call into a directory of that name, is in ${where}`);
    else {
      out.push(wantsDir ? `${wanted} was called into ${times} times from outside:` : `${wanted} ran ${times} times, called by:`);
      out.push(`${cell("times", 7)}  ${cell("calls set off", 13)}  ${wantsDir ? "caller  calls  function" : "caller"}`);
      print(found, (r) => `${cell(r.calls, 7)}  ${cell(r.extra, 13)}  ${r.label}`);
      if (callerUnknown) out.push(`(+${callerUnknown} more inside counted calls, whose callers were not kept)`);
    }
  } else if (options.dirs) {
    out.push(`${cell("calls", 7)}  ${cell("entered", 7)}  ${cell("calls each entry", 16)}  directory`);
    print([...rows.values()].sort((a, b) => b.calls - a.calls), (r) => `${cell(r.calls, 7)}  ${cell(r.extra, 7)}  ${cell(r.extra ? rate(r.calls / r.extra) : "", 16)}  ${r.label}`);
  } else {
    out.push(`${cell("calls", 7)}  ${cell("under each", 10)}  function`);
    print([...rows.values()].sort((a, b) => b.calls - a.calls), (r) => `${cell(r.calls, 7)}  ${cell(rate(r.extra / r.calls), 10)}  ${r.label}`);
  }
  const inbound = records.length === 1 ? records[0]!.inbound : undefined;
  const again = `pinpoint detail full${inbound ? ` --url ${inbound.url.split("?")[0]}` : ""}, then run it again`;
  if (unnamed > 0) out.push("", `${unnamed} of the ${total} calls ran inside counted calls and have no name in ${where}, so they are in no row.`, `For complete numbers: ${again}.`);
  else if (callerUnknown) out.push("", `To see who calls ${wanted}: ${again}.`);
  return out.join("\n");
}

export interface ByOptions {
  /** The function whose calls are grouped: a name, or file:line. */
  fn: string;
  /** What to group them by, in order: "result", "args", or the name of a field in the arguments (else in the result). */
  by: string[];
  limit?: number;
}

const BY_VALUE = 60;
const clip = (s: string): string => (s.length > BY_VALUE ? `${s.slice(0, BY_VALUE - 1)}…` : s);

/** The value of `field` in a value preview (`{type:"node.updated", n:3}`), or undefined if it has none. */
function field(preview: string | undefined, name: string): string | undefined {
  if (preview === undefined) return undefined;
  const key = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`(?:^|[{,]\\s*)${key}:("(?:[^"\\\\]|\\\\.)*"|\\{[^}]*\\}|\\[[^\\]]*\\]|[^,}\\]]+)`).exec(preview);
  return m?.[1]?.trim();
}

/**
 * What a call returned, as a kind: a short value as is, an object or list as its shape (`{…}`,
 * `Order {…}`, `[…]`), or "threw" and the error's first line. A field name in --by tells objects apart.
 */
function result(n: { ret?: string; err?: string; open?: true }): string {
  if (n.err !== undefined) return `threw ${clip(n.err.split("\n")[0]!)}`;
  if (n.ret === undefined) return n.open ? "(still running)" : "(no result)";
  const shape = /^([\w$]*\s*)([{[])/.exec(n.ret);
  return shape ? `${shape[1]}${shape[2] === "{" ? "{…}" : "[…]"}` : clip(n.ret);
}

/**
 * The calls to one function, counted by what they were given or returned: the questions "how many
 * of these returned null?" or "which event types got through?" without a script. Calls that were
 * only counted (×N) kept no values, so they are reported apart, with the command that writes them.
 */
export function renderBy(records: TraceRecord[], options: ByOptions): string {
  const groups = new Map<string, number>();
  let ran = 0;
  let unknown = 0;
  /** Every function the name matched, with how often it ran: a name can belong to several. */
  const sites = new Map<string, number>();
  const saw = (fn: Site, calls: number): void => {
    sites.set(place(fn), (sites.get(place(fn)) ?? 0) + calls);
  };
  /** The written call whose counted calls to the function were most, for the hint. */
  const holders = new Map<string, number>();
  const part = (key: string, n: { args?: string; full?: { args?: string; out?: string }; ret?: string; err?: string; open?: true }): string => {
    if (key === "result") return result(n);
    if (key === "args") return clip(n.full?.args ?? n.args ?? "");
    return field(n.full?.args ?? n.args, key) ?? field(n.full?.out ?? n.ret, key) ?? `(no ${key})`;
  };
  const visit = (n: TraceNode): void => {
    if (siteMatches(n.fn, options.fn)) {
      saw(n.fn, 1);
      ran++;
      const label = options.by.map((k) => part(k, n)).join("  ");
      groups.set(label, (groups.get(label) ?? 0) + 1);
    }
    for (const h of n.hidden ?? []) {
      if (!siteMatches(h.fn, options.fn)) continue;
      saw(h.fn, h.calls);
      ran += h.calls;
      unknown += h.calls;
      holders.set(n.fn.name, (holders.get(n.fn.name) ?? 0) + h.calls);
    }
    for (const f of n.hiddenInside ?? []) {
      if (!siteMatches(f.fn, options.fn)) continue;
      saw(f.fn, f.calls);
      ran += f.calls;
      unknown += f.calls;
      holders.set(n.fn.name, (holders.get(n.fn.name) ?? 0) + f.calls);
    }
    n.children.forEach(visit);
  };
  records.forEach((r) => visit(r.tree));
  const where = records.length === 1 ? "this trace" : `${records.length} traces`;
  if (!sites.size) return `no call to ${options.fn} is in ${where}`;
  const limit = options.limit ?? 20;
  if (sites.size > 1) {
    const found = [...sites].sort((a, b) => b[1] - a[1]);
    const out = [`${options.fn} names ${found.length} functions in ${where}; give one as file:line:`, ...found.slice(0, limit).map(([label, times]) => `${cell(times, 7)}  ${label}`)];
    if (found.length > limit) out.push(`(${limit} of ${found.length} shown; --limit ${found.length} for all)`);
    return out.join("\n");
  }
  const out = [`${[...sites.keys()][0]} ran ${ran} ${ran === 1 ? "time" : "times"} in ${where}; by ${options.by.join(", ")}:`];
  const found = [...groups].sort((a, b) => b[1] - a[1]);
  if (found.length) out.push(`${cell("times", 7)}  ${options.by.join("  ")}`);
  for (const [label, times] of found.slice(0, limit)) out.push(`${cell(times, 7)}  ${label}`);
  if (found.length > limit) out.push(`(${limit} of ${found.length} shown; --limit ${found.length} for all)`);
  if (unknown) {
    const holder = [...holders].sort((a, b) => b[1] - a[1])[0]![0];
    out.push("", `${unknown} of the ${ran} were only counted (×N), so their values were not kept. "pinpoint detail full --fn ${holder}", then run it again, writes them.`);
  }
  return out.join("\n");
}

/**
 * What went wrong, across the traces, counted where it began: calls that threw while nothing written
 * under them did, and generators that did not finish (in Effect code, how a failure or an
 * interruption shows: Effect drops the generator it passes through) while none under them was
 * dropped. Grouped by function and error, each row with one place to open with "pinpoint call".
 * `numbers` are the traces' numbers in the file, in the order of `records`.
 */
export function renderThrew(records: TraceRecord[], numbers: number[], options: { limit?: number } = {}): string {
  const threw = new Map<string, { times: number; label: string; error: string; at: string }>();
  const dropped = new Map<string, { times: number; label: string; error: string; at: string }>();
  let threwBegan = 0;
  let passed = 0;
  let droppedBegan = 0;
  const count = (into: Map<string, { times: number; label: string; error: string; at: string }>, n: TraceNode, error: string, at: string): void => {
    const key = `${place(n.fn)}\u0000${error}`;
    const row = into.get(key) ?? { times: 0, label: place(n.fn), error, at };
    row.times++;
    into.set(key, row);
  };
  records.forEach((record, i) => {
    let handle = 0;
    // Pre-order, so the handles are the ones "pinpoint show" and "pinpoint call" use.
    const visit = (n: TraceNode): void => {
      handle++;
      const at = `pinpoint call ${numbers[i]} ${handle}`;
      if (n.err !== undefined) {
        if (n.children.some((c) => c.err !== undefined)) passed++;
        else {
          threwBegan++;
          count(threw, n, clip(n.err.split("\n")[0]!), at);
        }
      } else if (n.dropped && !n.children.some((c) => c.dropped || c.err !== undefined)) {
        droppedBegan++;
        count(dropped, n, "did not finish", at);
      }
      n.children.forEach(visit);
    };
    visit(record.tree);
  });
  const where = records.length === 1 ? "this trace" : `${records.length} traces`;
  if (!threwBegan && !droppedBegan) return `Nothing threw in ${where}, and no generator was left unfinished.`;
  const limit = options.limit ?? 20;
  const out: string[] = [];
  const table = (rows: Map<string, { times: number; label: string; error: string; at: string }>, heading: string, error: boolean): void => {
    const found = [...rows.values()].sort((a, b) => b.times - a.times);
    out.push(heading, `${cell("times", 7)}  function${error ? "  —  error" : ""}  —  one of them`);
    for (const r of found.slice(0, limit)) out.push(`${cell(r.times, 7)}  ${r.label}${error ? `  —  ${r.error}` : ""}  —  ${r.at}`);
    if (found.length > limit) out.push(`(${limit} of ${found.length} shown; --limit ${found.length} for all)`);
  };
  if (threwBegan) table(threw, `${threwBegan} ${threwBegan === 1 ? "call" : "calls"} in ${where} threw where the error began${passed ? `; ${passed} more passed one up` : ""}:`, true);
  if (droppedBegan) {
    if (out.length) out.push("");
    table(dropped, `${droppedBegan} ${droppedBegan === 1 ? "generator" : "generators"} in ${where} did not finish, where it began (in Effect code: a failure or an interruption passed through):`, false);
  }
  return out.join("\n");
}
