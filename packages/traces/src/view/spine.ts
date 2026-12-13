import type { TraceNode, TraceRecord } from "../types.ts";
import { clip, edgeLine, headline, inner, where } from "./shared.ts";

export interface SpineOptions {
  /** Calls at least this slow are kept even without I/O or an error under them. Default 5. */
  minMs?: number;
}

const size = (n: TraceNode): number => 1 + n.children.reduce((s, c) => s + size(c), 0);
const hasEdge = (n: TraceNode): boolean => (n.edges?.length ?? 0) > 0 || n.children.some(hasEdge);
const hasErr = (n: TraceNode): boolean => n.err !== undefined || n.children.some(hasErr);
const outcome = (n: TraceNode): string =>
  n.err !== undefined ? ` ✗ ${clip(n.err, 160)}` : n.ret === undefined || n.ret === "undefined" ? "" : ` → ${clip(n.ret)}`;

/** Only the calls on the path to I/O or an error, or slower than `minMs`; the rest are counted. */
export function renderSpine(record: TraceRecord, options: SpineOptions = {}): string {
  const minMs = options.minMs ?? 5;
  const keep = (n: TraceNode): boolean => hasEdge(n) || hasErr(n) || n.dur >= minMs;
  const out = [`${headline(record)}  ${record.calls} calls recorded  showing calls on the path to I/O or errors, or ≥${minMs}ms`];

  const print = (n: TraceNode, depth: number): void => {
    const chain = [n];
    for (;;) {
      const last = chain.at(-1)!;
      const kept = last.children.filter(keep);
      const next = kept[0];
      const passThrough =
        kept.length === 1 && next !== undefined && !last.edges?.length && last.err === undefined && Math.abs(next.dur - last.dur) < 1 && last.children.length <= 2;
      if (!passThrough) break;
      chain.push(next);
    }
    const last = chain.at(-1)!;
    const pad = "  ".repeat(depth);
    if (chain.length > 2) out.push(`${pad}… ${chain.length - 1} pass-through calls (${chain[0]!.fn.name} ${where(chain[0]!)} → ${chain.at(-2)!.fn.name})`);
    else if (chain.length === 2) out.push(`${pad}${chain[0]!.fn.name} ${where(chain[0]!)} →`);
    out.push(`${pad}${last.fn.name} ${where(last)}(${clip(inner(last.args), 160)})${outcome(last)}  +${last.t}ms ${last.dur}ms`);
    for (const e of last.edges ?? []) out.push(`${pad}  ${edgeLine(e, 0, true)}`);
    const hidden = last.children.filter((c) => !keep(c));
    for (const c of last.children) if (keep(c)) print(c, depth + 1);
    if (hidden.length) {
      const calls = hidden.reduce((s, c) => s + size(c), 0);
      const names = [...new Set(hidden.map((c) => c.fn.name))];
      out.push(`${pad}  (+${calls} quick calls: ${names.slice(0, 5).join(", ")}${names.length > 5 ? ", …" : ""})`);
    }
  };
  print(record.tree, 1);
  return out.join("\n");
}
