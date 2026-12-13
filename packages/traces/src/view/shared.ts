import type { Edge, TraceNode, TraceRecord } from "../types.ts";

export const inner = (s: string): string => (s.startsWith("[") ? s.slice(1, -1) : s);
export const clip = (s: string, n = 140): string => (s.length > n ? `${s.slice(0, n)}…` : s);
export const where = (n: TraceNode): string => `${n.fn.file}:${n.fn.line}`;

export const headline = (r: TraceRecord): string =>
  r.inbound ? `${r.inbound.method} ${r.inbound.url} → ${r.status ?? "?"}` : "(no inbound request)";

/** `⇢ GET http://host/path → 200  +1.2ms 3.40ms`. With `hostOnly`, the path is replaced by `…`. */
export const edgeLine = (e: Edge, digits: number, hostOnly = false): string => {
  const end = e.tEnd ?? e.tHeaders;
  const url = hostOnly ? e.url.replace(/^(https?:\/\/[^/]+)\/.*/, "$1/…") : e.url;
  const result = e.error ? `✗ ${e.error}` : (e.status ?? "?");
  return `⇢ ${e.method} ${url} → ${result}  +${e.t0}ms${end !== undefined ? ` ${(end - e.t0).toFixed(digits)}ms` : ""}`;
};
