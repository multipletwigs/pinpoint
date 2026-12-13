import { types } from "node:util";

// Previewing must never run app code: read data properties through descriptors only.

const getter = (proto: object, key: string): ((this: unknown) => unknown) =>
  Object.getOwnPropertyDescriptor(proto, key)!.get as (this: unknown) => unknown;

const mapSize = getter(Map.prototype, "size");
const setSize = getter(Set.prototype, "size");
const typedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as object;
const typedLength = getter(typedArrayProto, "length");
const typedTag = getter(typedArrayProto, Symbol.toStringTag as unknown as string);
const symbolToString = Symbol.prototype.toString;

const MAX_STRING = 80;
const MAX_ITEMS = 4;
const MAX_KEYS = 6;
const MAX_PROTO_DEPTH = 8;

/** Value of a data property found on `v` or its prototypes; undefined for getters or if a Proxy is in the chain. */
const dataProp = (v: object, key: string): unknown => {
  let o: object | null = v;
  for (let i = 0; o !== null && i < MAX_PROTO_DEPTH; i++) {
    if (types.isProxy(o)) return undefined;
    const desc = Object.getOwnPropertyDescriptor(o, key);
    if (desc) return "value" in desc ? desc.value : undefined;
    o = Object.getPrototypeOf(o) as object | null;
  }
  return undefined;
};

const str = (v: unknown, fallback: string): string => (typeof v === "string" && v ? v : fallback);

const item = (v: object, key: string, depth: number): string => {
  const desc = Object.getOwnPropertyDescriptor(v, key);
  if (!desc) return "<empty>";
  return "value" in desc ? preview(desc.value, depth) : "<getter>";
};

const list = (v: object, length: number, depth: number): string => {
  if (depth === 0) return `Array(${length})`;
  const items: string[] = [];
  for (let i = 0; i < length && i < MAX_ITEMS; i++) items.push(item(v, String(i), depth - 1));
  return `[${items.join(", ")}${length > MAX_ITEMS ? `, …+${length - MAX_ITEMS}` : ""}]`;
};

/** Short, single-line description of any value. */
export function preview(v: unknown, depth = 2): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "string":
      return JSON.stringify(v.length > MAX_STRING ? `${v.slice(0, MAX_STRING)}…` : v);
    case "bigint":
      return `${v}n`;
    case "number":
    case "boolean":
    case "undefined":
      return String(v);
    case "symbol":
      return symbolToString.call(v);
    case "function":
      return types.isProxy(v) ? "Proxy" : `ƒ ${str(dataProp(v, "name"), "anon")}`;
  }
  const o = v as object;
  if (types.isProxy(o)) return "Proxy";
  if (types.isNativeError(o)) return `${str(dataProp(o, "name"), "Error")}: ${str(dataProp(o, "message"), "")}`;
  if (types.isPromise(o)) return "Promise";
  if (types.isMap(o)) return `Map(${mapSize.call(o)})`;
  if (types.isSet(o)) return `Set(${setSize.call(o)})`;
  if (Array.isArray(o)) return list(o, o.length, depth);
  if (types.isArgumentsObject(o)) {
    const length = dataProp(o, "length");
    return list(o, typeof length === "number" ? length : 0, depth);
  }
  if (types.isTypedArray(o)) return `${typedTag.call(o)}(${typedLength.call(o)})`;
  const proto = Object.getPrototypeOf(o) as object | null;
  if (proto !== Object.prototype && proto !== null) {
    const ctor = types.isProxy(proto) ? undefined : Object.getOwnPropertyDescriptor(proto, "constructor")?.value;
    return `${typeof ctor === "function" ? str(dataProp(ctor, "name"), "Object") : "Object"}{…}`;
  }
  if (depth === 0) return "{…}";
  const keys = Object.keys(o);
  const shown = keys.slice(0, MAX_KEYS).map((k) => `${k}:${item(o, k, depth - 1)}`);
  return `{${shown.join(", ")}${keys.length > MAX_KEYS ? `, …+${keys.length - MAX_KEYS}` : ""}}`;
}
