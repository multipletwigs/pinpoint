const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64V = new Int8Array(128).fill(-1);
for (let i = 0; i < B64.length; i++) B64V[B64.charCodeAt(i)] = i;

export interface RawSourceMap {
  version: number;
  sources: string[];
  mappings: string;
  sourceRoot?: string;
  [key: string]: unknown;
}

export interface InlineMap {
  payload: RawSourceMap;
  index: number;
}

const encodeNumber = (n: number): string => {
  let value = n < 0 ? (-n << 1) | 1 : n << 1;
  let s = "";
  do {
    let digit = value & 31;
    value >>>= 5;
    if (value) digit |= 32;
    s += B64[digit];
  } while (value);
  return s;
};

export type InsertsByLine = Map<number, Array<[column: number, length: number]>>;

export const shiftMappings = (mappings: string, inserts: InsertsByLine): string => {
  if (!inserts.size || !mappings) return mappings;
  const lines = mappings.split(";");
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
    const lineInserts = inserts.get(lineIndex);
    const line = lines[lineIndex]!;
    if (!lineInserts || !line) continue;
    const segments = line.split(",");
    let prevOld = 0;
    let prevNew = 0;
    let insIdx = 0;
    let shift = 0;
    const insLen = lineInserts.length;
    for (let s = 0; s < segments.length; s++) {
      const segment = segments[s]!;
      if (!segment) continue;
      // Only field 0 (generatedColumn delta) changes; fields 1..4 are preserved verbatim.
      let value = 0;
      let bitShift = 0;
      let idx = 0;
      for (; idx < segment.length; idx++) {
        const code = segment.charCodeAt(idx);
        const digit = code < 128 ? B64V[code]! : -1;
        if (digit < 0) throw new Error(`pinpoint: bad base64 VLQ digit "${segment[idx]}"`);
        value |= (digit & 31) << bitShift;
        if (digit & 32) bitShift += 5;
        else {
          idx++;
          break;
        }
      }
      const delta = value & 1 ? -(value >>> 1) : value >>> 1;
      const column = prevOld + delta;
      if (column < prevOld) {
        // Rare out-of-order segment: recompute shift from start of line.
        insIdx = 0;
        shift = 0;
      }
      prevOld = column;
      while (insIdx < insLen && lineInserts[insIdx]![0] <= column) shift += lineInserts[insIdx++]![1];
      const newColumn = column + shift;
      const newDelta = newColumn - prevNew;
      prevNew = newColumn;
      if (newDelta !== delta) segments[s] = encodeNumber(newDelta) + segment.slice(idx);
    }
    lines[lineIndex] = segments.join(",");
  }
  return lines.join(";");
};

const INLINE_PREFIX = "//# sourceMappingURL=data:application/json";
const INLINE = /^\/\/# sourceMappingURL=data:application\/json(?:;charset=[^;,]+)?;base64,([A-Za-z0-9+/=]+)\s*$/;

export const readInlineMap = (src: string): InlineMap | null => {
  const index = src.lastIndexOf(INLINE_PREFIX);
  if (index === -1) return null;
  const m = INLINE.exec(src.slice(index));
  if (!m?.[1]) return null;
  return { payload: JSON.parse(Buffer.from(m[1], "base64").toString()) as RawSourceMap, index };
};

const EXTERNAL = /\/\/# sourceMappingURL=(?!data:)(\S+)\s*$/;

/** The file a `//# sourceMappingURL=` comment at the end of `src` names, as written; null for an inline map or none. */
export const externalMapUrl = (src: string): string | null => EXTERNAL.exec(src.slice(-1024))?.[1] ?? null;

export const writeInlineMap = (payload: RawSourceMap): string =>
  `//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(payload)).toString("base64")}\n`;
