import type { Edge, TraceNode, TraceRecord } from "../types.ts";
import { matchSites } from "./moved.ts";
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
/** Moved functions named in the note about them; the rest are counted. */
const MOVED_SHOWN = 3;

type Key = (fn: TraceNode["fn"]) => string;
const place = (fn: TraceNode["fn"]): string => (fn.file ? `${fn.name} ${fn.file}:${fn.line}` : fn.name);
const clip = (s: string): string => (s.length > VALUE_CHARS ? `${s.slice(0, VALUE_CHARS)}…` : s);
const under = (n: TraceNode): number => (n.hiddenCalls ?? 0) + n.children.reduce((sum, c) => sum + 1 + under(c), 0);
const request = (e: Edge): string => `${e.rpc ? `${e.rpc} ` : ""}${e.method} ${e.url.split("?")[0]} → ${e.error ? `✗ ${e.error}` : (e.status ?? "?")}`;

/** Calls counted by function. */
type Counts = Map<string, { calls: number; fn: TraceNode["fn"] }>;

const bump = (counts: Counts, key: string, fn: TraceNode["fn"], calls: number): void => {
  const entry = counts.get(key) ?? { calls: 0, fn };
  entry.calls += calls;
  counts.set(key, entry);
};

/** The calls below some point that cannot be lined up one by one, because a trace only counts them. */
interface Below {
  counts: Counts;
  total: number;
  /** How many of `total` the trace has no function for: it names the five called most. */
  nameless: number;
}

/** Adds the calls made inside the calls that `n` only counts. */
function addInside(below: Below, n: TraceNode, key: Key): void {
  const inside = (n.hiddenCalls ?? 0) - (n.hidden ?? []).reduce((sum, h) => sum + h.calls, 0);
  if (inside <= 0) return;
  below.total += inside;
  below.nameless += inside;
  for (const h of n.hiddenInside ?? []) {
    bump(below.counts, key(h.fn), h.fn, h.calls);
    below.nameless -= h.calls;
  }
}

/** Adds every call under `n`, written or counted. */
function addUnder(below: Below, n: TraceNode, key: Key): void {
  for (const c of n.children) {
    bump(below.counts, key(c.fn), c.fn, 1);
    below.total++;
    addUnder(below, c, key);
  }
  for (const h of n.hidden ?? []) {
    bump(below.counts, key(h.fn), h.fn, h.calls);
    below.total += h.calls;
  }
  addInside(below, n, key);
}

/** For each child of `a`, the child of `b` it lines up with: the longest run of the same functions in the same order. */
function align(a: TraceNode[], b: TraceNode[], keyA: Key, keyB: Key): Map<TraceNode, TraceNode> {
  const pairs = new Map<TraceNode, TraceNode>();
  if (!a.length || !b.length) return pairs;
  const ka = a.map((n) => keyA(n.fn));
  const kb = b.map((n) => keyB(n.fn));
  // Trim identical leading and trailing calls so matching or near-matching lists skip the O(N*M) DP table.
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && ka[prefix] === kb[prefix]) {
    pairs.set(a[prefix]!, b[prefix]!);
    prefix++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > prefix && endB > prefix && ka[endA - 1] === kb[endB - 1]) {
    endA--;
    endB--;
  }
  const lenA = endA - prefix;
  const lenB = endB - prefix;
  if (lenA > 0 && lenB > 0) {
    const width = lenB + 1;
    const longest = new Uint32Array((lenA + 1) * width);
    for (let i = lenA - 1; i >= 0; i--) {
      for (let j = lenB - 1; j >= 0; j--) {
        longest[i * width + j] =
          ka[prefix + i] === kb[prefix + j]
            ? longest[(i + 1) * width + j + 1]! + 1
            : Math.max(longest[(i + 1) * width + j]!, longest[i * width + j + 1]!);
      }
    }
    for (let i = 0, j = 0; i < lenA && j < lenB; ) {
      if (ka[prefix + i] === kb[prefix + j]) pairs.set(a[prefix + i++]!, b[prefix + j++]!);
      else if (longest[(i + 1) * width + j]! >= longest[i * width + j + 1]!) i++;
      else j++;
    }
  }
  for (let i = endA, j = endB; i < a.length; i++, j++) pairs.set(a[i]!, b[j]!);
  return pairs;
}

/**
 * What differs between two traces of the same kind of work: calls made in only one of them, calls
 * made a different number of times, calls that returned in one and threw in the other, outgoing
 * requests that differ, and calls that got much slower. The first trace is A, the second B; each
 * line names the call by its handle in the trace it is in, ready for `pinpoint call`.
 */
export function renderDiff(a: TraceRecord, b: TraceRecord, names: { a: string; b: string }, options: DiffOptions = {}): string {
  const { keyA, keyB, moved } = matchSites(a.tree, b.tree);
  const handleA = new Map(numberedCalls(a).map((n, i) => [n, i + 1]));
  const handleB = new Map(numberedCalls(b).map((n, i) => [n, i + 1]));
  const tagA = (n: TraceNode): string => `A#${handleA.get(n)}`;
  const tagB = (n: TraceNode): string => `B#${handleB.get(n)}`;
  /** Each difference with when it happened in B (or in A, for what only A did), so the list reads in the order things went differently. */
  const found: { at: number; rank: number; line: string }[] = [];
  let same = 0;
  /** Calls written in one trace and only counted in the other: present in both, but not comparable below that point. */
  let uneven = 0;
  /** Calls inside counted ones that are as many in both traces, without the names of all of them. */
  let byNumber = 0;
  /** Whether a difference was found inside counted calls, where the trace does not say which call made it. */
  let insideDiffers = false;
  /** The call under `n` that first threw what `n` threw, when it came up from below. */
  const origin = (n: TraceNode): TraceNode | undefined => {
    let from = n.children.findLast((c) => c.err === n.err);
    for (let deeper = from; deeper; deeper = deeper.children.findLast((c) => c.err === n.err)) from = deeper;
    return from;
  };
  /** Go calls that return nothing have no `ret`, or "undefined" when only counted by pinpoint-go 2.2 and older. */
  const value = (ret: string | undefined): string | undefined => (ret === "undefined" ? undefined : ret);
  const returned = (ret: string | undefined): string => (value(ret) === undefined ? "returned" : `returned ${clip(ret!)}`);
  const outcome = (n: TraceNode, tag: (n: TraceNode) => string): string => {
    if (n.err === undefined) return returned(n.ret);
    const from = origin(n);
    return from ? `threw from ${tag(from)}` : `threw ${clip(n.err)}`;
  };

  // Times are rounded when written, so a call that starts or ends a moment outside its caller's
  // span is held inside it, and calls that start or end together are ordered by depth: a caller
  // starts first and ends last. A call that really outlives its caller (work that was not
  // awaited) keeps its own times.
  const ENDS = 1e6;
  const ROUNDING_MS = 1;
  (function compare(x: TraceNode, y: TraceNode, depth: number, from: number, until: number): void {
    same++;
    const start = y.t < from && from - y.t < ROUNDING_MS ? from : y.t;
    const stop = y.t + y.dur;
    const end = stop > until && stop - until < ROUNDING_MS ? until : stop;
    const add = (line: string, at = end, rank = ENDS - depth): void => void found.push({ at, rank, line });
    const inside = (line: string, at = start): void => void found.push({ at, rank: depth + 1, line: `${line}  in ${x.fn.name}` });

    const threwX = x.err !== undefined;
    const threwY = y.err !== undefined;
    if (options.values && x.args !== y.args) add(`~ ${place(x.fn)} args  ${tagA(x)} (${clip(inner(x.args))})  |  ${tagB(y)} (${clip(inner(y.args))})`, start, depth);
    if (threwX !== threwY || (threwX && x.err !== y.err)) {
      // An error passed up is listed just after the call that threw it, innermost caller first.
      const thrower = threwY ? origin(y) : undefined;
      add(`! ${place(x.fn)}  ${tagA(x)} ${outcome(x, tagA)}  |  ${tagB(y)} ${outcome(y, tagB)}`, thrower ? Math.min(thrower.t + thrower.dur, end) : end);
    }
    else if (options.values && !threwX && x.ret !== y.ret) add(`~ ${place(x.fn)} returned  ${tagA(x)} ${clip(x.ret ?? "undefined")}  |  ${tagB(y)} ${clip(y.ret ?? "undefined")}`);
    const [fast, slow] = x.dur <= y.dur ? [x.dur, y.dur] : [y.dur, x.dur];
    if (slow - fast >= SLOWER_MS && slow >= fast * SLOWER_RATIO) add(`⏱ ${place(x.fn)}  ${tagA(x)} ${Math.round(x.dur)}ms  |  ${tagB(y)} ${Math.round(y.dur)}ms`);

    const reqX = (x.edges ?? []).map(request);
    const reqY = (y.edges ?? []).map(request);
    if (reqX.join("\n") !== reqY.join("\n")) {
      const onlyX = reqX.filter((r) => !reqY.includes(r));
      const onlyY = reqY.filter((r) => !reqX.includes(r));
      for (const r of onlyX) inside(`- ⇢ ${r}  (A only, from ${tagA(x)})`);
      for (const r of onlyY) inside(`+ ⇢ ${r}  (B only, from ${tagB(y)})`);
    }

    // How often each function was called directly from here, written or counted.
    const tally = (n: TraceNode, key: Key): Counts => {
      const counts: Counts = new Map();
      for (const c of n.children) bump(counts, key(c.fn), c.fn, 1);
      for (const h of n.hidden ?? []) bump(counts, key(h.fn), h.fn, h.calls);
      return counts;
    };
    const countX = tally(x, keyA);
    const countY = tally(y, keyB);
    const pairs = align(x.children, y.children, keyA, keyB);
    const paired = new Set(pairs.values());
    const reported = new Set<string>();
    const belowX: Below = { counts: new Map(), total: 0, nameless: 0 };
    const belowY: Below = { counts: new Map(), total: 0, nameless: 0 };
    addInside(belowX, x, keyA);
    addInside(belowY, y, keyB);
    const lone = (n: TraceNode, side: "A" | "B"): void => {
      const k = (side === "A" ? keyA : keyB)(n.fn);
      const mine = (side === "A" ? countX : countY).get(k)!.calls;
      const theirs = (side === "A" ? countY : countX).get(k)?.calls ?? 0;
      const counted = (side === "A" ? y : x).hidden?.find((h) => (side === "A" ? keyB : keyA)(h.fn) === k);
      if (counted || mine === theirs) addUnder(side === "A" ? belowX : belowY, n, side === "A" ? keyA : keyB);
      if (theirs === 0) {
        const below = under(n);
        inside(`${side === "A" ? "-" : "+"} ${side === "A" ? tagA(n) : tagB(n)} ${place(n.fn)}(${clip(inner(n.args))})${n.err !== undefined ? ` ✗ ${clip(n.err)}` : ""}  (${side} only${below ? `, ${below} ${below === 1 ? "call" : "calls"} under it` : ""})`, n.t);
      } else if (mine === theirs) {
        // The same call is only counted on the other side. A single one still has its arguments and result there.
        if (mine !== 1 || !counted) uneven++;
        else {
          // What it called is compared below, but only by how often.
          if (under(n)) uneven++;
          const tag = side === "A" ? tagA(n) : tagB(n);
          const written = `${tag} (${clip(inner(n.args))}) ${outcome(n, side === "A" ? tagA : tagB)}`;
          const other = `${side === "A" ? "B" : "A"} (${clip(inner(counted.first.args))}) ${returned(counted.first.ret)}`;
          const differs = n.err !== undefined || (options.values && (n.args !== counted.first.args || value(n.ret) !== value(counted.first.ret)));
          if (differs) found.push({ at: Math.min(n.t + n.dur, end), rank: ENDS - depth - 1, line: `${n.err !== undefined ? "!" : "~"} ${place(n.fn)}  ${side === "A" ? `${written}  |  ${other}` : `${other}  |  ${written}`}` });
        }
      }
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
    if (x.hidden?.length) {
      const childKeysX = new Set(x.children.map((c) => keyA(c.fn)));
      for (const h of x.hidden) {
        const k = keyA(h.fn);
        if (!countY.has(k) && !childKeysX.has(k)) inside(`- ${place(h.fn)} ×${h.calls}  (A only, counted)`);
      }
    }
    if (y.hidden?.length) {
      const childKeysY = new Set(y.children.map((c) => keyB(c.fn)));
      for (const h of y.hidden) {
        const k = keyB(h.fn);
        if (!countX.has(k) && !childKeysY.has(k)) inside(`+ ${place(h.fn)} ×${h.calls}  (B only, counted)`);
      }
    }

    // What was called inside the calls that could not be lined up. When the calls themselves already
    // differ in number, so does what they did, and one line says it.
    const sameCalls = countX.size === countY.size && [...countX].every(([k, { calls }]) => countY.get(k)?.calls === calls);
    const before = found.length;
    if (sameCalls && !belowX.nameless && !belowY.nameless) {
      for (const [k, { calls, fn }] of belowX.counts) {
        const other = belowY.counts.get(k)?.calls ?? 0;
        if (other === 0) inside(`- ${place(fn)} ×${calls}  (A only, inside counted calls)`);
        else if (other !== calls) inside(`× ${place(fn)}  A ×${calls}  |  B ×${other}  (inside counted calls)`);
      }
      for (const [k, { calls, fn }] of belowY.counts) if (!belowX.counts.has(k)) inside(`+ ${place(fn)} ×${calls}  (B only, inside counted calls)`);
    } else if (belowX.total !== belowY.total) inside(`× calls inside counted calls  A ×${belowX.total}  |  B ×${belowY.total}`);
    else if (sameCalls) byNumber += belowX.total;
    if (found.length > before) insideDiffers = true;

    for (const [cx, cy] of pairs) compare(cx, cy, depth + 1, start, end);
  })(a.tree, b.tree, 0, 0, Infinity);

  const out = [`A ${names.a}  ${headline(a)}  ${a.calls} calls  ${a.ms ?? "?"}ms`, `B ${names.b}  ${headline(b)}  ${b.calls} calls  ${b.ms ?? "?"}ms`];
  if (keyA(a.tree.fn) !== keyB(b.tree.fn)) out.push(`These start in different functions (${place(a.tree.fn)} and ${place(b.tree.fn)}), so few calls will match.`);
  const whatA = a.inbound ? `${a.inbound.method} ${a.inbound.url.split("?")[0]} → ${a.status ?? "?"}` : a.name;
  const whatB = b.inbound ? `${b.inbound.method} ${b.inbound.url.split("?")[0]} → ${b.status ?? "?"}` : b.name;
  if (whatA !== whatB) out.push(`! A is ${whatA}  |  B is ${whatB}`);
  const matched = `${same} ${same === 1 ? "call" : "calls"} compared`;
  if (!found.length) {
    out.push(
      uneven || byNumber
        ? `No differences in the ${matched}, but that is not the whole of either trace (see below).`
        : `No differences${options.values ? "" : " in what was called"}, ${matched}.`,
    );
  } else {
    const limit = options.limit ?? 40;
    // Earliest first: what comes later is usually a consequence.
    found.sort((p, q) => p.at - q.at || p.rank - q.rank);
    out.push(`${found.length} ${found.length === 1 ? "difference" : "differences"}, ${matched}:`);
    for (const d of found.slice(0, limit)) out.push(`  ${d.line}`);
    if (found.length > limit) out.push(`(${limit} of ${found.length} shown; --limit ${found.length} for all)`);
  }
  if (uneven) out.push(`${uneven} ${uneven === 1 ? "call is" : "calls are"} written in one trace and only counted in the other, so what is under ${uneven === 1 ? "it" : "them"} was compared only by count.`);
  if (byNumber) out.push(`${byNumber} ${byNumber === 1 ? "call" : "calls"} inside counted calls: as many in both, but the traces do not name every function, so different ones may have been called.`);
  if (uneven || byNumber || insideDiffers) out.push('"pinpoint detail full" before each run writes every call, and diff then compares them all.');
  if (moved.length) {
    const shown = moved.slice(0, MOVED_SHOWN).map((m) => `${place(m.a)} → :${m.b.line}`).join(", ");
    out.push(`${moved.length} ${moved.length === 1 ? "function is" : "functions are"} on another line in B and compared as the same: ${shown}${moved.length > MOVED_SHOWN ? `, and ${moved.length - MOVED_SHOWN} more` : ""}.`);
  }
  if (!options.values) out.push("Arguments and returned values are not compared; --values adds them.");
  return out.join("\n");
}
