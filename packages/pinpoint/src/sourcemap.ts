const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64V = new Map([...B64].map((c, i) => [c, i]));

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

const decodeSegment = (segment: string): number[] => {
  const out: number[] = [];
  let value = 0;
  let shift = 0;
  for (const ch of segment) {
    const digit = B64V.get(ch);
    if (digit === undefined) throw new Error(`pinpoint: bad base64 VLQ digit "${ch}"`);
    value += (digit & 31) * 2 ** shift;
    if (digit & 32) shift += 5;
    else {
      out.push(value % 2 ? -Math.floor(value / 2) : Math.floor(value / 2));
      value = 0;
      shift = 0;
    }
  }
  return out;
};

const encodeNumber = (n: number): string => {
  let value = n < 0 ? -n * 2 + 1 : n * 2;
  let s = "";
  do {
    let digit = value % 32;
    value = Math.floor(value / 32);
    if (value) digit |= 32;
    s += B64[digit];
  } while (value);
  return s;
};

export type InsertsByLine = Map<number, Array<[column: number, length: number]>>;

export const shiftMappings = (mappings: string, inserts: InsertsByLine): string =>
  mappings
    .split(";")
    .map((line, lineIndex) => {
      const lineInserts = inserts.get(lineIndex);
      if (!lineInserts || !line) return line;
      let prevOld = 0;
      let prevNew = 0;
      return line
        .split(",")
        .map((segment) => {
          const [delta = 0, ...rest] = decodeSegment(segment);
          const column = prevOld + delta;
          prevOld = column;
          let shift = 0;
          for (const [at, length] of lineInserts) if (at <= column) shift += length;
          const newColumn = column + shift;
          const out = encodeNumber(newColumn - prevNew) + rest.map(encodeNumber).join("");
          prevNew = newColumn;
          return out;
        })
        .join(",");
    })
    .join(";");

const INLINE = /\/\/# sourceMappingURL=data:application\/json(?:;charset=[^;,]+)?;base64,([A-Za-z0-9+/=]+)\s*$/;

export const readInlineMap = (src: string): InlineMap | null => {
  const m = INLINE.exec(src);
  if (!m?.[1]) return null;
  return { payload: JSON.parse(Buffer.from(m[1], "base64").toString()) as RawSourceMap, index: m.index };
};

const EXTERNAL = /\/\/# sourceMappingURL=(?!data:)(\S+)\s*$/;

/** The file a `//# sourceMappingURL=` comment at the end of `src` names, as written; null for an inline map or none. */
export const externalMapUrl = (src: string): string | null => EXTERNAL.exec(src.slice(-1024))?.[1] ?? null;

export const writeInlineMap = (payload: RawSourceMap): string =>
  `//# sourceMappingURL=data:application/json;base64,${Buffer.from(JSON.stringify(payload)).toString("base64")}\n`;
