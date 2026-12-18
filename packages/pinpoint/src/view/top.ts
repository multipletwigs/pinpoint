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

/**
 * Where a trace's calls went: one row per function with how often it ran and how many calls each
 * run set off beneath it, or one row per directory with how many calls ran there and how many
 * times outside code called into it. Many calls from few entries marks work that fans out;
 * `callers` then shows who sets it off. Times are left out: a call's duration includes what it
 * awaits, so time cannot be divided between functions in async code.
 */
export function renderTop(record: TraceRecord, options: TopOptions = {}): string {
  const wanted = options.callers?.replace(/\/+$/, "");
  let wantsDir = false;
  const rows = new Map<string, Row>();
  const callers = new Map<string, Row>();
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
    if (wanted === undefined || !caller) return;
    if (siteMatches(fn, wanted)) tally(callers, place(caller), calls, calls + under);
    else if (inside(fn, wanted)) {
      wantsDir = true;
      if (!inside(caller, wanted)) tally(callers, `${place(caller)}  calls  ${place(fn)}`, calls, calls + under);
    }
  };
  const without = (options.without ?? []).map((w) => w.replace(/\/+$/, ""));
  const hasWithout = without.length > 0;
  const left = (fn: Site): boolean => hasWithout && without.some((w) => siteMatches(fn, w) || inside(fn, w));
  const numbered = numberedCalls(record);
  const start = options.under === undefined ? record.tree : numbered[options.under - 1];
  if (!start) return `no call #${options.under} in this trace (handles run from #1 to #${numbered.length})`;
  const total = options.under === undefined ? record.calls : 1 + all(start);
  let unnamed = 0;
  let leftOut = 0;
  // Single O(N) bottom-up pass: returns the number of non-excluded calls beneath `n`.
  (function visit(n: TraceNode, parent: TraceNode | undefined): number {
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
  })(start, undefined);

  const limit = options.limit ?? 20;
  const out = [`${headline(record)}  ${record.calls} calls  ${record.ms ?? "?"}ms`];
  if (options.under !== undefined) out.push(`under #${options.under} ${place(start.fn)}: ${total} calls`);
  if (without.length) out.push(`without ${without.join(", ")}: ${leftOut} calls left out, ${total - leftOut} remain`);
  const print = (found: Row[], line: (r: Row) => string): void => {
    for (const r of found.slice(0, limit)) out.push(line(r));
    if (found.length > limit) out.push(`(${limit} of ${found.length} shown; --limit ${found.length} for all)`);
  };
  if (wanted !== undefined) {
    const found = [...callers.values()].sort((a, b) => b.extra - a.extra);
    const times = found.reduce((sum, r) => sum + r.calls, 0);
    if (!found.length) out.push(wantsDir ? `nothing outside ${wanted} calls into it in this trace` : `no call to ${wanted}, and no call into a directory of that name, is in this trace`);
    else {
      out.push(wantsDir ? `${wanted} was called into ${times} times from outside:` : `${wanted} ran ${times} times, called by:`);
      out.push(`${cell("times", 7)}  ${cell("calls set off", 13)}  ${wantsDir ? "caller  calls  function" : "caller"}`);
      print(found, (r) => `${cell(r.calls, 7)}  ${cell(r.extra, 13)}  ${r.label}`);
    }
  } else if (options.dirs) {
    out.push(`${cell("calls", 7)}  ${cell("entered", 7)}  ${cell("calls each entry", 16)}  directory`);
    print([...rows.values()].sort((a, b) => b.calls - a.calls), (r) => `${cell(r.calls, 7)}  ${cell(r.extra, 7)}  ${cell(r.extra ? rate(r.calls / r.extra) : "", 16)}  ${r.label}`);
  } else {
    out.push(`${cell("calls", 7)}  ${cell("under each", 10)}  function`);
    print([...rows.values()].sort((a, b) => b.calls - a.calls), (r) => `${cell(r.calls, 7)}  ${cell(rate(r.extra / r.calls), 10)}  ${r.label}`);
  }
  if (unnamed > 0) {
    const url = record.inbound ? ` --url ${record.inbound.url.split("?")[0]}` : "";
    out.push("", `${unnamed} of the ${total} calls ran inside counted calls and have no name in this trace, so they are in no row.`, `For complete numbers: pinpoint detail full${url}, then run it again.`);
  }
  return out.join("\n");
}
