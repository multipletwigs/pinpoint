import type { TraceRecord } from "../types.ts";

export { renderSpine, type SpineOptions } from "./spine.ts";
export { renderTree } from "./tree.ts";
export type * from "../types.ts";

/** Parses the text of a .jsonl trace file: one record per non-empty line. */
export function parseTraces(text: string): TraceRecord[] {
  const records: TraceRecord[] = [];
  for (const line of text.split("\n")) if (line.trim()) records.push(JSON.parse(line) as TraceRecord);
  return records;
}

/** `all`, `last`, or a substring of the inbound URL. */
export function selectTraces(records: TraceRecord[], which: string): TraceRecord[] {
  if (which === "all") return records;
  if (which === "last") return records.slice(-1);
  return records.filter((r) => r.inbound?.url.includes(which));
}
