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
const mapEntries = Map.prototype.entries;
const setValues = Set.prototype.values;
const mapIteratorNext = (Object.getPrototypeOf(new Map().entries()) as { next: () => IteratorResult<unknown> }).next;
const setIteratorNext = (Object.getPrototypeOf(new Set().values()) as { next: () => IteratorResult<unknown> }).next;

const MAX_PROTO_DEPTH = 8;

/** How much of a value a preview shows. */
interface Limits {
  string: number;
  items: number;
  keys: number;
  /** Show the own data properties of class instances and the entries of Maps and Sets. */
  inside: boolean;
  /** Characters left for the whole preview; once spent, the rest is `…`. */
  left: number;
  /** Objects already shown in this preview. A second mention is shown closed, which also ends cycles. */
  seen?: Set<object>;
  /** The trace being written. An object first shown in an earlier trace is shown closed. */
  trace?: number;
  firstShown?: FirstShown;
  /** How many class instances the value being described is inside. */
  within?: number;
}

/**
 * The trace each object was first shown in, kept by the runtime that numbers the traces. An object
 * met again in a later trace existed before that trace began: a connection pool, a config, a client.
 * Its contents are the same every time and say nothing about this trace, so it is shown closed and
 * marked.
 */
export type FirstShown = WeakMap<object, number>;
export const LONG_LIVED = " [long-lived]";
const SHORT: Omit<Limits, "left" | "seen"> = { string: 80, items: 4, keys: 6, inside: false };
const FULL: Omit<Limits, "left" | "seen"> = { string: 4000, items: 100, keys: 100, inside: true };
const FULL_DEPTH = 8;
const FULL_CHARS = 20000;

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

const item = (v: object, key: string, depth: number, limits: Limits): string => {
  const desc = Object.getOwnPropertyDescriptor(v, key);
  if (!desc) return "<empty>";
  return "value" in desc ? render(desc.value, depth, limits) : "<getter>";
};

const list = (v: object, length: number, depth: number, limits: Limits): string => {
  if (depth === 0) return `Array(${length})`;
  const items: string[] = [];
  for (let i = 0; i < length && i < limits.items && limits.left > 0; i++) items.push(item(v, String(i), depth - 1, limits));
  return `[${items.join(", ")}${length > items.length ? `, …+${length - items.length}` : ""}]`;
};

/** `instance`: the fields of a class instance, of which only those that carry data are shown; the rest are counted in `…+N`. */
const fields = (o: object, depth: number, limits: Limits, instance = false): string => {
  const keys = Object.keys(o);
  const shown: string[] = [];
  for (let i = 0; i < keys.length && shown.length < limits.keys && limits.left > 0; i++) {
    const key = keys[i]!;
    if (instance && key.startsWith("_")) continue;
    const desc = Object.getOwnPropertyDescriptor(o, key);
    if (instance && desc && "value" in desc && (desc.value === undefined || typeof desc.value === "function")) continue;
    const value = !desc ? "<empty>" : "value" in desc ? render(desc.value, depth - 1, limits) : "<getter>";
    shown.push(`${key}:${value}`);
  }
  return `{${shown.join(", ")}${keys.length > shown.length ? `${shown.length ? ", " : ""}…+${keys.length - shown.length}` : ""}}`;
};

/** Entries of a Map or values of a Set, read with the built-in iterator so no app code runs. */
const entries = (o: object, size: number, isMap: boolean, depth: number, limits: Limits): string => {
  const iterator = (isMap ? mapEntries : setValues).call(o as never) as object;
  const next = isMap ? mapIteratorNext : setIteratorNext;
  const shown: string[] = [];
  for (let i = 0; i < size && i < limits.items && limits.left > 0; i++) {
    const step = next.call(iterator);
    if (step.done) break;
    if (isMap) {
      const [key, value] = step.value as [unknown, unknown];
      shown.push(`${render(key, depth - 1, limits)} => ${render(value, depth - 1, limits)}`);
    } else shown.push(render(step.value, depth - 1, limits));
  }
  return `{${shown.join(", ")}${size > shown.length ? `, …+${size - shown.length}` : ""}}`;
};

/** Short, single-line description of any value. */
export function preview(v: unknown, depth = 2): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "string":
      return JSON.stringify(v.length > SHORT.string ? `${v.slice(0, SHORT.string)}…` : v);
    case "number":
    case "boolean":
    case "undefined":
      return String(v);
    case "bigint":
      return `${v}n`;
    case "symbol":
      return symbolToString.call(v);
  }
  return render(v, depth, { ...SHORT, left: Infinity });
}

/**
 * As much of a value as fits in FULL_CHARS: long strings, class instances and Map and Set
 * contents included. Stored beside the short preview so a trace can be dug into without
 * running the request again.
 */
export function previewFull(v: unknown, trace?: number, firstShown?: FirstShown): string {
  return render(v, FULL_DEPTH, { ...FULL, left: FULL_CHARS, seen: new Set(), trace, firstShown });
}

function render(v: unknown, depth: number, limits: Limits): string {
  if (limits.left <= 0) return "…";
  const out = describe(v, depth, limits);
  limits.left -= out.length;
  return out;
}

function describe(v: unknown, depth: number, limits: Limits): string {
  if (v === null) return "null";
  switch (typeof v) {
    case "string":
      return JSON.stringify(v.length > limits.string ? `${v.slice(0, limits.string)}…` : v);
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
  const isArr = Array.isArray(o);
  if (!isArr) {
    if (types.isNativeError(o)) return `${str(dataProp(o, "name"), "Error")}: ${str(dataProp(o, "message"), "")}`;
    if (types.isPromise(o)) return "Promise";
  }
  if (limits.trace !== undefined && limits.firstShown && depth > 0) {
    const first = limits.firstShown.get(o);
    if (first === undefined) limits.firstShown.set(o, limits.trace);
    else if (first !== limits.trace) return `${describe(o, 1, { ...SHORT, left: Infinity })}${LONG_LIVED}`;
  }
  if (limits.seen && depth > 0) {
    if (limits.seen.has(o)) return describe(o, 0, limits);
    limits.seen.add(o);
  }
  if (isArr) return list(o, o.length, depth, limits);
  const proto = Object.getPrototypeOf(o) as object | null;
  if (proto === Object.prototype || proto === null) {
    if (proto === Object.prototype && types.isArgumentsObject(o)) {
      const length = dataProp(o, "length");
      return list(o, typeof length === "number" ? length : 0, depth, limits);
    }
    if (depth === 0) return "{…}";
    return fields(o, depth, limits);
  }
  if (types.isMap(o)) {
    const size = mapSize.call(o) as number;
    return `Map(${size})${limits.inside && depth > 0 ? entries(o, size, true, depth, limits) : ""}`;
  }
  if (types.isSet(o)) {
    const size = setSize.call(o) as number;
    return `Set(${size})${limits.inside && depth > 0 ? entries(o, size, false, depth, limits) : ""}`;
  }
  if (types.isTypedArray(o)) return `${typedTag.call(o)}(${typedLength.call(o)})`;
  const ctor = types.isProxy(proto) ? undefined : Object.getOwnPropertyDescriptor(proto, "constructor")?.value;
  const name = typeof ctor === "function" ? str(dataProp(ctor, "name"), "Object") : "Object";
  if (!limits.inside || depth === 0) return `${name}{…}`;
  // The instance asked about is shown whole. One held inside it (a client's connection) shows its
  // fields and one level into them; one inside that (the connection's socket) its plain fields only.
  const within = limits.within ?? 0;
  limits.within = within + 1;
  const out = `${name}${fields(o, within === 0 ? depth : Math.min(depth, within === 1 ? 2 : 1), limits, true)}`;
  limits.within = within;
  return out;
}
