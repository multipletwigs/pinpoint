import type { TraceNode } from "../types.ts";
import { traceKey } from "./human.ts";
import { headline } from "./shared.ts";
import type { TraceFile, TraceHeader } from "./tracefile.ts";

/** What a trace is: the request that started it, `[startup]`, or the function that started it. */
export const describe = (h: TraceHeader): string => headline({ ...h, app: undefined });

/**
 * One line per trace, oldest first: its number in the file, the app, the request, `kept/total calls`
 * (how many calls are written in full, out of how many ran), and how long it took.
 */
export function renderList(file: TraceFile, options: ListOptions = {}): string {
  // When only `--last` is set, read only the tail headers instead of scanning the entire file.
  const onlyLast = options.last !== undefined && options.app === undefined && options.since === undefined;
  const from = onlyLast ? Math.max(0, file.count - options.last!) : 0;
  const apps = appSet(options.app);
  const items: { index: number; h: TraceHeader }[] = [];
  let width = 0;
  for (let i = from; i < file.count; i++) {
    const h = file.header(i);
    if (apps !== undefined && !apps.has(h.app ?? "")) continue;
    if (options.since !== undefined && Date.parse(h.wall) < options.since) continue;
    if (h.app && h.app.length > width) width = h.app.length;
    items.push({ index: i, h });
  }
  const matched = onlyLast ? file.count : items.length;
  if (!matched) return "no trace matches";
  const shown = !onlyLast && options.last !== undefined && items.length > options.last ? items.slice(-options.last) : items;
  const hidden = matched - shown.length;
  const out: string[] = hidden > 0 ? [`(${hidden} earlier traces not shown)`] : [];
  for (const { index: i, h } of shown) {
    const spans = options.humanSpans?.[traceKey(h)];
    out.push(`${String(i + 1).padStart(3)}  ${clock(h.wall)}  ${width ? `${(h.app ?? "").padEnd(width)}  ` : ""}${describe(h)}  ${h.kept ?? h.calls}/${h.calls} calls${h.ms === undefined ? "" : `  ${h.ms}ms`}${h.detail ? `  ${h.detail}` : ""}${spans ? `  · ${spans} ${spans === 1 ? "span" : "spans"}` : ""}`);
  }
  return out.join("\n");
}

export interface ListOptions {
  app?: string;
  /** Only traces that started at or after this time (ms since the epoch). */
  since?: number;
  /** Only the newest this many of the traces that match. */
  last?: number;
  /** Span counts per `traceKey(header)`, for traces that have a saved `pinpoint human` view. */
  humanSpans?: Record<string, number>;
}

/** The apps an `--app` value names: one, or several separated by commas. */
const appSet = (app: string | undefined): Set<string> | undefined => (app === undefined ? undefined : new Set(app.split(",").map((a) => a.trim()).filter(Boolean)));

/** When a trace started, as local `HH:MM:SS`. */
const clock = (wall: string): string => new Date(wall).toTimeString().slice(0, 8);

/**
 * Positions (from 0) of the traces `which` names: `all`, `last`, a trace number from `renderList`,
 * or a substring of the inbound URL. With `app`, only that app's traces are considered; a trace
 * number still counts every trace in the file.
 */
export function selectTraces(file: TraceFile, which: string, app?: string): number[] {
  if (/^\d+$/.test(which)) return Number(which) >= 1 && Number(which) <= file.count ? [Number(which) - 1] : [];
  const apps = appSet(app);
  const mine: number[] = [];
  // Newest first, so `last` stops at the first trace it accepts.
  for (let i = file.count - 1; i >= 0; i--) {
    const h = file.header(i);
    if (apps !== undefined && !apps.has(h.app ?? "")) continue;
    if (which === "last") return [i];
    if (which === "all" || (h.inbound ? h.inbound.url.includes(which) : !h.startup && h.name?.includes(which))) mine.push(i);
  }
  return mine.reverse();
}

const SNIPPET = 60;
const HITS_PER_TRACE = 20;

/** `…text around the first match…`, and how many more matches the value holds. */
function snippet(value: string, text: string): string {
  const at = value.indexOf(text);
  const from = Math.max(0, at - SNIPPET);
  const to = Math.min(value.length, at + text.length + SNIPPET);
  let more = 0;
  for (let pos = value.indexOf(text, at + text.length); pos !== -1; pos = value.indexOf(text, pos + text.length)) more++;
  return `${from > 0 ? "…" : ""}${value.slice(from, to).replace(/\s+/g, " ")}${to < value.length ? "…" : ""}${more > 0 ? `  (+${more} more in this value)` : ""}`;
}

/**
 * Every place `text` appears in the chosen traces: in the incoming request URL, in a call's
 * arguments or result, in the request or response of an outgoing call, or in a function's name
 * or file. One line per place, with the call's handle for `pinpoint call`.
 */
export function renderFind(file: TraceFile, text: string, indices: number[]): string {
  // JSON-escaped form of `text` for a fast raw-line pre-filter before JSON.parse.
  // Go's encoding/json escapes `<`, `>`, `&` as `\u003c` etc., so skip the pre-filter if those appear.
  const rawNeedle = /[<>&]/.test(text) ? null : JSON.stringify(text).slice(1, -1);
  const out: string[] = [];
  let hits = 0;
  let cutBodies = 0;
  for (const i of indices) {
    cutBodies += file.header(i).cut ?? 0;
    if (rawNeedle !== null && !file.raw(i).includes(rawNeedle)) continue;
    const record = file.record(i);
    const found: string[] = [];
    let handle = 0;
    const check = (where: string, label: string, value: string | undefined): void => {
      if (value !== undefined && value.includes(text)) found.push(`  ${where}  ${label}: ${snippet(value, text)}`);
    };
    if (record.inbound) check("request", "url", record.inbound.url);
    (function visit(n: TraceNode): void {
      const where = `#${++handle} ${n.fn.name}${n.fn.file ? ` ${n.fn.file}:${n.fn.line}` : ""}`;
      if (`${n.fn.name} ${n.fn.file}`.includes(text)) found.push(`  ${where}  (the function itself)`);
      check(where, "args", n.full?.args ?? n.args);
      check(where, n.err !== undefined ? "threw" : "returned", n.full?.out ?? n.err ?? n.ret);
      for (const e of n.edges ?? []) {
        const call = `${where}  ⇢ ${e.rpc ?? e.method}`;
        check(call, "url", e.url);
        check(call, "req", e.reqBody);
        check(call, "res", e.resBody);
      }
      for (const h of n.hidden ?? []) {
        const group = `under ${where}  ${h.fn.name} ×${h.calls}`;
        for (const sample of h.last ? [h.first, h.last] : [h.first]) {
          check(group, "args", sample.args);
          check(group, "returned", sample.ret);
        }
      }
      n.children.forEach(visit);
    })(record.tree);
    if (!found.length) continue;
    hits += found.length;
    out.push(`trace ${i + 1}  ${headline(record)}`, ...found.slice(0, HITS_PER_TRACE));
    if (found.length > HITS_PER_TRACE) out.push(`  (+${found.length - HITS_PER_TRACE} more places in this trace)`);
  }
  if (!hits) out.push(`"${text}" does not appear in ${indices.length === 1 ? "this trace" : `these ${indices.length} traces`}.`);
  const notes = ["Calls that were only counted (×N lines) keep two sample values each, so a value passed only to those can be missed."];
  if (cutBodies) notes.unshift(`${cutBodies} recorded request or response ${cutBodies === 1 ? "body was" : "bodies were"} cut short, so text past the cut is not searched.`);
  if (!hits || cutBodies) out.push("", ...notes.slice(0, hits ? 1 : 2));
  return out.join("\n");
}

