import type { TraceNode } from "../types.ts";
import { headline } from "./shared.ts";
import type { TraceFile, TraceHeader } from "./tracefile.ts";

/** What a trace is: the request that started it, `[startup]`, or the function that started it. */
export const describe = (h: TraceHeader): string => headline({ ...h, app: undefined });

/**
 * One line per trace, oldest first: its number in the file, the app, the request, `kept/total calls`
 * (how many calls are written in full, out of how many ran), and how long it took.
 */
export function renderList(file: TraceFile, options: ListOptions = {}): string {
  const headers = Array.from({ length: file.count }, (_, i) => file.header(i));
  const width = headers.reduce((w, h) => Math.max(w, h.app?.length ?? 0), 0);
  let out: string[] = [];
  headers.forEach((h, i) => {
    if (options.app !== undefined && h.app !== options.app) return;
    if (options.since !== undefined && Date.parse(h.wall) < options.since) return;
    out.push(`${String(i + 1).padStart(3)}  ${clock(h.wall)}  ${width ? `${(h.app ?? "").padEnd(width)}  ` : ""}${describe(h)}  ${h.kept ?? h.calls}/${h.calls} calls${h.ms === undefined ? "" : `  ${h.ms}ms`}${h.detail ? `  ${h.detail}` : ""}`);
  });
  const matched = out.length;
  if (options.last !== undefined && matched > options.last) out = [`(${matched - options.last} earlier traces not shown)`, ...out.slice(-options.last)];
  return matched ? out.join("\n") : "no trace matches";
}

export interface ListOptions {
  app?: string;
  /** Only traces that started at or after this time (ms since the epoch). */
  since?: number;
  /** Only the newest this many of the traces that match. */
  last?: number;
}

/** When a trace started, as local `HH:MM:SS`. */
const clock = (wall: string): string => new Date(wall).toTimeString().slice(0, 8);

/**
 * Positions (from 0) of the traces `which` names: `all`, `last`, a trace number from `renderList`,
 * or a substring of the inbound URL. With `app`, only that app's traces are considered; a trace
 * number still counts every trace in the file.
 */
export function selectTraces(file: TraceFile, which: string, app?: string): number[] {
  if (/^\d+$/.test(which)) return Number(which) >= 1 && Number(which) <= file.count ? [Number(which) - 1] : [];
  const mine: number[] = [];
  // Newest first, so `last` stops at the first trace it accepts.
  for (let i = file.count - 1; i >= 0; i--) {
    const h = file.header(i);
    if (app !== undefined && h.app !== app) continue;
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
  const more = value.split(text).length - 2;
  return `${from > 0 ? "…" : ""}${value.slice(from, to).replace(/\s+/g, " ")}${to < value.length ? "…" : ""}${more > 0 ? `  (+${more} more in this value)` : ""}`;
}

/**
 * Every place `text` appears in the chosen traces: in a call's arguments or result, in the
 * request or response of an outgoing call, or in a function's name or file. One line per place,
 * with the call's handle for `pinpoint call`.
 */
export function renderFind(file: TraceFile, text: string, indices: number[]): string {
  // The line as written escapes quotes and backslashes, so only plain text can be checked against it.
  const plain = !/["\\]/.test(text);
  const out: string[] = [];
  let hits = 0;
  let cutBodies = 0;
  for (const i of indices) {
    cutBodies += file.header(i).cut ?? 0;
    if (plain && !file.raw(i).includes(text)) continue;
    const record = file.record(i);
    const found: string[] = [];
    let handle = 0;
    const check = (where: string, label: string, value: string | undefined): void => {
      if (value !== undefined && value.includes(text)) found.push(`  ${where}  ${label}: ${snippet(value, text)}`);
    };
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

