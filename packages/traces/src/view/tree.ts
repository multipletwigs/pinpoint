import type { TraceNode, TraceRecord } from "../types.ts";
import { edgeLine, headline, inner, where } from "./shared.ts";

const label = (n: TraceNode): string => `${n.fn.name} ${where(n)}`;
const outcome = (n: TraceNode): string => (n.err !== undefined ? `✗ ${n.err}` : n.ret === undefined || n.ret === "undefined" ? "" : `→ ${n.ret}`);
const timing = (n: TraceNode): string => `+${n.t}ms${n.dur >= 0.05 ? ` ${n.dur}ms` : ""}`;
const notes = (n: TraceNode): string => `${n.late ? "  [after parent returned]" : ""}${n.open ? "  [still running]" : ""}`;

const sameLeaf = (a: TraceNode, b: TraceNode): boolean =>
  a.fn.file === b.fn.file && a.fn.line === b.fn.line && !a.children.length && !b.children.length;

function print(n: TraceNode, depth: number, out: string[]): void {
  const pad = "  ".repeat(depth);
  out.push(`${pad}${label(n)}(${inner(n.args)}) ${outcome(n)}  ${timing(n)}${notes(n)}`);
  for (const e of n.edges ?? []) out.push(`${pad}  ${edgeLine(e, 2)}`);
  const kids = n.children;
  for (let i = 0; i < kids.length; ) {
    const first = kids[i]!;
    let j = i + 1;
    while (j < kids.length && sameLeaf(first, kids[j]!)) j++;
    if (j - i > 2) {
      const last = kids[j - 1]!;
      out.push(`${pad}  ${label(first)} ×${j - i}  first(${inner(first.args)}) ${outcome(first)} … last(${inner(last.args)}) ${outcome(last)}  +${first.t}–${last.t}ms`);
    } else for (let k = i; k < j; k++) print(kids[k]!, depth + 1, out);
    i = j;
  }
}

/** Every call of one trace, indented by depth. Runs of 3+ identical leaf calls fold into one `×N` line. */
export function renderTree(record: TraceRecord): string {
  const out = [`${headline(record)}  ${record.calls} calls  ${record.wall}`];
  print(record.tree, 1, out);
  return out.join("\n");
}
