import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import type { TraceRecord } from "../types.ts";
import type { TraceFile, TraceHeader } from "./tracefile.ts";

const CHUNK = 4 * 1024 * 1024;
/** Enough of a line to hold everything written before its call tree. */
const HEAD = 16 * 1024;
const TREE = ',"tree":{';

/** Opens a trace file. Throws if it cannot be read. The file stays open until the process exits. */
export function openTraces(file: string): TraceFile {
  const fd = openSync(file, "r");
  let bytes: number;
  const starts: number[] = [];
  const ends: number[] = [];
  try {
    // Lines appended after this point are left for the next command.
    bytes = fstatSync(fd).size;
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(bytes, 1)));
    let lineStart = 0;
    for (let at = 0; at < bytes; ) {
      const got = readSync(fd, chunk, 0, Math.min(chunk.length, bytes - at), at);
      if (got <= 0) break;
      for (let i = chunk.indexOf(10); i !== -1 && i < got; i = chunk.indexOf(10, i + 1)) {
        if (at + i > lineStart) {
          starts.push(lineStart);
          ends.push(at + i);
        }
        lineStart = at + i + 1;
      }
      at += got;
    }
    // A last line with no newline is one the recorder is still writing.
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  const read = (from: number, to: number): string => {
    const buffer = Buffer.allocUnsafe(to - from);
    let got = 0;
    while (got < buffer.length) {
      const n = readSync(fd, buffer, got, buffer.length - got, from + got);
      if (n <= 0) break;
      got += n;
    }
    return buffer.toString("utf8", 0, got);
  };
  const raw = (i: number): string => read(starts[i]!, ends[i]!);
  const headers: (TraceHeader | undefined)[] = [];
  let last: { index: number; record: TraceRecord } | undefined;
  const record = (i: number): TraceRecord => {
    // One parsed trace is kept: commands read the same trace more than once, and all of them would not fit.
    if (last?.index !== i) last = { index: i, record: JSON.parse(raw(i)) as TraceRecord };
    return last.record;
  };
  return {
    count: starts.length,
    bytes,
    offset: (i) => (i < starts.length ? starts[i]! : bytes),
    raw,
    record,
    header(i) {
      const known = headers[i];
      if (known) return known;
      // The tree is the last field and the largest. Quotes inside strings are escaped, so the
      // first `,"tree":{` in the line is the field itself.
      const head = read(starts[i]!, Math.min(ends[i]!, starts[i]! + HEAD));
      const cut = head.indexOf(TREE);
      if (cut > 0) return (headers[i] = JSON.parse(`${head.slice(0, cut)}}`) as TraceHeader);
      const { tree: _tree, ...header } = record(i);
      return (headers[i] = header);
    },
  };
}
