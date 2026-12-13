import type { Edge, TraceNode, TraceRecord } from "../types.ts";

export const inner = (s: string): string => (s.startsWith("[") ? s.slice(1, -1) : s);
export const clip = (s: string, n = 140): string => (s.length > n ? `${s.slice(0, n)}…` : s);
/** `file:line`, or nothing for the startup root, which is not a function in a file. */
export const where = (n: TraceNode): string => (n.fn.file ? `${n.fn.file}:${n.fn.line}` : "");

type Header = Pick<TraceRecord, "app" | "inbound" | "status" | "startup" | "name">;

export const headline = (r: Header): string => (r.app ? `${r.app}  ` : "") + what(r);

const what = (r: Header): string =>
  r.inbound ? `${r.inbound.method} ${r.inbound.url} → ${r.status ?? "?"}` : r.startup ? "[startup]" : `[background] ${r.name ?? ""}`.trimEnd();

/** `⇢ GET http://host/path → 200  +1.2ms 3.40ms`. */
/** The request and response bodies of an outgoing call as `req` and `res` lines, each cut to `chars`. */
export const bodyLines = (e: Edge, chars: number): string[] => {
  const line = (label: string, body: string | undefined): string[] => (body === undefined ? [] : [`${label} ${clip(body.replace(/\s+/g, " "), chars)}`]);
  return [...line("req", e.reqBody), ...line("res", e.resBody)];
};

export const edgeLine = (e: Edge, digits: number): string => {
  const end = e.tEnd ?? e.tHeaders;
  const result = e.error ? `✗ ${e.error}` : (e.status ?? "?");
  return `⇢ ${e.rpc ? `${e.rpc} ` : ""}${e.method} ${e.url} → ${result}  +${e.t0}ms${end !== undefined ? ` ${(end - e.t0).toFixed(digits)}ms` : ""}`;
};
