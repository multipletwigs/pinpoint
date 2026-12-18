import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import type { TraceRecord } from "../types.ts";
import type { TraceFile, TraceHeader } from "./tracefile.ts";

const CHUNK = 4 * 1024 * 1024;
/** First probe for a trace header: almost every header fits well inside 1 KB. */
const HEAD_FAST = 1024;
/** Larger fallback when a long URL pushes `,"tree":{` past 1 KB. */
const HEAD = 16 * 1024;
const TREE = ',"tree":{';

/** A trace file on disk, which can be read again as the recorder appends to it. */
export interface OpenTraceFile extends TraceFile {
  /**
   * Reads the traces appended since the file was opened or last grown. False when the file at
   * that path is no longer this one (it was cleared or replaced): close it and open the path again.
   */
  grow(): boolean;
  close(): void;
}

/** Opens a trace file. Throws if it cannot be read. The file stays open until it is closed or the process exits. */
export function openTraces(file: string): OpenTraceFile {
  const fd = openSync(file, "r");
  let bytes = 0;
  let lineStart = 0;
  const starts: number[] = [];
  const ends: number[] = [];
  /** Finds the lines that end between `bytes` and `size`. Lines appended after that are left for the next read. */
  const scan = (size: number): void => {
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(size - bytes, 1)));
    for (let at = bytes; at < size; ) {
      const got = readSync(fd, chunk, 0, Math.min(chunk.length, size - at), at);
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
    bytes = size;
  };
  let inode: number;
  try {
    const stat = fstatSync(fd);
    inode = stat.ino;
    scan(stat.size);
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
  const headBuf = Buffer.allocUnsafe(HEAD_FAST);
  const readHeadFast = (from: number, len: number): string => {
    let got = 0;
    while (got < len) {
      const n = readSync(fd, headBuf, got, len - got, from + got);
      if (n <= 0) break;
      got += n;
    }
    return headBuf.toString("utf8", 0, got);
  };
  let lastRaw: { index: number; text: string } | undefined;
  const raw = (i: number): string => {
    if (lastRaw?.index === i) return lastRaw.text;
    const text = read(starts[i]!, ends[i]!);
    lastRaw = { index: i, text };
    return text;
  };
  const headers: (TraceHeader | undefined)[] = [];
  let last: { index: number; record: TraceRecord } | undefined;
  const record = (i: number): TraceRecord => {
    // One parsed trace is kept: commands read the same trace more than once, and all of them would not fit.
    if (last?.index !== i) last = { index: i, record: JSON.parse(raw(i)) as TraceRecord };
    return last.record;
  };
  return {
    get count() {
      return starts.length;
    },
    get bytes() {
      return bytes;
    },
    grow() {
      let now;
      try {
        now = statSync(file);
      } catch {
        return false;
      }
      // "pinpoint clear --keep" renames a new file over this one; a shorter file was cut.
      if (now.ino !== inode || now.size < bytes) return false;
      if (now.size > bytes) scan(now.size);
      return true;
    },
    close: () => closeSync(fd),
    offset: (i) => (i < starts.length ? starts[i]! : bytes),
    raw,
    record,
    header(i) {
      const known = headers[i];
      if (known) return known;
      // The tree is the last field and the largest. Quotes inside strings are escaped, so the
      // first `,"tree":{` in the line is the field itself.
      const start = starts[i]!;
      const len = ends[i]! - start;
      const fastLen = Math.min(len, HEAD_FAST);
      let head = readHeadFast(start, fastLen);
      let cut = head.indexOf(TREE);
      if (cut < 0 && len > HEAD_FAST) {
        head = read(start, Math.min(ends[i]!, start + HEAD));
        cut = head.indexOf(TREE);
      }
      if (cut > 0) return (headers[i] = JSON.parse(`${head.slice(0, cut)}}`) as TraceHeader);
      const { tree: _tree, ...header } = record(i);
      return (headers[i] = header);
    },
  };
}
