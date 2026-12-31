import type { Site, TraceNode } from "../types.ts";

/** A function matched between two traces although it is on another line in each. */
export interface Moved {
  a: Site;
  b: Site;
}

export interface Matching {
  /** The same text for a function of A and the function of B it is matched with. */
  keyA(fn: Site): string;
  keyB(fn: Site): string;
  moved: Moved[];
}

const siteKey = (fn: Site): string => `${fn.file}:${fn.line}:${fn.name}`;
/** A callback's name says where it was passed, not which function it is, so a file can hold many. */
const unnamed = (name: string): boolean => name === "<anon>" || name.includes("→");

interface Sites {
  /** The functions called in a trace: by file, then name, then line. */
  files: Map<string, Map<string, Map<number, Site>>>;
  /** What each function called directly, by file and name: lines move. Only for functions written at least once: a counted call does not say what it called. */
  callees: Map<string, Set<string>>;
}

function sitesOf(root: TraceNode): Sites {
  const files: Sites["files"] = new Map();
  const callees: Sites["callees"] = new Map();
  const add = (fn: Site): void => {
    let names = files.get(fn.file);
    if (!names) files.set(fn.file, (names = new Map()));
    let lines = names.get(fn.name);
    if (!lines) names.set(fn.name, (lines = new Map()));
    lines.set(fn.line, fn);
  };
  const waiting = [root];
  for (let n = waiting.pop(); n; n = waiting.pop()) {
    add(n.fn);
    for (const h of n.hidden ?? []) add(h.fn);
    for (const h of n.hiddenInside ?? []) add(h.fn);
    const key = siteKey(n.fn);
    let called = callees.get(key);
    if (!called) callees.set(key, (called = new Set()));
    for (const h of n.hidden ?? []) called.add(`${h.fn.file}:${h.fn.name}`);
    for (const c of n.children) {
      called.add(`${c.fn.file}:${c.fn.name}`);
      waiting.push(c);
    }
  }
  return { files, callees };
}

/** The functions that call exactly the same functions, together. Leaves out those whose calls the trace does not say. */
function byCalls(fns: Site[], callees: Sites["callees"]): Map<string, Site[]> {
  const groups = new Map<string, Site[]>();
  for (const fn of fns) {
    const called = callees.get(siteKey(fn));
    if (!called) continue;
    const key = [...called].sort().join("\n");
    const group = groups.get(key);
    if (group) group.push(fn);
    else groups.set(key, [fn]);
  }
  return groups;
}

/** For each of `from`, the one of `to` that shares the largest part of what the two call, unless several share as much. */
function closest(from: Site[], to: Site[], calledFrom: Sites["callees"], calledTo: Sites["callees"]): Map<Site, Site> {
  const found = new Map<Site, Site>();
  for (const x of from) {
    const mine = calledFrom.get(siteKey(x));
    if (!mine?.size) continue;
    let best = 0;
    for (const y of to) {
      const theirs = calledTo.get(siteKey(y));
      if (!theirs?.size) continue;
      let both = 0;
      for (const c of mine) if (theirs.has(c)) both++;
      const share = both / (mine.size + theirs.size - both);
      if (share > best) found.set(x, y);
      else if (share === best) found.delete(x);
      best = Math.max(best, share);
    }
  }
  return found;
}

/**
 * Which functions of A and B are the same one, when the code may have been edited in between.
 * A name used once in a file is the same function on any line. Functions that share a name are
 * told apart by line, allowing for how far the named functions above them moved. When one was
 * added or deleted, another can be where it was, so what they call is compared before the line.
 * When the named functions of a file have not moved, the file is taken as unedited there, and only
 * the same line matches: two runs of the same code that call different callbacks do differ.
 */
export function matchSites(a: TraceNode, b: TraceNode): Matching {
  const { files: inA, callees: calledA } = sitesOf(a);
  const { files: inB, callees: calledB } = sitesOf(b);
  /** For a function of B, the function of A it is matched with. */
  const match = new Map<string, Site>();
  const paired = new Set<Site>();
  const moved: Moved[] = [];
  const pair = (x: Site, y: Site): void => {
    match.set(siteKey(y), x);
    paired.add(x).add(y);
    if (x.line !== y.line) moved.push({ a: x, b: y });
  };

  for (const [file, namesA] of inA) {
    const namesB = inB.get(file);
    if (!namesB) continue;
    const anchors: { line: number; shift: number }[] = [];
    const shared: [Site[], Site[]][] = [];
    for (const [name, linesA] of namesA) {
      const linesB = namesB.get(name);
      if (!linesB) continue;
      const xs = [...linesA.values()].sort((p, q) => p.line - q.line);
      const ys = [...linesB.values()].sort((p, q) => p.line - q.line);
      if (xs.length === 1 && ys.length === 1 && !unnamed(name)) {
        pair(xs[0]!, ys[0]!);
        anchors.push({ line: xs[0]!.line, shift: ys[0]!.line - xs[0]!.line });
      } else shared.push([xs, ys]);
    }
    anchors.sort((p, q) => p.line - q.line);
    const edited = !anchors.length || anchors.some((s) => s.shift !== 0);

    const lineUp = (xs: Site[], ys: Site[]): void => {
      let restA = xs;
      let restB = ys;
      // With nothing to say how far the file moved, as many on each side are the same ones in order.
      if (anchors.length || xs.length !== ys.length) {
        const byLine = new Map(ys.map((y) => [y.line, y]));
        restA = xs.filter((x) => {
          const shift = (anchors.findLast((s) => s.line <= x.line) ?? anchors[0])?.shift ?? 0;
          const y = byLine.get(x.line + shift);
          if (!y) return true;
          byLine.delete(y.line);
          pair(x, y);
          return false;
        });
        restB = [...byLine.values()];
      }
      if (edited && restA.length === restB.length) restA.forEach((x, i) => pair(x, restB[i]!));
    };

    for (const [xs, ys] of shared) {
      const left = (fns: Site[]): Site[] => fns.filter((fn) => !paired.has(fn));
      // As many on each side: nothing says one was added or deleted, so the lines are the better guide.
      if (edited && xs.length !== ys.length) {
        // First those that call exactly the same functions, then those whose own calls were edited too.
        const sameCalls = byCalls(ys, calledB);
        for (const [calls, group] of byCalls(xs, calledA)) lineUp(group, sameCalls.get(calls) ?? []);
        const toB = closest(left(xs), left(ys), calledA, calledB);
        const toA = closest(left(ys), left(xs), calledB, calledA);
        for (const [x, y] of toB) if (toA.get(y) === x) pair(x, y);
      }
      lineUp(left(xs), left(ys));
    }
  }

  return {
    keyA: siteKey,
    // A function only B has must not take the key of an unrelated function of A on the same line.
    keyB(fn) {
      const x = match.get(siteKey(fn));
      return x ? siteKey(x) : `B ${siteKey(fn)}`;
    },
    moved,
  };
}
