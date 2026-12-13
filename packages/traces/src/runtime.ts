import { AsyncLocalStorage } from "node:async_hooks";
import type { Config } from "./config.ts";
import { preview } from "./preview.ts";
import type { Edge, Inbound, Site, TraceNode, TraceRecord, TraceStats } from "./types.ts";

/** What instrumented code calls. Installed as the global `__t`. */
export interface TraceApi {
  /** Sync function entered. Returns the call id (0 while the recorder itself is running). */
  en(site: number, args: unknown): number;
  /** Records the value being returned and passes it through untouched. */
  rv<T>(id: number, value: T): T;
  /** Records the thrown value. The caller rethrows it. */
  th(id: number, error: unknown): void;
  /** Sync function left. */
  ex(id: number): void;
  /** Async function body finished. */
  ea(id: number): void;
  /** Async function called: runs `body` with the new call as the async context. */
  ca<T>(site: number, args: unknown, body: (id: number) => T): T;
}

/** An incoming request that the next root call will claim. */
export interface InboundHandle {
  info: Inbound;
  root?: number;
}

export interface Runtime {
  api: TraceApi;
  /** Attaches an outgoing request to the current call. Times on `edge` are absolute until the trace is written. */
  addEdge(edge: Edge): void;
  /** The next root call started in this tick belongs to this request. */
  beginInbound(info: Inbound): InboundHandle;
  setStatus(handle: InboundHandle, status: number): void;
  /** Writes every trace not written yet, finished or not. For process exit. */
  flushAll(): void;
  callCount(): number;
}

const ASYNC = 1;
const THREW = 2;
const DONE = 4;
const SET_CONTEXT = 8;

interface RootInfo {
  wall: number;
  inbound?: Inbound;
  status?: number;
  timer?: NodeJS.Timeout;
}

const now = (): number => performance.now();
const ms = (n: number): number => +n.toFixed(2);

/**
 * Per-call state lives in columns indexed by call id (a ring of 2^capBits slots): no object,
 * array or closure is allocated per call. Trees are built only when a trace is written.
 */
export function createRuntime(config: Config, sites: readonly Site[], stats: TraceStats, emit: (line: string) => void): Runtime {
  const cap = 2 ** config.capBits;
  const mask = cap - 1;
  const siteOf = new Uint32Array(cap);
  const parentOf = new Uint32Array(cap);
  /** The call that was current when this one was entered; restored on exit. */
  const prevOf = new Uint32Array(cap);
  /** The async context value replaced by `enterWith`; restored on exit. */
  const storeOf = new Uint32Array(cap);
  const rootOf = new Uint32Array(cap);
  /** On a root's slot: calls of that trace not finished yet. */
  const pendingOf = new Int32Array(cap);
  const t0Of = new Float64Array(cap);
  const t1Of = new Float64Array(cap);
  const flagsOf = new Uint8Array(cap);
  const argsOf: unknown[] = new Array(cap).fill(undefined);
  const valOf: unknown[] = new Array(cap).fill(undefined);

  const context = new AsyncLocalStorage<number>();
  const snapshotAtCall = config.snapshot === "call";
  const contextEvery = config.syncContext === "every";
  const contextRoot = config.syncContext === "root";

  let seq = 0;
  /** Innermost call on the live sync stack, or 0 after an await or in an event-loop callback. */
  let cur = 0;
  let inbound: InboundHandle | null = null;
  let inRecorder = false;
  const flushedRoots = new Set<number>();
  const edgesOf = new Map<number, Edge[]>();
  const rootInfo = new Map<number, RootInfo>();

  const guarded = <T>(f: () => T): T => {
    inRecorder = true;
    try {
      return f();
    } finally {
      inRecorder = false;
    }
  };
  const snap = (v: unknown): unknown => (snapshotAtCall ? guarded(() => preview(v)) : v);
  const currentCall = (): number => cur || context.getStore() || 0;

  function enter(site: number, args: unknown): number {
    if (inRecorder) return 0;
    const parent = inbound && !inbound.root ? 0 : cur || context.getStore() || 0;
    const id = ++seq;
    const s = id & mask;
    if (flagsOf[s] !== 0 && !(flagsOf[s]! & DONE)) stats.overwritten++;
    siteOf[s] = site;
    parentOf[s] = parent;
    prevOf[s] = cur;
    t0Of[s] = now();
    t1Of[s] = 0;
    flagsOf[s] = 0;
    argsOf[s] = snap(args);
    valOf[s] = undefined;
    let root: number;
    if (parent) {
      root = rootOf[parent & mask]!;
      if (flushedRoots.has(root)) stats.late++;
    } else {
      root = id;
      pendingOf[s] = 0;
      stats.roots++;
      rootInfo.set(id, { wall: Date.now(), inbound: inbound?.info });
      if (inbound) inbound.root = id;
    }
    rootOf[s] = root;
    pendingOf[root & mask]!++;
    cur = id;
    return id;
  }

  function done(id: number): void {
    const s = id & mask;
    t1Of[s] = now();
    flagsOf[s]! |= DONE;
    const root = rootOf[s]!;
    if (--pendingOf[root & mask]! > 0 || flushedRoots.has(root)) return;
    const info = rootInfo.get(root);
    if (!info) return;
    clearTimeout(info.timer);
    info.timer = setTimeout(() => {
      if (pendingOf[root & mask] === 0 && !flushedRoots.has(root)) flush(root);
    }, config.quietMs);
    info.timer.unref();
  }

  const api: TraceApi = {
    en(site, args) {
      const id = enter(site, args);
      if (id && (contextEvery || (contextRoot && prevOf[id & mask] === 0))) {
        flagsOf[id & mask]! |= SET_CONTEXT;
        storeOf[id & mask] = context.getStore() ?? 0;
        context.enterWith(id);
      }
      return id;
    },
    rv(id, value) {
      if (id) valOf[id & mask] = snap(value);
      return value;
    },
    th(id, error) {
      if (!id) return;
      flagsOf[id & mask]! |= THREW;
      valOf[id & mask] = snap(error);
    },
    ex(id) {
      if (!id) return;
      const s = id & mask;
      cur = prevOf[s]!;
      if (flagsOf[s]! & SET_CONTEXT) context.enterWith(storeOf[s]!);
      done(id);
    },
    ea(id) {
      if (id) done(id);
    },
    ca(site, args, body) {
      const id = enter(site, args);
      if (!id) return body(0);
      const s = id & mask;
      flagsOf[s]! |= ASYNC;
      try {
        return context.run(id, body, id);
      } finally {
        cur = prevOf[s]!;
      }
    },
  };

  const text = (v: unknown): string => (snapshotAtCall && typeof v === "string" ? v : preview(v));

  function build(root: number): TraceRecord | null {
    const info = rootInfo.get(root);
    if (!info) return null;
    rootInfo.delete(root);
    clearTimeout(info.timer);
    const base = t0Of[root & mask]!;
    const end = now();
    const nodes = new Map<number, TraceNode>();
    for (let id = root; id <= seq; id++) {
      const s = id & mask;
      if (rootOf[s] !== root) continue;
      const parentId = parentOf[s]!;
      const parent = id === root ? undefined : nodes.get(parentId);
      if (id !== root && !parent) continue;
      const flags = flagsOf[s]!;
      const node: TraceNode = {
        fn: sites[siteOf[s]!]!,
        t: ms(t0Of[s]! - base),
        dur: ms((flags & DONE ? t1Of[s]! : end) - t0Of[s]!),
        ...(flags & ASYNC ? { async: true as const } : {}),
        args: text(argsOf[s]),
        ...(flags & THREW ? { err: text(valOf[s]) } : { ret: text(valOf[s]) }),
        ...(flags & DONE ? {} : { open: true as const }),
        children: [],
      };
      const edges = edgesOf.get(id);
      if (edges) {
        node.edges = edges.map((e) => ({
          ...e,
          t0: ms(e.t0 - base),
          ...(e.tHeaders !== undefined ? { tHeaders: ms(e.tHeaders - base) } : {}),
          ...(e.tEnd !== undefined ? { tEnd: ms(e.tEnd - base) } : {}),
        }));
        edgesOf.delete(id);
      }
      if (parent) {
        const ps = parentId & mask;
        if (flagsOf[ps]! & DONE && t0Of[s]! >= t1Of[ps]!) node.late = true;
        parent.children.push(node);
      }
      nodes.set(id, node);
      argsOf[s] = undefined;
      valOf[s] = undefined;
    }
    const tree = nodes.get(root);
    if (!tree) return null;
    return { wall: new Date(info.wall).toISOString(), inbound: info.inbound, status: info.status, calls: nodes.size, tree };
  }

  function flush(root: number): void {
    const start = now();
    flushedRoots.add(root);
    const line = guarded(() => {
      const record = build(root);
      return record ? JSON.stringify(record) : null;
    });
    if (line === null) return;
    emit(line);
    stats.flushMsMax = Math.max(stats.flushMsMax, ms(now() - start));
  }

  return {
    api,
    addEdge(edge) {
      const call = currentCall();
      if (!call) {
        stats.orphanEdges++;
        return;
      }
      const list = edgesOf.get(call);
      if (list) list.push(edge);
      else edgesOf.set(call, [edge]);
    },
    beginInbound(info) {
      const handle: InboundHandle = { info };
      inbound = handle;
      queueMicrotask(() => {
        if (inbound === handle) inbound = null;
      });
      return handle;
    },
    setStatus(handle, status) {
      const info = handle.root ? rootInfo.get(handle.root) : undefined;
      if (info) info.status = status;
    },
    flushAll() {
      for (const root of [...rootInfo.keys()]) flush(root);
    },
    callCount: () => seq,
  };
}
