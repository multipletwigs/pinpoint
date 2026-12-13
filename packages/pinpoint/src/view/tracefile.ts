import type { TraceRecord } from "../types.ts";

/** A trace without its call tree: what `list` prints and what a trace is chosen by. */
export type TraceHeader = Omit<TraceRecord, "tree">;

/**
 * A trace file read a line at a time. Only where each line starts is held in memory, so the
 * file's size does not matter; a trace's call tree is read and parsed only when it is asked for.
 */
export interface TraceFile {
  count: number;
  /** Size of the file. */
  bytes: number;
  /** Where trace `index` starts in the file; `count` gives the end of the last one. */
  offset(index: number): number;
  header(index: number): TraceHeader;
  record(index: number): TraceRecord;
  /** The trace's line as written, for a quick text check before parsing it. */
  raw(index: number): string;
}

/** A file size for a person or an agent to act on. */
export const size = (bytes: number): string => (bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(bytes < 10 * 1024 * 1024 ? 1 : 0)} MB`);

/** A trace file already in memory, one trace per line: for a page that shows a recording. */
export function tracesFromText(text: string): TraceFile {
  const lines = text.split("\n").filter(Boolean);
  const encoder = new TextEncoder();
  const offsets = [0];
  for (const line of lines) offsets.push(offsets.at(-1)! + encoder.encode(line).length + 1);
  const records: (TraceRecord | undefined)[] = [];
  const record = (i: number): TraceRecord => (records[i] ??= JSON.parse(lines[i]!) as TraceRecord);
  return {
    count: lines.length,
    bytes: offsets.at(-1)!,
    offset: (i) => offsets[Math.min(i, lines.length)]!,
    raw: (i) => lines[i]!,
    record,
    header(i) {
      const { tree: _tree, ...header } = record(i);
      return header;
    },
  };
}
