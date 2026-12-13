import { AsyncLocalStorage } from "node:async_hooks";
import type { Config } from "./config.ts";
import type { DetailRule } from "./control.ts";
import { preview, previewFull } from "./preview.ts";
import { siteMatches, type Edge, type Hidden, type Inbound, type Site, type TraceNode, type TraceRecord, type TraceStats } from "./types.ts";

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
  /** The response has finished: calls that start later are not part of the request. */
  done?: true;
  /** The root counts as running until the response finishes, so the trace is not written before then. */
  held?: true;
  /** The root stands for the request itself (see `requestSite`), not for a call. */
  standIn?: true;
  timer?: NodeJS.Timeout;
}

export interface Runtime {
  api: TraceApi;
  /** Attaches an outgoing request to the current call. Times on `edge` are absolute until the trace is written. */
  addEdge(edge: Edge): void;
  /** The next root call started in this tick belongs to this request. */
  beginInbound(info: Inbound): InboundHandle;
  /** The response finished, or its connection closed: the request's trace can be written once its calls are done. */
  endInbound(handle: InboundHandle, status: number | undefined): void;
  /** Writes every trace not written yet, finished or not. For process exit. */
  flushAll(): void;
  callCount(): number;
}

const ASYNC = 1;
const THREW = 2;
const DONE = 4;
const SET_CONTEXT = 8;
const HAS_EDGE = 16;
/** Set while a trace is written: this call, or one under it, is written out in full. */
const KEEP = 32;
/** Set while a trace is written: `hiddenOf` holds a count for this call. */
const HAS_HIDDEN = 64;
/** Set while a trace is written: a detail rule asked for this call in full. */
const FORCE = 128;

interface RootInfo {
  wall: number;
  inbound?: Inbound;
  status?: number;
  timer?: NodeJS.Timeout;
}

/** Startup ends when no top-level call has started for this long, or when the first request arrives. */
const STARTUP_QUIET_MS = 1000;
/** A response still open after this long (a stream) no longer holds its trace back. */
const HOLD_MS = 10_000;

const now = (): number => performance.now();
const ms = (n: number): number => +n.toFixed(2);

/**
 * Per-call state lives in columns indexed by call id (a ring of 2^capBits slots): no object,
 * array or closure is allocated per call. Objects are built only when a trace is written, and
 * only for the calls that are kept.
 */
export function createRuntime(
  config: Config,
  sites: readonly Site[],
  stats: TraceStats,
  emit: (line: string) => void,
  /** Asked once per trace as it is written: a rule from `pinpoint detail` that applies to it, if any. */
  ruleFor: (inbound: Inbound | undefined, calls: (fn: string) => boolean) => DetailRule | undefined = () => undefined,
  /**
   * Index in `sites` of the entry that stands for process startup. While startup lasts, calls
   * with no caller (module top-level code, mostly) are gathered under one root with this site,
   * so they are written as a single trace. Omit to give each such call its own trace.
   */
  startupSite = -1,
  /**
   * Index in `sites` of the entry that stands for a request. Some frameworks (Next.js) start the
   * app's code for one request in several places, none of them inside another and none in the
   * tick the request arrived. Those calls are gathered under one root with this site. Omit to
   * give each its own trace.
   */
  requestSite = -1,
): Runtime {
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
  /** The call entered just before this one in the same trace. Walking it from a root's tail visits only that trace. */
  const prevInTraceOf = new Uint32Array(cap);
  /** On a root's slot: the newest call of that trace. */
  const tailOf = new Uint32Array(cap);
  /** Write-out scratch, valid when HAS_HIDDEN is set: how many calls under this one are not kept. */
  const hiddenOf = new Uint32Array(cap);
  const argsOf: unknown[] = new Array(cap).fill(undefined);
  const valOf: unknown[] = new Array(cap).fill(undefined);

  const context = new AsyncLocalStorage<number>();
  /** The request being handled, for code that runs after the tick it arrived in. */
  const requestContext = new AsyncLocalStorage<InboundHandle>();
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

  let startupOpen = startupSite >= 0;
  let startupRoot = 0;
  /** When the newest call directly under the startup root began. */
  let startupLast = 0;
  let startupTimer: NodeJS.Timeout | undefined;

  function openStartup(): number {
    const id = ++seq;
    const s = id & mask;
    siteOf[s] = startupSite;
    parentOf[s] = 0;
    prevOf[s] = 0;
    t0Of[s] = startupLast = now();
    t1Of[s] = 0;
    flagsOf[s] = 0;
    argsOf[s] = snap([]);
    valOf[s] = undefined;
    prevInTraceOf[s] = 0;
    rootOf[s] = id;
    tailOf[s] = id;
    // The root itself counts as running until startup ends.
    pendingOf[s] = 1;
    stats.roots++;
    rootInfo.set(id, { wall: Date.now() });
    startupTimer = setTimeout(checkStartup, STARTUP_QUIET_MS).unref();
    return id;
  }

  /** Opens a root that stands for `request` and lasts until its response finishes. */
  function openRequest(request: InboundHandle): number {
    const id = ++seq;
    const s = id & mask;
    siteOf[s] = requestSite;
    parentOf[s] = 0;
    prevOf[s] = 0;
    t0Of[s] = now();
    t1Of[s] = 0;
    flagsOf[s] = 0;
    argsOf[s] = snap([]);
    valOf[s] = undefined;
    prevInTraceOf[s] = 0;
    rootOf[s] = id;
    tailOf[s] = id;
    pendingOf[s] = 1;
    stats.roots++;
    rootInfo.set(id, { wall: Date.now(), inbound: request.info });
    request.root = id;
    request.standIn = true;
    hold(request);
    return id;
  }

  function hold(request: InboundHandle): void {
    request.held = true;
    request.timer = setTimeout(() => letGo(request), HOLD_MS).unref();
  }

  /** Stops `request` holding its trace back. */
  function letGo(request: InboundHandle): void {
    clearTimeout(request.timer);
    if (!request.held) return;
    request.held = undefined;
    const root = request.root!;
    if (flushedRoots.has(root) || seq - root >= cap) return;
    if (request.standIn) done(root);
    else settle(root);
  }

  function checkStartup(): void {
    const idle = now() - startupLast;
    if (idle >= STARTUP_QUIET_MS) closeStartup();
    else startupTimer = setTimeout(checkStartup, STARTUP_QUIET_MS - idle).unref();
  }

  function closeStartup(): void {
    if (!startupOpen) return;
    startupOpen = false;
    clearTimeout(startupTimer);
    if (!startupRoot) return;
    done(startupRoot);
    // The root ends when its last top-level call began, not after the quiet wait that detected it.
    t1Of[startupRoot & mask] = startupLast;
  }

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
    let parent = inbound && !inbound.root ? 0 : cur || context.getStore() || 0;
    if (parent) {
      // A timer, cron tick or event listener carries the async context of the code that set it
      // up. When that code's trace is already written (or its slot has been reused), the call
      // is the start of new work and gets a trace of its own.
      if (seq - parent >= cap) parent = 0;
      else if (flushedRoots.has(rootOf[parent & mask]!)) {
        parent = 0;
        stats.late++;
      }
    }
    if (!parent && !inbound) {
      // Code the framework started later in a request, outside any recorded call.
      const request = requestContext.getStore();
      if (request && !request.done) {
        if (request.root && !flushedRoots.has(request.root) && seq - request.root < cap) parent = request.root;
        else if (requestSite >= 0) parent = openRequest(request);
      }
    }
    if (startupOpen && !parent) {
      parent = startupRoot ||= openStartup();
      startupLast = now();
    }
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
      prevInTraceOf[s] = tailOf[root & mask]!;
    } else {
      root = id;
      pendingOf[s] = 0;
      prevInTraceOf[s] = 0;
      stats.roots++;
      rootInfo.set(id, { wall: Date.now(), inbound: inbound?.info });
      if (inbound) {
        inbound.root = id;
        if (!inbound.held) {
          pendingOf[s] = 1;
          hold(inbound);
        }
      }
    }
    rootOf[s] = root;
    tailOf[root & mask] = id;
    pendingOf[root & mask]!++;
    cur = id;
    return id;
  }

  function done(id: number): void {
    const s = id & mask;
    t1Of[s] = now();
    flagsOf[s]! |= DONE;
    settle(rootOf[s]!);
  }

  /** One thing fewer is running in `root`'s trace. When nothing is, it is written after a quiet wait. */
  function settle(root: number): void {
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

  /** Clears args and values for ids lo..hi inclusive, so the app's objects can be collected. */
  function release(lo: number, hi: number): void {
    const from = lo & mask;
    const to = hi & mask;
    if (to < from) {
      argsOf.fill(undefined, from);
      valOf.fill(undefined, from);
      argsOf.fill(undefined, 0, to + 1);
      valOf.fill(undefined, 0, to + 1);
    } else {
      argsOf.fill(undefined, from, to + 1);
      valOf.fill(undefined, from, to + 1);
    }
  }

  function addHidden(slot: number, calls: number): void {
    if (flagsOf[slot]! & HAS_HIDDEN) hiddenOf[slot]! += calls;
    else {
      flagsOf[slot]! |= HAS_HIDDEN;
      hiddenOf[slot] = calls;
    }
  }

  /** Set while a trace is written: store full values without closing long-lived objects. */
  let openAll = false;

  /** Calls at least this long are kept. With detail "full" no duration is below it, so every call is kept. */
  const defaultKeepMs = config.detail === "full" ? -Infinity : config.minMs;

  function sitesNamed(fn: string): Set<number> {
    const wanted = new Set<number>();
    sites.forEach((site, i) => {
      if (siteMatches(site, fn)) wanted.add(i);
    });
    return wanted;
  }

  /** Whether the trace has a call to a function named `fn`. Only runs when a detail rule names a function. */
  function callsNamed(root: number, fn: string): boolean {
    const wanted = sitesNamed(fn);
    if (!wanted.size) return false;
    for (let id = tailOf[root & mask]!; id !== 0; id = prevInTraceOf[id & mask]!) if (wanted.has(siteOf[id & mask]!)) return true;
    return false;
  }

  /** Marks every call of the trace that is under a function named `fn` (a name or `file:line`). Only runs for a detail rule. */
  function forceUnder(root: number, fn: string): void {
    const wanted = sitesNamed(fn);
    if (!wanted.size) return;
    const ids: number[] = [];
    for (let id = tailOf[root & mask]!; id !== 0; id = prevInTraceOf[id & mask]!) ids.push(id);
    for (let i = ids.length - 1; i >= 0; i--) {
      const s = ids[i]! & mask;
      if (wanted.has(siteOf[s]!) || (ids[i] !== root && flagsOf[parentOf[s]! & mask]! & FORCE)) flagsOf[s]! |= FORCE;
    }
  }
  // A run is consecutive hidden calls with the same parent and function. Eight entries per run:
  // parent, site, calls, ms, then args and value of its oldest and of its newest call.
  const RUN = 8;

  /** Builds the node for a kept call and marks its parent as kept. Cold path, kept out of `scan`. */
  function keep(id: number, root: number, base: number, end: number, nodes: Map<number, TraceNode>): void {
    const s = id & mask;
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
    if (flags & HAS_EDGE) {
      node.edges = edgesOf.get(id)?.map((e) => ({
        ...e,
        t0: ms(e.t0 - base),
        ...(e.tHeaders !== undefined ? { tHeaders: ms(e.tHeaders - base) } : {}),
        ...(e.tEnd !== undefined ? { tEnd: ms(e.tEnd - base) } : {}),
      }));
      edgesOf.delete(id);
    }
    if (flags & HAS_HIDDEN) node.hiddenCalls = hiddenOf[s]!;
    if (!snapshotAtCall) {
      // Under a detail rule everything is opened, long-lived objects included.
      const trace = openAll ? undefined : root;
      const args = previewFull(argsOf[s], trace);
      const out = previewFull(valOf[s], trace);
      const full: NonNullable<TraceNode["full"]> = {};
      if (args !== node.args) full.args = args;
      if (out !== (node.err ?? node.ret)) full.out = out;
      if (full.args !== undefined || full.out !== undefined) node.full = full;
    }
    if (id !== root) {
      const ps = parentOf[s]! & mask;
      // The startup root is not a call that returned, so nothing under it is late.
      if (parentOf[s] !== startupRoot && flagsOf[ps]! & DONE && t0Of[s]! >= t1Of[ps]!) node.late = true;
      flagsOf[ps]! |= KEEP;
    }
    nodes.set(id, node);
  }

  /**
   * One walk over the trace's calls, newest to oldest. A child's id is always higher than its
   * parent's, so when a call is visited everything under it already has been: whether anything
   * below it is kept is on its flags, and its hidden calls are counted.
   *
   * Kept calls become nodes (in `keep`). Hidden calls only add to a run; nothing is allocated for
   * them. This loop is the whole per-call cost of writing a trace. Everything happens inside it,
   * the root included: V8 optimizes the function while the loop is running, and code after the
   * loop made it throw that work away on every trace. Returns the number of calls visited.
   */
  function scan(root: number, keepMs: number, base: number, end: number, nodes: Map<number, TraceNode>, runs: unknown[]): number {
    let calls = 0;
    let runParent = 0;
    let runSite = 0;
    let runCalls = 0;
    let runMs = 0;
    let runOldest = 0;
    let newestArgs: unknown;
    let newestVal: unknown;
    let hi = tailOf[root & mask]!;
    let lo = hi;

    for (let id = hi; id !== 0; ) {
      const s = id & mask;
      if (id === runParent && runCalls) {
        // The open run is this call's own children: count them on it before its flags are read.
        addHidden(s, runCalls);
        runs.push(runParent, runSite, runCalls, runMs, argsOf[runOldest & mask], valOf[runOldest & mask], newestArgs, newestVal);
        runCalls = 0;
      }
      const flags = flagsOf[s]!;
      const dur = t1Of[s]! - t0Of[s]!;
      const parentId = parentOf[s]!;
      calls++;
      if ((flags & (KEEP | THREW | HAS_EDGE | DONE | FORCE)) === DONE && dur < keepMs && id !== root) {
        // Hidden. Calls hidden under it are counted on its parent; the runs recorded for it are dropped later.
        if (flags & HAS_HIDDEN) addHidden(parentId & mask, hiddenOf[s]!);
        const site = siteOf[s]!;
        if (parentId !== runParent || site !== runSite || !runCalls) {
          if (runCalls) {
            addHidden(runParent & mask, runCalls);
            runs.push(runParent, runSite, runCalls, runMs, argsOf[runOldest & mask], valOf[runOldest & mask], newestArgs, newestVal);
          }
          runParent = parentId;
          runSite = site;
          runCalls = 0;
          runMs = 0;
          newestArgs = argsOf[s];
          newestVal = valOf[s];
        }
        runCalls++;
        runMs += dur;
        runOldest = id;
      } else {
        if (runCalls) {
          addHidden(runParent & mask, runCalls);
          runs.push(runParent, runSite, runCalls, runMs, argsOf[runOldest & mask], valOf[runOldest & mask], newestArgs, newestVal);
          runCalls = 0;
        }
        keep(id, root, base, end, nodes);
      }
      // Release args and values one run of consecutive ids at a time.
      if (id !== lo - 1 && id !== hi) {
        release(lo, hi);
        hi = id;
      }
      lo = id;
      // The root is the oldest call and is always kept, so the last run is already closed here.
      if (id === root) release(lo, hi);
      id = prevInTraceOf[s]!;
    }
    return calls;
  }

  /**
   * What to call a trace: its first function, or when that is an unnamed callback (`setInterval→`)
   * that only calls one thing, the first named function under it.
   */
  function traceName(tree: TraceNode): string {
    let node = tree;
    while (node.fn.name.endsWith("→")) {
      const groups = node.hidden ?? [];
      if (node.children.length === 1 && !groups.length) node = node.children[0]!;
      else if (!node.children.length && groups.length === 1) return groups[0]!.fn.name;
      else break;
    }
    return node.fn.name.endsWith("→") ? tree.fn.name : node.fn.name;
  }

  function build(root: number): TraceRecord | null {
    const info = rootInfo.get(root);
    if (!info) return null;
    rootInfo.delete(root);
    clearTimeout(info.timer);
    if (seq - root >= cap) {
      // The ring wrapped: this trace's oldest slots now hold other calls.
      stats.overwritten++;
      return null;
    }
    const nodes = new Map<number, TraceNode>();
    const runs: unknown[] = [];
    const base = t0Of[root & mask]!;
    const end = now();
    const rule = ruleFor(info.inbound, (fn) => callsNamed(root, fn));
    let keepMs = defaultKeepMs;
    openAll = rule !== undefined || config.detail === "full";
    if (rule) {
      if (rule.minMs !== undefined) keepMs = rule.minMs;
      else if (rule.detail === "spine") keepMs = config.minMs;
      if (rule.fn) forceUnder(root, rule.fn);
      else if (rule.detail === "full") keepMs = -Infinity;
    }
    const calls = scan(root, keepMs, base, end, nodes, runs);

    // Nodes were made newest first, so linking them in reverse puts children in call order.
    const tree = nodes.get(root)!;
    const kept = [...nodes];
    for (let i = kept.length - 1; i >= 0; i--) {
      const [id, node] = kept[i]!;
      if (id !== root) nodes.get(parentOf[id & mask]!)!.children.push(node);
    }
    // Runs, oldest first: attach those whose parent was kept, merging by function.
    const groups = new Map<TraceNode, Map<number, Hidden>>();
    for (let i = runs.length - RUN; i >= 0; i -= RUN) {
      const node = nodes.get(runs[i] as number);
      if (!node) continue;
      const site = runs[i + 1] as number;
      const count = runs[i + 2] as number;
      const total = runs[i + 3] as number;
      let bySite = groups.get(node);
      if (!bySite) groups.set(node, (bySite = new Map()));
      const group = bySite.get(site);
      const newest = { args: text(runs[i + 6]), ret: text(runs[i + 7]) };
      if (group) {
        group.calls += count;
        group.ms += total;
        group.last = newest;
      } else {
        const first = { args: text(runs[i + 4]), ret: text(runs[i + 5]) };
        const hidden: Hidden = { fn: sites[site]!, calls: count, ms: total, first, ...(count > 1 ? { last: newest } : {}) };
        bySite.set(site, hidden);
        (node.hidden ??= []).push(hidden);
      }
    }
    for (const bySite of groups.values()) for (const group of bySite.values()) group.ms = ms(group.ms);
    let last = 0;
    let cut = 0;
    for (const node of nodes.values()) {
      last = Math.max(last, node.t + node.dur);
      for (const e of node.edges ?? []) cut += (e.reqBody?.endsWith("…") ? 1 : 0) + (e.resBody?.endsWith("…") ? 1 : 0);
    }
    const detail = rule ? (rule.fn ? `full:${rule.fn}` : keepMs === -Infinity ? "full" : `min:${keepMs}ms`) : undefined;
    return {
      wall: new Date(info.wall).toISOString(),
      ...(config.app ? { app: config.app } : {}),
      ...(root === startupRoot ? { startup: true as const } : {}),
      inbound: info.inbound,
      status: info.status,
      calls,
      kept: nodes.size,
      detail,
      ms: ms(last),
      ...(cut ? { cut } : {}),
      name: traceName(tree),
      tree,
    };
  }

  function flush(root: number): void {
    const start = now();
    flushedRoots.add(root);
    const line = guarded(() => {
      const record = build(root);
      return record ? JSON.stringify(record) : null;
    });
    if (line === null) return;
    stats.flushMsMax = Math.max(stats.flushMsMax, ms(now() - start));
    emit(line);
  }

  return {
    api,
    addEdge(edge) {
      const call = currentCall();
      if (!call) {
        stats.orphanEdges++;
        return;
      }
      flagsOf[call & mask]! |= HAS_EDGE;
      const list = edgesOf.get(call);
      if (list) list.push(edge);
      else edgesOf.set(call, [edge]);
    },
    beginInbound(info) {
      closeStartup();
      const handle: InboundHandle = { info };
      inbound = handle;
      requestContext.enterWith(handle);
      queueMicrotask(() => {
        if (inbound === handle) inbound = null;
      });
      return handle;
    },
    endInbound(handle, status) {
      if (handle.done) return;
      handle.done = true;
      const info = handle.root ? rootInfo.get(handle.root) : undefined;
      if (info && status !== undefined) info.status = status;
      letGo(handle);
    },
    flushAll() {
      closeStartup();
      for (const root of [...rootInfo.keys()]) flush(root);
    },
    callCount: () => seq,
  };
}
