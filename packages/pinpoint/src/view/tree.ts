import { siteMatches, type Hidden, type TraceNode, type TraceRecord } from "../types.ts";
import { bodyLines, edgeLine, headline, inner, where } from "./shared.ts";

/** Characters of each request and response body printed by default; `--all` prints everything recorded. */
const BODY_PREVIEW = 400;
const BODY_FAILED = 2000;

export interface TreeOptions {
  /** Prefix each call with a handle (`#12`) that `under` accepts, and leave the wall-clock time out of the header. */
  handles?: boolean;
  /** Print only the call with this handle and what is under it. */
  under?: number;
  /** Print only calls to functions with one of these names (or `file:line`), each with what is under it. */
  fn?: string[];
  /** Before the whole tree of a larger trace: where it threw, the slowest calls, and its outgoing requests. */
  summary?: boolean;
  /** Print only the calls that made outgoing requests, each with its requests and their bodies. */
  io?: boolean;
  /**
   * Fewer tokens for the same facts, for a model to read: chains of calls that only call the next
   * one share a line, a file path is printed once per run of lines, durations are whole ms and
   * left out under 1 ms, start offsets are left out, and arguments that show nothing are `…`.
   */
  compact?: boolean;
}

/** Splits the inside of an argument preview at its top-level commas. */
function splitArgs(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(s.slice(start, i).trim());
      start = i + 1;
    }
  }
  if (s.slice(start).trim()) parts.push(s.slice(start).trim());
  return parts;
}

/** A preview that names a type or function but shows none of its contents. */
const OPAQUE = /^(?:[A-Za-z_$][\w$]*\{…\}|ƒ [^\s(]+|Promise)$/;
/** Arguments for a compact line: `…` when every one is opaque, otherwise as recorded. */
const compactArgs = (args: string): string => {
  const s = inner(args);
  if (!s || (!s.includes("{…}") && !s.includes("ƒ ") && !s.includes("Promise"))) return s;
  const parts = splitArgs(s);
  return parts.length && parts.every((part) => OPAQUE.test(part)) ? "…" : s;
};
/** Characters of a call's arguments shown where it sits inside a chain. */
const CHAIN_ARGS = 70;
/**
 * Which functions the calls inside a call's quick calls were to, most calls first, as the end of
 * the line that counts them: `: readField ×300, toBase58 ×120, +387 more`. Empty for a trace
 * recorded before these were kept.
 */
export function insideNames(n: TraceNode, inside: number, max = Infinity): string {
  const named = (n.hiddenInside ?? []).slice(0, max);
  if (!named.length) return "";
  const rest = inside - named.reduce((sum, f) => sum + f.calls, 0);
  return `: ${named.map((f) => `${f.fn.name} ×${f.calls}`).join(", ")}${rest > 0 ? `, +${rest} more` : ""}`;
}

/**
 * For each call of a chain, the arguments to print beside its name: those that say something (a
 * statement, an id, a URL), cut short. Nothing for a call given only functions and unopened
 * objects, and nothing for one handed what the call before it was already shown with, so a value
 * passed down a chain is printed once, where it entered.
 */
export function chainArgs(chain: TraceNode[]): string[] {
  let above = "";
  return chain.map((c) => {
    const readable = splitArgs(inner(c.args)).filter((part) => !OPAQUE.test(part)).join(", ");
    // Compared as printed: the same statement with one more field added on the way down is still the same thing to read.
    const shown = readable.length > CHAIN_ARGS ? `${readable.slice(0, CHAIN_ARGS).replace(/…$/, "")}…` : readable;
    if (!shown || shown === above) return "";
    above = shown;
    return shown;
  });
}
const wholeMs = (n: number): string => (n >= 1 ? `${Math.round(n)}ms` : "");

const label = (n: TraceNode): string => (where(n) ? `${n.fn.name} ${where(n)}` : n.fn.name);
const outcome = (n: TraceNode): string => (n.err !== undefined ? `✗ ${n.err}` : n.ret === undefined || n.ret === "undefined" ? "" : `→ ${n.ret}`);
const timing = (n: TraceNode): string => `+${n.t}ms${n.dur >= 0.05 ? ` ${n.dur}ms` : ""}`;
const notes = (n: TraceNode): string => `${n.late ? "  [after parent returned]" : ""}${n.open ? "  [still running]" : ""}${n.dropped ? "  [did not finish]" : ""}${n.resumed ? (n.waited ? `  [resumed after ${n.waited}ms]` : "  [resumed]") : ""}`;

const hiddenLine = (h: Hidden): string => {
  const sample = (x: { args: string; ret: string }): string => `(${inner(x.args)})${x.ret === "undefined" ? "" : ` → ${x.ret}`}`;
  const shown = h.last ? `first${sample(h.first)} … last${sample(h.last)}` : sample(h.first);
  return `${h.fn.name} ${h.fn.file}:${h.fn.line} ×${h.calls}  ${shown}  ${h.ms}ms in total`;
};

const sameLeaf = (a: TraceNode, b: TraceNode): boolean =>
  a.fn.file === b.fn.file && a.fn.line === b.fn.line && !a.children.length && !b.children.length && !a.hidden && !b.hidden && !a.edges && !b.edges;

/**
 * The functions down a call that only called the next, when nothing else happened in any of them:
 * `customerName › getCustomer`. Siblings with the same chain are one loop doing the same work (a
 * query per row, say) and print as one line. Null for a call that did anything else.
 */
const chainOf = (n: TraceNode): string | null => {
  let key = "";
  for (let c: TraceNode | undefined = n; c; c = c.children[0]) {
    if (c.children.length > 1 || c.hidden || c.edges || c.err !== undefined || c.open || c.late || c.dropped || c.resumed) return null;
    key += `${c.fn.file}:${c.fn.line}\n`;
  }
  return key;
};
const lastOf = (n: TraceNode): TraceNode => {
  while (n.children.length) n = n.children[n.children.length - 1]!;
  return n;
};

interface Printer {
  compact: boolean;
  /** Compact only: the file of the last line that printed a path. The next line in that file prints `:line` alone. */
  file: string;
  out: string[];
  /** Handle of each call: its position when the trace's kept calls are read top to bottom, from 1. */
  handles: Map<TraceNode, number> | undefined;
}

/** `name file:line`, or in compact output `name :line` when the line above was in the same file. */
function place(fn: TraceNode["fn"], p: Printer): string {
  if (!fn.file) return fn.name;
  if (!p.compact) return `${fn.name} ${fn.file}:${fn.line}`;
  const same = fn.file === p.file;
  p.file = fn.file;
  return same ? `${fn.name} :${fn.line}` : `${fn.name} ${fn.file}:${fn.line}`;
}

/** A call that did nothing visible itself: one kept call under it, no I/O, no error. */
const passesThrough = (n: TraceNode): boolean => n.children.length === 1 && !n.edges?.length && n.err === undefined && !n.open && !n.late && !n.dropped && !n.waited;

function compactHidden(h: Hidden, p: Printer): string {
  const sample = (x: { args: string; ret: string }): string => `(${compactArgs(x.args)})${x.ret === "undefined" || OPAQUE.test(x.ret) ? "" : ` → ${x.ret}`}`;
  const shown = h.last ? `first${sample(h.first)} … last${sample(h.last)}` : sample(h.first);
  const total = wholeMs(h.ms);
  return `${place(h.fn, p)} ×${h.calls} ${shown}${total ? `  ${total}` : ""}`;
}

function printCompact(n: TraceNode, indent: number, p: Printer): void {
  const pad = "  ".repeat(indent);
  const handle = (node: TraceNode): string => (p.handles ? `#${p.handles.get(node)}` : "");
  // A chain of two or more pass-through calls shares one line; the call they lead to follows, one level in.
  let last = n;
  let length = 1;
  while (passesThrough(last) && passesThrough(last.children[0]!)) {
    last = last.children[0]!;
    length++;
  }
  if (length > 1 && passesThrough(n)) {
    const chain: TraceNode[] = [];
    let counted = 0;
    for (let c = n; ; c = c.children[0]!) {
      chain.push(c);
      for (const h of c.hidden ?? []) counted += h.calls;
      if (c === last) break;
    }
    const range = p.handles ? `${handle(n)}–${handle(last)} ` : "";
    const took = wholeMs(n.dur);
    // A call that was given something readable carries it, and its own handle to open it by.
    const given = chainArgs(chain);
    const names = chain.map((c, i) => (given[i] ? `${p.handles ? `${handle(c)} ` : ""}${c.fn.name}(${given[i]})` : c.fn.name));
    p.out.push(`${pad}${range}${names.join(" › ")}${took ? `  ${took}` : ""}${counted ? `  (+${counted} counted calls${p.handles ? `; --under ${p.handles.get(n)} --all` : ""})` : ""}`);
    printCompact(last.children[0]!, indent + 1, p);
    return;
  }
  const tag = p.handles ? `${handle(n)} ` : "";
  // An error that came up from a call under this one is printed once, on the call that threw it
  // first; every caller it passed through points straight at that call.
  let thrower = n.err !== undefined && p.handles ? n.children.findLast((c) => c.err === n.err) : undefined;
  for (let deeper = thrower; deeper; deeper = deeper.children.findLast((c) => c.err === n.err)) thrower = deeper;
  const result = thrower ? ` ✗ from ${handle(thrower)}` : n.err !== undefined ? ` ✗ ${n.err}` : n.ret === undefined || n.ret === "undefined" || OPAQUE.test(n.ret) ? "" : ` → ${n.ret}`;
  const took = wholeMs(n.dur);
  p.out.push(`${pad}${tag}${place(n.fn, p)}(${compactArgs(n.args)})${result}${took ? `  ${took}` : ""}${notes(n)}`);
  for (const e of n.edges ?? []) {
    p.out.push(`${pad}  ${edgeLine(e, 0)}`);
    // A failed call's response usually holds the reason, so more of it is printed.
    for (const line of bodyLines(e, e.error !== undefined || (e.status ?? 0) >= 400 ? BODY_FAILED : BODY_PREVIEW)) p.out.push(`${pad}    ${line}`);
  }
  const kids = n.children;
  for (let i = 0; i < kids.length; ) {
    const first = kids[i]!;
    const firstChain = first.children.length ? chainOf(first) : null;
    let j = i + 1;
    while (j < kids.length) {
      const next = kids[j]!;
      if (firstChain !== null ? !next.children.length || chainOf(next) !== firstChain : !sameLeaf(first, next)) break;
      j++;
    }
    if (j - i > 2) {
      const lastKid = kids[j - 1]!;
      const range = p.handles ? `${handle(first)}–${handle(lastOf(lastKid))} ` : "";
      let under = "";
      for (let c = first.children[0]; c; c = c.children[0]) under += ` › ${c.fn.name}`;
      const each = under ? wholeMs(first.dur) : "";
      p.out.push(`${pad}  ${range}${place(first.fn, p)}${under} ×${j - i} first(${compactArgs(first.args)}) … last(${compactArgs(lastKid.args)})${each ? `  ${each} each` : ""}`);
    } else for (let k = i; k < j; k++) printCompact(kids[k]!, indent + 1, p);
    i = j;
  }
  if (n.hidden) {
    let direct = 0;
    for (const h of n.hidden) {
      direct += h.calls;
      p.out.push(`${pad}  ${compactHidden(h, p)}`);
    }
    const inside = (n.hiddenCalls ?? direct) - direct;
    if (inside > 0) p.out.push(`${pad}  (+${inside} inside those${insideNames(n, inside, 3)})`);
  }
}

function print(n: TraceNode, indent: number, p: Printer): void {
  if (p.compact) return printCompact(n, indent, p);
  const pad = "  ".repeat(indent);
  const tag = (node: TraceNode): string => (p.handles ? `#${p.handles.get(node)} ` : "");
  p.out.push(`${pad}${tag(n)}${label(n)}(${inner(n.args)}) ${outcome(n)}  ${timing(n)}${notes(n)}`);
  for (const e of n.edges ?? []) {
    p.out.push(`${pad}  ${edgeLine(e, 2)}`);
    for (const line of bodyLines(e, 2000)) p.out.push(`${pad}    ${line}`);
  }
  const kids = n.children;
  for (let i = 0; i < kids.length; ) {
    const first = kids[i]!;
    let j = i + 1;
    while (j < kids.length && sameLeaf(first, kids[j]!)) j++;
    if (j - i > 2) {
      const last = kids[j - 1]!;
      const range = p.handles ? `#${p.handles.get(first)}–#${p.handles.get(last)} ` : "";
      p.out.push(`${pad}  ${range}${label(first)} ×${j - i}  first(${inner(first.args)}) ${outcome(first)} … last(${inner(last.args)}) ${outcome(last)}  +${first.t}–${last.t}ms`);
    } else for (let k = i; k < j; k++) print(kids[k]!, indent + 1, p);
    i = j;
  }
  if (n.hidden) {
    let direct = 0;
    for (const h of n.hidden) {
      direct += h.calls;
      p.out.push(`${pad}  ${hiddenLine(h)}`);
    }
    const inside = (n.hiddenCalls ?? direct) - direct;
    if (inside > 0) p.out.push(`${pad}  (+${inside} quick calls inside those${insideNames(n, inside)})`);
  }
}

/** The kept calls of a trace in the order `renderTree` numbers them: `calls[n - 1]` is call #n. */
export function numberedCalls(record: TraceRecord): TraceNode[] {
  const calls: TraceNode[] = [];
  (function visit(n: TraceNode): void {
    calls.push(n);
    n.children.forEach(visit);
  })(record.tree);
  return calls;
}

export interface CallOptions {
  /** Print only the arguments, only the result, or only the outgoing calls. */
  only?: "args" | "result" | "io";
  /** Characters printed per value before it is cut (default 4000). */
  max?: number;
}

/**
 * Everything recorded for one call: its arguments and its returned or thrown value in full, and
 * the request and response body of each outgoing call it made. Long values are cut at
 * `max` characters and say how much was left out.
 */
export function renderCall(record: TraceRecord, handle: number, options: CallOptions = {}): string {
  const calls = numberedCalls(record);
  const n = calls[handle - 1];
  if (!n) return `no call #${handle} in this trace (handles run from #1 to #${calls.length})`;
  const max = options.max ?? 4000;
  const capped = (value: string): string => (value.length > max ? `${value.slice(0, max)}… (cut at ${max} of ${value.length} characters; --max ${value.length} prints all)` : value);
  const want = (part: NonNullable<CallOptions["only"]>): boolean => options.only === undefined || options.only === part;
  const out = [`#${handle} ${label(n)}  ${n.dur}ms${notes(n)}`];
  if (want("args")) out.push(`args: ${capped(n.full?.args ?? n.args)}`);
  const result = n.full?.out ?? n.err ?? n.ret;
  // A call that did not finish, or had not yet, has no result to print.
  const unfinished = n.err === undefined && (n.dropped || n.open);
  if (want("result") && result !== undefined && !unfinished) out.push(`${n.err !== undefined ? "threw" : "returned"}: ${capped(result)}`);
  if (want("io")) {
    for (const e of n.edges ?? []) {
      out.push(edgeLine(e, 2));
      if (e.reqBody !== undefined) out.push(`  req: ${capped(e.reqBody)}`);
      if (e.resBody !== undefined) out.push(`  res: ${capped(e.resBody)}`);
    }
    if (options.only === "io" && !n.edges?.length) out.push("this call made no outgoing requests itself");
  }
  return out.join("\n");
}

/** Below this many written calls the tree is its own summary. */
const SUMMARY_FROM = 12;
const SUMMARY_SLOWEST = 3;
const SUMMARY_ERROR = 120;

/**
 * A few lines to read before the tree: the calls an error started in, the slowest calls that
 * called nothing else written (their time is their own), and the outgoing requests. Each names
 * a handle to open. Empty for a small trace or one with none of these.
 */
function summary(numbered: Map<TraceNode, number>): string[] {
  if (numbered.size < SUMMARY_FROM) return [];
  const threw: string[] = [];
  const leaves: [TraceNode, number][] = [];
  let requests = 0;
  const failed: string[] = [];
  let running = 0;
  for (const [n, handle] of numbered) {
    // Where an error began: a call that threw though nothing written under it did.
    if (n.err !== undefined && !n.children.some((c) => c.err !== undefined)) threw.push(`#${handle} ${n.fn.name} ${clipTo(n.err, SUMMARY_ERROR)}`);
    if (!n.children.length && n.dur >= 1) leaves.push([n, handle]);
    if (n.open) running++;
    for (const e of n.edges ?? []) {
      requests++;
      if (e.error !== undefined || (e.status ?? 0) >= 400) failed.push(`#${handle} → ${e.error ?? e.status}`);
    }
  }
  const out: string[] = [];
  if (threw.length) out.push(`  threw: ${threw.slice(0, 3).join("; ")}${threw.length > 3 ? `; +${threw.length - 3} more` : ""}`);
  leaves.sort((a, b) => b[0].dur - a[0].dur);
  if (leaves.length) out.push(`  slowest: ${leaves.slice(0, SUMMARY_SLOWEST).map(([n, handle]) => `#${handle} ${n.fn.name} ${Math.round(n.dur)}ms`).join(", ")}`);
  if (requests) out.push(`  outgoing: ${requests} request${requests === 1 ? "" : "s"}${failed.length ? `, ${failed.length} failed (${failed.slice(0, 3).join(", ")})` : ""}; --io lists them`);
  if (running) out.push(`  still running when written: ${running} call${running === 1 ? "" : "s"}`);
  return out;
}
const clipTo = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);

/**
 * The kept calls of one trace, indented by depth, with the calls that were not kept as `×N` lines.
 * Runs of 3+ identical kept leaf calls also fold into one `×N` line.
 */
export function renderTree(record: TraceRecord, options: TreeOptions = {}): string {
  const numbered = new Map<TraceNode, number>();
  const parents = new Map<TraceNode, TraceNode>();
  numberedCalls(record).forEach((n, i) => {
    numbered.set(n, i + 1);
    for (const c of n.children) parents.set(c, n);
  });
  const p: Printer = { compact: options.compact ?? false, file: "", out: [], handles: options.handles ? numbered : undefined };
  const path = (n: TraceNode): string => {
    const names: string[] = [];
    for (let a = parents.get(n); a; a = parents.get(a)) names.unshift(a.fn.name);
    return names.length ? `  under ${names.join(" › ")}` : "";
  };

  p.out.push(`${headline(record)}  ${record.kept ?? record.calls}/${record.calls} calls${options.handles ? "" : `  ${record.wall}`}${record.detail ? `  ${record.detail}` : ""}`);

  if (options.summary && options.under === undefined && options.fn === undefined && !options.io) p.out.push(...summary(numbered));

  if (options.io) {
    let found = 0;
    for (const [n, handle] of numbered) {
      if (!n.edges?.length) continue;
      found += n.edges.length;
      const took = wholeMs(n.dur);
      p.out.push(`  #${handle} ${place(n.fn, p)}${took ? `  ${took}` : ""}`);
      for (const e of n.edges) {
        p.out.push(`    ${edgeLine(e, 0)}`);
        for (const line of bodyLines(e, e.error !== undefined || (e.status ?? 0) >= 400 ? BODY_FAILED : BODY_PREVIEW)) p.out.push(`      ${line}`);
      }
    }
    if (!found) p.out.push("  this trace made no outgoing HTTP requests");
  } else if (options.fn !== undefined) {
    const wanted = options.fn;
    const matches = (fn: TraceNode["fn"]): boolean => wanted.some((name) => siteMatches(fn, name));
    let found = 0;
    for (const n of numbered.keys()) {
      if (matches(n.fn)) {
        found++;
        if (path(n)) p.out.push(path(n));
        print(n, 1, p);
      }
      for (const h of n.hidden ?? []) {
        if (!matches(h.fn)) continue;
        found++;
        p.out.push(`  under ${[path(n).replace("  under ", ""), n.fn.name].filter(Boolean).join(" › ")}`, `  ${hiddenLine(h)}`);
      }
    }
    if (!found) p.out.push(`  no call to ${wanted.join(" or ")} is written in this trace (it may be inside a ×N group)`);
  } else if (options.under !== undefined) {
    const node = [...numbered].find(([, handle]) => handle === options.under)?.[0];
    if (!node) p.out.push(`  no call #${options.under} in this trace (handles run from #1 to #${numbered.size})`);
    else {
      if (path(node)) p.out.push(path(node));
      print(node, 1, p);
    }
  } else print(record.tree, 1, p);
  return p.out.join("\n");
}
