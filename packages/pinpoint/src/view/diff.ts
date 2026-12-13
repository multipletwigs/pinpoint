import type { Edge, TraceNode, TraceRecord } from "../types.ts";
import { headline, inner } from "./shared.ts";
import { numberedCalls } from "./tree.ts";

export interface DiffOptions {
  /** Also report calls whose arguments or returned value differ. Off by default: ids and times differ in every run. */
  values?: boolean;
  /** Differences to print (default 40). */
  limit?: number;
}

/** A call is slower when it took at least this many times as long, and at least SLOWER_MS longer. */
const SLOWER_RATIO = 2;
const SLOWER_MS = 5;
const VALUE_CHARS = 160;

const key = (fn: TraceNode["fn"]): string => `${fn.file}:${fn.line}:${fn.name}`;
const place = (fn: TraceNode["fn"]): string => (fn.file ? `${fn.name} ${fn.file}:${fn.line}` : fn.name);
const clip = (s: string): string => (s.length > VALUE_CHARS ? `${s.slice(0, VALUE_CHARS)}…` : s);
const under = (n: TraceNode): number => (n.hiddenCalls ?? 0) + n.children.reduce((sum, c) => sum + 1 + under(c), 0);
const request = (e: Edge): string => `${e.rpc ? `${e.rpc} ` : ""}${e.method} ${e.url.split("?")[0]} → ${e.error ? `✗ ${e.error}` : (e.status ?? "?")}`;

/** The last few names of a call path; the start of a long one is the same wrappers every time. */
const shorten = (path: string): string => {
  const names = path.split(" › ");
  return names.length > 4 ? `… ${names.length - 3} calls › ${names.slice(-3).join(" › ")}` : path;
};

/** For each child of `a`, the child of `b` it lines up with: the longest run of the same functions in the same order. */
function align(a: TraceNode[], b: TraceNode[]): Map<TraceNode, TraceNode> {
  const ka = a.map((n) => key(n.fn));
  const kb = b.map((n) => key(n.fn));
  const width = b.length + 1;
  const longest = new Uint32Array((a.length + 1) * width);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      longest[i * width + j] = ka[i] === kb[j] ? longest[(i + 1) * width + j + 1]! + 1 : Math.max(longest[(i + 1) * width + j]!, longest[i * width + j + 1]!);
    }
  }
  const pairs = new Map<TraceNode, TraceNode>();
  for (let i = 0, j = 0; i < a.length && j < b.length; ) {
    if (ka[i] === kb[j]) pairs.set(a[i++]!, b[j++]!);
    else if (longest[(i + 1) * width + j]! >= longest[i * width + j + 1]!) i++;
    else j++;
  }
  return pairs;
}

/**
 * What differs between two traces of the same kind of work: calls made in only one of them, calls
 * made a different number of times, calls that returned in one and threw in the other, outgoing
 * requests that differ, and calls that got much slower. The first trace is A, the second B; each
 * line names the call by its handle in the trace it is in, ready for `pinpoint call`.
 */
export function renderDiff(a: TraceRecord, b: TraceRecord, names: { a: string; b: string }, options: DiffOptions = {}): string {
  const handleA = new Map(numberedCalls(a).map((n, i) => [n, i + 1]));
  const handleB = new Map(numberedCalls(b).map((n, i) => [n, i + 1]));
  const tagA = (n: TraceNode): string => `A#${handleA.get(n)}`;
  const tagB = (n: TraceNode): string => `B#${handleB.get(n)}`;
  const found: { path: string; line: string }[] = [];
  let same = 0;
  /** Calls written in one trace and only counted in the other: present in both, but not comparable below that point. */
  let uneven = 0;

  (function compare(x: TraceNode, y: TraceNode, path: string[]): void {
    same++;
    const here = [...path, x.fn.name].join(" › ");
    const add = (line: string): void => void found.push({ path: path.join(" › "), line });
    const inside = (line: string): void => void found.push({ path: here, line });

    const threwX = x.err !== undefined;
    const threwY = y.err !== undefined;
    if (threwX !== threwY) add(`! ${tagA(x)} ${place(x.fn)}  A ${threwX ? `threw ${clip(x.err!)}` : `returned ${clip(x.ret ?? "undefined")}`}  |  B ${tagB(y)} ${threwY ? `threw ${clip(y.err!)}` : `returned ${clip(y.ret ?? "undefined")}`}`);
    else if (threwX && x.err !== y.err) add(`! ${tagA(x)} ${place(x.fn)}  A threw ${clip(x.err!)}  |  B ${tagB(y)} threw ${clip(y.err!)}`);
    else if (options.values) {
      if (x.args !== y.args) add(`~ ${tagA(x)} ${place(x.fn)} args  A (${clip(inner(x.args))})  |  B ${tagB(y)} (${clip(inner(y.args))})`);
      if (!threwX && x.ret !== y.ret) add(`~ ${tagA(x)} ${place(x.fn)} returned  A ${clip(x.ret ?? "undefined")}  |  B ${tagB(y)} ${clip(y.ret ?? "undefined")}`);
    }
    const [fast, slow] = x.dur <= y.dur ? [x.dur, y.dur] : [y.dur, x.dur];
    if (slow - fast >= SLOWER_MS && slow >= fast * SLOWER_RATIO) add(`⏱ ${tagA(x)} ${place(x.fn)}  A ${Math.round(x.dur)}ms  |  B ${tagB(y)} ${Math.round(y.dur)}ms`);

    const reqX = (x.edges ?? []).map(request);
    const reqY = (y.edges ?? []).map(request);
    if (reqX.join("\n") !== reqY.join("\n")) {
      const onlyX = reqX.filter((r) => !reqY.includes(r));
      const onlyY = reqY.filter((r) => !reqX.includes(r));
      for (const r of onlyX) inside(`- ⇢ ${r}  (A only, from ${tagA(x)})`);
      for (const r of onlyY) inside(`+ ⇢ ${r}  (B only, from ${tagB(y)})`);
    }

    // How often each function was called directly from here, written or counted.
    const tally = (n: TraceNode): Map<string, { calls: number; fn: TraceNode["fn"] }> => {
      const counts = new Map<string, { calls: number; fn: TraceNode["fn"] }>();
      const bump = (fn: TraceNode["fn"], calls: number): void => {
        const entry = counts.get(key(fn)) ?? { calls: 0, fn };
        entry.calls += calls;
        counts.set(key(fn), entry);
      };
      for (const c of n.children) bump(c.fn, 1);
      for (const h of n.hidden ?? []) bump(h.fn, h.calls);
      return counts;
    };
    const countX = tally(x);
    const countY = tally(y);
    const pairs = align(x.children, y.children);
    const paired = new Set(pairs.values());
    const reported = new Set<string>();
    const lone = (n: TraceNode, side: "A" | "B"): void => {
      const k = key(n.fn);
      const mine = (side === "A" ? countX : countY).get(k)!.calls;
      const theirs = (side === "A" ? countY : countX).get(k)?.calls ?? 0;
      if (theirs === 0) {
        const below = under(n);
        inside(`${side === "A" ? "-" : "+"} ${side === "A" ? tagA(n) : tagB(n)} ${place(n.fn)}(${clip(inner(n.args))})${n.err !== undefined ? ` ✗ ${clip(n.err)}` : ""}  (${side} only${below ? `, ${below} ${below === 1 ? "call" : "calls"} under it` : ""})`);
      } else if (mine === theirs) uneven++;
      // A different count is reported once per function, below.
    };
    for (const c of x.children) if (!pairs.has(c)) lone(c, "A");
    for (const c of y.children) if (!paired.has(c)) lone(c, "B");
    for (const [k, { calls, fn }] of countX) {
      const other = countY.get(k)?.calls ?? 0;
      if (other !== calls && other !== 0 && !reported.has(k)) inside(`× ${place(fn)}  A ×${calls}  |  B ×${other}`);
      reported.add(k);
    }
    // Functions only counted (never written) on one side and absent on the other.
    for (const h of x.hidden ?? []) if (!countY.has(key(h.fn)) && !x.children.some((c) => key(c.fn) === key(h.fn))) inside(`- ${place(h.fn)} ×${h.calls}  (A only, counted)`);
    for (const h of y.hidden ?? []) if (!countX.has(key(h.fn)) && !y.children.some((c) => key(c.fn) === key(h.fn))) inside(`+ ${place(h.fn)} ×${h.calls}  (B only, counted)`);

    for (const [cx, cy] of pairs) compare(cx, cy, [...path, x.fn.name]);
  })(a.tree, b.tree, []);

  const out = [`A ${names.a}  ${headline(a)}  ${a.calls} calls  ${a.ms ?? "?"}ms`, `B ${names.b}  ${headline(b)}  ${b.calls} calls  ${b.ms ?? "?"}ms`];
  if (key(a.tree.fn) !== key(b.tree.fn)) out.push(`These start in different functions (${place(a.tree.fn)} and ${place(b.tree.fn)}), so little will line up.`);
  const whatA = a.inbound ? `${a.inbound.method} ${a.inbound.url.split("?")[0]} → ${a.status ?? "?"}` : a.name;
  const whatB = b.inbound ? `${b.inbound.method} ${b.inbound.url.split("?")[0]} → ${b.status ?? "?"}` : b.name;
  if (whatA !== whatB) out.push(`! A is ${whatA}  |  B is ${whatB}`);
  if (!found.length) {
    out.push(
      uneven
        ? `No difference found in the ${same} written calls that line up, but that is not the whole of either trace (see below).`
        : `No difference in what was called${options.values ? " or in the values" : ""}: ${same} written calls line up.`,
    );
  } else {
    const limit = options.limit ?? 40;
    out.push(`${found.length} differences; ${same} written calls line up.`);
    let path: string | undefined;
    for (const d of found.slice(0, limit)) {
      if (d.path !== path) out.push(d.path ? `under ${shorten(d.path)}` : "at the top");
      path = d.path;
      out.push(`  ${d.line}`);
    }
    if (found.length > limit) out.push(`(${limit} of ${found.length} shown; --limit ${found.length} for all)`);
  }
  if (uneven) out.push(`${uneven} ${uneven === 1 ? "call is" : "calls are"} written in one trace and only counted in the other, so what is under ${uneven === 1 ? "it" : "them"} was not compared. "pinpoint detail full" on both runs compares everything.`);
  if (!options.values) out.push("Arguments and returned values are not compared; --values adds them.");
  return out.join("\n");
}
