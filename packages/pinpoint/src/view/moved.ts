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

/** The functions called in a trace: by file, then name, then line. */
function sitesOf(root: TraceNode): Map<string, Map<string, Map<number, Site>>> {
  const files = new Map<string, Map<string, Map<number, Site>>>();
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
    for (const c of n.children) waiting.push(c);
  }
  return files;
}

/**
 * Which functions of A and B are the same one, when the code may have been edited in between.
 * A name used once in a file is the same function on any line. Functions that share a name are
 * told apart by line, allowing for how far the named functions above them moved. When the named
 * functions of a file have not moved, the file is taken as unedited there, and only the same
 * line matches: two runs of the same code that call different callbacks do differ.
 */
export function matchSites(a: TraceNode, b: TraceNode): Matching {
  const inA = sitesOf(a);
  const inB = sitesOf(b);
  /** For a function of B, the function of A it is matched with. */
  const match = new Map<string, Site>();
  const moved: Moved[] = [];
  const pair = (x: Site, y: Site): void => {
    match.set(siteKey(y), x);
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

    for (const [xs, ys] of shared) {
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
