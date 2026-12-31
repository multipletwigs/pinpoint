import { AsyncLocalStorage } from "node:async_hooks";
import type { Config } from "./config.ts";
import type { DetailRule } from "./control.ts";
import { preview, previewFull, type FirstShown } from "./preview.ts";
import { siteMatches, type Edge, type Hidden, type Inbound, type Inside, type Site, type TraceNode, type TraceRecord, type TraceStats } from "./types.ts";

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
  /** Generator body started (on its first `next()`). */
  gn(site: number, args: unknown): number;
  /** The generator is about to yield `value`: whatever is driving it runs next. */
  su<T>(id: number, value?: T): T;
  /** The generator is about to `yield*` to `iterable`. Returns what to delegate to. */
  sd<T>(id: number, iterable: T): T;
  /** The generator got control back with `value`. */
  re<T>(id: number, value: T): T;
  /** Generator body left: it returned, threw, or was closed while suspended. */
  gx(id: number): void;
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
/** A generator whose body is executing (as opposed to suspended at a yield). */
const RUNNING = 256;
const GEN = 512;
/** A generator that will never be resumed: what was driving it moved on without finishing it. */
const DROPPED = 1024;
/** A generator carrying on in a new trace, after the one it started in was written. */
const RESUMED = 2048;
/** A generator that an Effect fiber drives directly, with nothing of the app on the stack. */
const FIBER_RUN = 4096;
/** On a root: nothing new joins this trace (startup has ended, or the response has finished). */
const ROOT_CLOSED = 8192;
/** On a root: a fiber's loop ran inside this trace and its work went to the fiber's own trace. */
const FERRY = 16384;
/** On a root: this trace has already been flushed (replaces an unbounded Set). */
const FLUSHED = 32768;

interface RootInfo {
  wall: number;
  inbound?: Inbound;
  status?: number;
  timer?: NodeJS.Timeout;
  /** When the trace last went quiet (nothing running in it). */
  quietAt?: number;
}

/** Startup ends when no top-level call has started for this long, or when the first request arrives. */
const STARTUP_QUIET_MS = 1000;
/**
 * Startup also ends this long after the recorder loaded, however busy the process still is and
 * whether or not it has called anything yet. Otherwise a worker whose timer fires more often than
 * the quiet wait would never leave it, and the first tick of a slow timer would count as startup.
 */
const STARTUP_MAX_MS = 5000;
/** A response still open after this long (a stream) no longer holds its trace back. */
const HOLD_MS = 10_000;
/**
 * A trace in which only suspended generators are left is written after this long with nothing
 * running. Longer than the usual quiet wait, because a generator is often waiting for I/O; not
 * forever, because a generator nobody resumes (Effect drops one when a failure passes through it)
 * and a loop that sleeps between rounds must not keep a trace open.
 */
const GEN_IDLE_MS = 1000;
/**
 * A trace this old takes nothing more under a suspended generator once nothing in it is running.
 * Without it, a loop that sleeps for less than the idle wait would keep one trace open for good.
 */
const TRACE_MAX_MS = 5000;
/** How many generators that carried on in a later trace are followed at once. */
const ALIAS_MAX = 8192;
/** How many generators left open in written traces are remembered, so they can carry on in a new trace. */
const OPEN_GENS_MAX = 4096;
/** Where Effect (4.x) keeps the fiber that is running right now. */
const EFFECT_FIBER = "~effect/Fiber/currentFiber";
const globals = globalThis as Record<string, unknown>;

/** The Effect fiber running this code, if any. Only read, and only plain fields of it. */
const fiberNow = (): object | undefined => {
  const fiber = globals[EFFECT_FIBER];
  return typeof fiber === "object" && fiber !== null ? fiber : undefined;
};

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
  /** Asked once per trace as it is written: a rule from `pinpoint detail` that applies to it, if any, or `"paused"` when this app's traces are not to be written (`pinpoint pause`). */
  ruleFor: (inbound: Inbound | undefined, calls: (fn: string) => boolean) => DetailRule | "paused" | undefined = () => undefined,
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
  /**
   * Index in `sites` of the entry that stands for an Effect fiber. A fiber runs the app's
   * callbacks (`Effect.map`, a stream's stages) one by one from its own loop, none inside another.
   * Those with no generator around them are gathered under one root with this site per burst of
   * the fiber's work. Omit to give each its own trace.
   */
  fiberSite = -1,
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
  const flagsOf = new Uint16Array(cap);
  /** On a root's slot: generators of that trace suspended at a yield. They do not count in `pendingOf`. */
  const suspOf = new Int32Array(cap);
  /** On a generator's slot: the generator that was innermost on its fiber before it. */
  const fiberPrevOf = new Uint32Array(cap);
  /** On a generator's slot: how deep its fiber's stack was when it started, so where its own frame sits. */
  const depthOf = new Uint32Array(cap);
  /** On a generator's slot: the id its body holds. Differs from the slot's own id on a call that stands in for it. */
  const heldOf = new Uint32Array(cap);
  /** On a stand-in's slot: how long the generator had been suspended when it carried on. */
  const waitOf = new Float32Array(cap);
  /** The id of the fiber that was running when the call was entered, or 0. */
  const fiberIdOf = new Uint32Array(cap);
  /**
   * Fibers that generators ran on lately, newest last. A fiber forked to start at once runs inside
   * its forker's loop and has no link back to it: the forker is the one of these still running.
   */
  const recentFibers: object[] = [];
  /**
   * The innermost generator of each Effect fiber. Effect runs a generator's callbacks and the
   * generators it yields from its own loop, with nothing of the app on the stack: this is what
   * puts them under the generator they belong to.
   */
  const fiberTop = new WeakMap<object, number>();
  /** The open root that stands for each fiber (see `fiberSite`). */
  const fiberRoots = new WeakMap<object, number>();
  /** A generator's id (the one its body holds) to the call that now stands for it, once it has carried on in a new trace. */
  const aliasOf = new Map<number, number>();
  /** Generators left open in written traces, to their site: enough to carry on after the ring has reused their slot. */
  const openGens = new Map<number, number>();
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
  /** The time when it was last read for a call. Close enough for a cap measured in seconds, and free. */
  let clock = now();
  /** Innermost call on the live sync stack, or 0 after an await or in an event-loop callback. */
  let cur = 0;
  let inbound: InboundHandle | null = null;
  let inRecorder = false;
  const edgesOf = new Map<number, Edge[]>();
  const firstShown: FirstShown = new WeakMap();
  const rootInfo = new Map<number, RootInfo>();
  const isFlushed = (root: number): boolean => seq - root >= cap || (flagsOf[root & mask]! & FLUSHED) !== 0;

  let startupOpen = startupSite >= 0;
  const loaded = now();
  let startupRoot = 0;
  /** When the newest call directly under the startup root began. */
  let startupLast = 0;
  /** When something in the startup trace last ended. */
  let startupEnd = 0;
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
    suspOf[s] = 0;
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
    suspOf[s] = 0;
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
    if (isFlushed(root)) return;
    if (request.standIn) done(root);
    else settle(root);
  }

  function checkStartup(): void {
    const idle = now() - startupLast;
    if (idle >= STARTUP_QUIET_MS || now() - loaded >= STARTUP_MAX_MS) closeStartup();
    else startupTimer = setTimeout(checkStartup, STARTUP_QUIET_MS - idle).unref();
  }

  function closeStartup(): void {
    if (!startupOpen) return;
    startupOpen = false;
    clearTimeout(startupTimer);
    if (!startupRoot) return;
    flagsOf[startupRoot & mask]! |= ROOT_CLOSED;
    // Closing the root is not something that ended: it only follows the quiet wait. See `build`.
    const ended = startupEnd;
    done(startupRoot);
    startupEnd = ended;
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
  /** Set once a generator has started on an Effect fiber. Until then no call looks for one. */
  let fibersSeen = false;

  /** The id of the fiber running as the call being entered starts, or 0. */
  let fiberIdNow = 0;

  /**
   * The call that whatever runs now belongs to. Usually the innermost one on the stack. When a
   * fiber's loop started inside that one (it called `Effect.runPromise`, or it is the handler of
   * the reply the fiber was waiting for), the fiber's suspended generator is further in than it.
   */
  const currentCall = (): number => {
    if (!fibersSeen) return cur || context.getStore() || 0;
    const inFiber = fiberCall();
    if (!cur) return inFiber || context.getStore() || 0;
    if (!inFiber || inFiber === cur || flagsOf[inFiber & mask]! & RUNNING) return cur;
    const fiber = fiberNow();
    if (fiberIdOf[cur & mask] === (fiber ? fiberId(fiber) : 0)) return cur;
    // Not when the call on the stack is itself under that generator: then it is the one further in.
    for (let at = parentOf[cur & mask]!, hops = 0; at !== 0 && hops < 16 && seq - at < cap; at = parentOf[at & mask]!, hops++) if (at === inFiber) return cur;
    const carrier = rootOf[cur & mask]!;
    if (carrier !== rootOf[inFiber & mask]) flagsOf[carrier & mask]! |= FERRY;
    return inFiber;
  };

  /** Marks a suspended generator as one that will not be resumed. */
  function drop(id: number): void {
    const s = id & mask;
    flagsOf[s]! |= DONE | DROPPED;
    t1Of[s] = now();
    suspOf[rootOf[s]! & mask]!--;
  }

  /**
   * The innermost generator of `fiber` that is still alive. A suspended generator's frame sits at
   * a known depth of its fiber's stack; when the stack is shorter than that, a failure or an
   * interruption has unwound past it and it will never be resumed.
   */
  /** The fiber's own number plus one, so that 0 can mean none. */
  const fiberId = (fiber: object): number => {
    const id = (fiber as { id?: unknown }).id;
    return typeof id === "number" ? (id + 1) >>> 0 : 0;
  };

  function noteFiber(fiber: object): void {
    const last = recentFibers.length - 1;
    if (recentFibers[last] === fiber) return;
    const at = recentFibers.indexOf(fiber);
    if (at >= 0) recentFibers.splice(at, 1);
    else if (last >= 15) recentFibers.shift();
    recentFibers.push(fiber);
  }

  function topOf(fiber: object): number {
    const stack = (fiber as { _stack?: unknown })._stack;
    const own = fiberId(fiber);
    const depth = own && Array.isArray(stack) ? stack.length : -1;
    for (let id = fiberTop.get(fiber) ?? 0, hops = 0; id !== 0 && hops < 64; hops++) {
      if (seq - id >= cap) return 0;
      const s = id & mask;
      const flags = flagsOf[s]!;
      if (!(flags & GEN)) return 0;
      if (!(flags & DONE)) {
        if (flags & RUNNING || depth < 0 || fiberIdOf[s] !== own || depth > depthOf[s]!) return id;
        drop(id);
      }
      id = fiberPrevOf[s]!;
    }
    return 0;
  }

  /** The generator the running Effect fiber is inside, or the one its nearest ancestor fiber is inside. */
  function fiberCall(): number {
    const running = fiberNow();
    if (!running) return 0;
    let fiber: object | undefined = running;
    for (let hops = 0; fiber !== undefined && hops < 8; hops++) {
      const id = topOf(fiber);
      if (id) return id;
      const parent: unknown = (fiber as { _parent?: unknown })._parent;
      fiber = typeof parent === "object" && parent !== null ? parent : undefined;
    }
    // A fiber forked to start at once has no link back to its forker, which is still running its
    // loop around this one.
    for (let i = recentFibers.length - 1; i >= 0; i--) {
      const other = recentFibers[i]!;
      if (other === running || (other as { _running?: unknown })._running !== true) continue;
      const id = topOf(other);
      if (!id) continue;
      // Keep the forker in the list however many fibers it forks.
      noteFiber(other);
      return id;
    }
    return 0;
  }

  /**
   * Makes `id` the innermost generator of the running fiber. Generators that were above it there
   * and are still suspended were dropped: control came back below them without finishing them.
   */
  function claimFiber(id: number): void {
    const fiber = fiberNow();
    if (!fiber) return;
    noteFiber(fiber);
    const s = id & mask;
    const top = fiberTop.get(fiber) ?? 0;
    if (top === id) return;
    const own = fiberId(fiber);
    let at = top;
    for (let hops = 0; at !== 0 && at !== id && hops < 64 && seq - at < cap; hops++) at = fiberPrevOf[at & mask]!;
    if (at === id) {
      for (at = top; at !== id; at = fiberPrevOf[at & mask]!) if ((flagsOf[at & mask]! & (GEN | DONE | RUNNING)) === GEN && fiberIdOf[at & mask] === own) drop(at);
    } else fiberPrevOf[s] = top;
    fiberTop.set(fiber, id);
  }

  /** The call that stands for the generator whose body holds `id`. */
  const standIn = (id: number): number => (aliasOf.size ? (aliasOf.get(id) ?? id) : id);

  /** Whether `root`'s trace takes no more work under its suspended generators. */
  const isOver = (root: number): boolean => {
    const r = root & mask;
    if (isFlushed(root)) return true;
    // A call of that trace is running right now, on the stack: the trace is plainly not over.
    if (cur !== 0 && rootOf[cur & mask] === root) return false;
    return (flagsOf[r]! & ROOT_CLOSED) !== 0 || (pendingOf[r] === 0 && clock - t0Of[r]! > TRACE_MAX_MS);
  };

  /** A generator that is suspended and can take calls: not finished, and in a trace that is not over. */
  const takesCalls = (id: number): boolean => seq - id < cap && (flagsOf[id & mask]! & (GEN | DONE)) === GEN && !isOver(rootOf[id & mask]!);

  /** Opens a suspended call under `parent` that stands, from here on, for the generator whose body holds `held`. */
  function openStandIn(site: number, parent: number, held: number, from: number): number {
    const next = open(site, [], parent, false);
    const s = next & mask;
    flagsOf[s]! |= GEN | RESUMED;
    heldOf[s] = held;
    waitOf[s] = 0;
    t1Of[s] = t0Of[s]!;
    fiberPrevOf[s] = parent && flagsOf[parent & mask]! & GEN ? parent : 0;
    fiberIdOf[s] = from ? fiberIdOf[from & mask]! : 0;
    depthOf[s] = from ? depthOf[from & mask]! : 0;
    const root = rootOf[s]! & mask;
    pendingOf[root]!--;
    suspOf[root]!++;
    if (aliasOf.size >= ALIAS_MAX && !aliasOf.has(held)) aliasOf.delete(aliasOf.keys().next().value!);
    aliasOf.set(held, next);
    return next;
  }

  /**
   * For a suspended generator whose trace is over: the call that stands for it in a trace that is
   * not. The suspended generators it is inside come along, outermost first, so the new trace shows
   * where the work sits. `under` is the call the outermost goes under, or 0 to start a trace.
   */
  function moveOn(id: number, under: number): number {
    const s = id & mask;
    const moved = standIn(heldOf[s]!);
    if (moved !== id && takesCalls(moved)) return moved;
    const chain = [id];
    for (let at = parentOf[s]!, hops = 0; at !== 0 && hops < 32 && seq - at < cap; at = parentOf[at & mask]!, hops++) {
      if ((flagsOf[at & mask]! & (GEN | DONE | RUNNING)) !== GEN) break;
      chain.push(at);
    }
    let parent = under;
    for (let i = chain.length - 1; i >= 0; i--) {
      const old = chain[i]!;
      const held = heldOf[old & mask]!;
      const there = standIn(held);
      parent = there !== old && takesCalls(there) ? there : openStandIn(siteOf[old & mask]!, parent, held, old);
    }
    const fiber = fiberNow();
    if (fiber && fiberTop.get(fiber) === id) fiberTop.set(fiber, parent);
    return parent;
  }

  /** Notes which fiber a generator runs on and where its frame sits in that fiber's stack. */
  function markFiber(s: number, fiber: object | undefined): void {
    const stack = fiber && (fiber as { _stack?: unknown })._stack;
    fiberIdOf[s] = fiber ? fiberId(fiber) : 0;
    depthOf[s] = Array.isArray(stack) ? stack.length : 0;
  }

  function startGenerator(site: number, args: unknown): number {
    const id = enter(site, args);
    if (!id) return 0;
    const s = id & mask;
    flagsOf[s]! |= GEN | RUNNING;
    heldOf[s] = id;
    const fiber = fiberNow();
    markFiber(s, fiber);
    if (fiber) {
      fibersSeen = true;
      noteFiber(fiber);
      if (prevOf[s] === 0) flagsOf[s]! |= FIBER_RUN;
      const parent = parentOf[s]!;
      // Under a generator: whatever else was innermost on the fiber has been left behind.
      fiberPrevOf[s] = parent && flagsOf[parent & mask]! & GEN ? parent : (fiberTop.get(fiber) ?? 0);
      fiberTop.set(fiber, id);
    } else fiberPrevOf[s] = 0;
    return id;
  }

  function suspend(held: number): void {
    const id = standIn(held);
    const s = id & mask;
    if (seq - id >= cap || (flagsOf[s]! & (GEN | RUNNING)) !== (GEN | RUNNING)) return;
    flagsOf[s]! &= ~RUNNING;
    cur = prevOf[s]!;
    const root = rootOf[s]!;
    suspOf[root & mask]!++;
    // Until the call is done this holds when its suspending left the trace with nothing running, or 0.
    t1Of[s] = settle(root);
  }

  function resume(held: number): void {
    let id = standIn(held);
    let s = id & mask;
    if (seq - id >= cap) {
      // Its slot has been reused. If it was open when its trace was written, it carries on in a new one.
      const site = openGens.get(id);
      openGens.delete(id);
      if (site === undefined) return;
      id = openStandIn(site, cur, held, 0);
      s = id & mask;
      markFiber(s, fiberNow());
    } else {
      const flags = flagsOf[s]!;
      if (!(flags & GEN) || flags & RUNNING) return;
      if (flags & DROPPED) {
        // Dropped by mistake (something other than its fiber is driving it): it is alive after all.
        flagsOf[s] = flags & ~(DONE | DROPPED);
        suspOf[rootOf[s]! & mask]!++;
      } else if (flags & DONE) return;
      if (isOver(rootOf[s]!)) {
        // The rest of it is new work, in a new trace.
        const waited = t1Of[s] ? now() - t1Of[s]! : 0;
        id = moveOn(id, cur);
        s = id & mask;
        waitOf[s] = waited;
      }
    }
    const root = rootOf[s]! & mask;
    suspOf[root]!--;
    pendingOf[root]!++;
    flagsOf[s]! |= cur === 0 && fibersSeen && fiberNow() ? RUNNING | FIBER_RUN : RUNNING;
    prevOf[s] = cur;
    cur = id;
    if (fibersSeen) claimFiber(id);
  }

  /**
   * Stands between a `yield*` and what it delegates to. The delegating generator keeps running
   * while the inner iterator works (so a recorded generator delegated to lands under it), and is
   * suspended only while a value the inner one yielded is out with the consumer. Calls the inner
   * iterator exactly as `yield*` itself would.
   */
  function delegate(id: number, iterable: Iterable<unknown>): Iterable<unknown> {
    const out = (result: IteratorResult<unknown>): IteratorResult<unknown> => {
      if (!result.done) suspend(id);
      return result;
    };
    return {
      [Symbol.iterator]() {
        const inner = iterable[Symbol.iterator]();
        return {
          next(value?: unknown) {
            resume(id);
            return out(inner.next(value));
          },
          throw(error?: unknown) {
            resume(id);
            const method = inner.throw;
            if (method === undefined) {
              inner.return?.();
              throw new TypeError("The iterator does not provide a 'throw' method");
            }
            return out(method.call(inner, error));
          },
          return(value?: unknown) {
            const method = inner.return;
            if (method === undefined) return { done: true, value };
            resume(id);
            return out(method.call(inner, value));
          },
        } as Iterator<unknown>;
      },
    };
  }

  function leave(held: number): void {
    const id = standIn(held);
    if (id !== held) aliasOf.delete(held);
    const s = id & mask;
    if (seq - id >= cap || !(flagsOf[s]! & GEN)) return;
    const fiber = fibersSeen ? fiberNow() : undefined;
    if (fiber && fiberTop.get(fiber) !== undefined) {
      claimFiber(id);
      if (fiberTop.get(fiber) === id) {
        if (fiberPrevOf[s]) fiberTop.set(fiber, fiberPrevOf[s]!);
        else fiberTop.delete(fiber);
      }
    }
    const flags = flagsOf[s]!;
    if (flags & RUNNING) {
      flagsOf[s] = flags & ~RUNNING;
      cur = prevOf[s]!;
      done(id);
    } else if (flags & DROPPED) flagsOf[s] = flags & ~DROPPED;
    else if (!(flags & DONE)) {
      // Closed while suspended: by `return()`, or by a `throw()` it did not catch.
      flagsOf[s] = flags | DONE;
      t1Of[s] = now();
      suspOf[rootOf[s]! & mask]!--;
      }
  }

  function enter(site: number, args: unknown): number {
    if (inRecorder) return 0;
    // Called from a running call, with the same fiber running (or none) as when that call was
    // entered: by far the usual case, and its parent needs no working out.
    fiberIdNow = 0;
    if (fibersSeen) {
      const fiber = fiberNow();
      if (fiber) fiberIdNow = fiberId(fiber);
    }
    if (cur !== 0 && seq - cur < cap && inbound === null && fiberIdOf[cur & mask] === fiberIdNow && !isFlushed(rootOf[cur & mask]!)) return open(site, args, cur, true);
    let parent = inbound && !inbound.root && !inbound.done ? 0 : currentCall();
    if (parent) {
      // A timer, cron tick or event listener carries the async context of the code that set it
      // up. When that code's trace is already written (or its slot has been reused), the call
      // is the start of new work and gets a trace of its own.
      const ps = parent & mask;
      if (seq - parent >= cap) parent = 0;
      else if ((flagsOf[ps]! & (GEN | DONE | RUNNING)) === GEN) {
        // Under a suspended generator: in its trace, or when that is over, in a new one it carries on in.
        if (standIn(heldOf[ps]!) !== parent || isOver(rootOf[ps]!)) parent = moveOn(parent, 0);
      } else if (isFlushed(rootOf[ps]!) || (parent !== cur && flagsOf[rootOf[ps]! & mask]! & ROOT_CLOSED && fibersSeen && fiberNow())) {
        // Also for a fiber's callback that only inherited the context of a trace that has closed
        // (startup, a request that was answered): a fiber outlives those, and this is new work.
        parent = 0;
        stats.late++;
      }
    }
    if (!parent) {
      // Code the framework started in a request, outside any recorded call (either later in the
      // request, or a subsequent top-level call in the same tick after an earlier one returned).
      const request = inbound ?? requestContext.getStore();
      if (request && !request.done) {
        if (request.root && !isFlushed(request.root)) parent = request.root;
        else if (!inbound && requestSite >= 0) parent = openRequest(request);
      }
    }
    if (startupOpen && !parent) {
      if (now() - loaded >= STARTUP_MAX_MS) closeStartup();
      else {
        parent = startupRoot ||= openStartup();
        startupLast = now();
      }
    }
    if (!parent && !inbound && fiberSite >= 0) {
      const fiber = fiberNow();
      if (fiber) {
        parent = fiberRoots.get(fiber) ?? 0;
        if (!parent || isOver(parent)) {
          parent = open(fiberSite, [], 0, false);
          // The root is not a call: it does not count as running.
          pendingOf[parent & mask]!--;
          fiberRoots.set(fiber, parent);
        }
      }
    }
    return open(site, args, parent, true);
  }

  /** Records a new call under `parent` (0 starts a trace). With `run`, it becomes the innermost call on the stack. */
  function open(site: number, args: unknown, parent: number, run: boolean): number {
    const id = ++seq;
    const s = id & mask;
    // A generator nobody finished is not a call that was lost.
    if (flagsOf[s] !== 0 && !(flagsOf[s]! & (DONE | GEN))) stats.overwritten++;
    siteOf[s] = site;
    parentOf[s] = parent;
    prevOf[s] = run ? cur : 0;
    t0Of[s] = clock = now();
    t1Of[s] = 0;
    flagsOf[s] = 0;
    fiberIdOf[s] = fiberIdNow;
    argsOf[s] = snap(args);
    valOf[s] = undefined;
    let root: number;
    if (parent) {
      root = rootOf[parent & mask]!;
      prevInTraceOf[s] = tailOf[root & mask]!;
    } else {
      root = id;
      pendingOf[s] = 0;
      suspOf[s] = 0;
      prevInTraceOf[s] = 0;
      stats.roots++;
      const activeInbound = inbound && !inbound.done && !inbound.root ? inbound : undefined;
      rootInfo.set(id, { wall: Date.now(), inbound: activeInbound?.info });
      if (activeInbound) {
        activeInbound.root = id;
        if (!activeInbound.held) {
          pendingOf[s] = 1;
          hold(activeInbound);
        }
      }
    }
    rootOf[s] = root;
    // Startup lasts while anything in its trace is still starting, not only top-level calls.
    if (root === startupRoot && startupOpen) startupLast = t0Of[s]!;
    tailOf[root & mask] = id;
    pendingOf[root & mask]!++;
    if (run) cur = id;
    return id;
  }

  function done(id: number): void {
    if (seq - id >= cap) return;
    const s = id & mask;
    t1Of[s] = now();
    flagsOf[s]! |= DONE;
    settle(rootOf[s]!);
  }

  /**
   * One thing fewer is running in `root`'s trace. When nothing is, it is written after a quiet
   * wait. Returns the time if that left nothing running, else 0.
   */
  function settle(root: number): number {
    if (isFlushed(root)) return 0;
    if (root === startupRoot) startupEnd = now();
    if (--pendingOf[root & mask]! > 0) return 0;
    const info = rootInfo.get(root);
    if (!info) return 0;
    // One timer per quiet spell, which checks how long it has really been quiet when it fires:
    // under a suspended generator this runs once per callback, too often to reset a timer each time.
    info.quietAt = clock = now();
    if (!info.timer) wait(root, info, quietFor(root));
    return clock;
  }

  const quietFor = (root: number): number => (suspOf[root & mask]! > 0 ? GEN_IDLE_MS : config.quietMs);

  function wait(root: number, info: RootInfo, delay: number): void {
    info.timer = setTimeout(() => {
      info.timer = undefined;
      if (isFlushed(root) || pendingOf[root & mask] !== 0) return;
      const left = quietFor(root) - (now() - info.quietAt!);
      if (left > 0.5) wait(root, info, left);
      else flush(root);
    }, delay);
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
      if (id && (id = standIn(id)) && seq - id < cap) valOf[id & mask] = snap(value);
      return value;
    },
    th(id, error) {
      if (!id || seq - (id = standIn(id)) >= cap) return;
      flagsOf[id & mask]! |= THREW;
      valOf[id & mask] = snap(error);
    },
    ex(id) {
      if (!id) return;
      const s = id & mask;
      if (seq - id < cap) {
        cur = prevOf[s]!;
        if (flagsOf[s]! & SET_CONTEXT) context.enterWith(storeOf[s]!);
      } else if (cur === id) cur = 0;
      done(id);
    },
    ea(_id) {
      // Async calls settle via the returned promise in `ca` so unawaited `return promise`
      // records the true resolved value, thrown error, and full duration.
    },
    ca(site, args, body) {
      const id = enter(site, args);
      if (!id) return body(0);
      const s = id & mask;
      flagsOf[s]! |= ASYNC;
      let result: unknown;
      try {
        result = context.run(id, body, id);
      } catch (error) {
        if (seq - id < cap && !(flagsOf[s]! & THREW)) {
          flagsOf[s]! |= THREW;
          valOf[s] = snap(error);
        }
        done(id);
        throw error;
      } finally {
        cur = seq - id < cap ? prevOf[s]! : cur === id ? 0 : cur;
      }
      if (result && typeof (result as PromiseLike<unknown>).then === "function") {
        (result as PromiseLike<unknown>).then(
          (value) => {
            if (seq - id < cap) {
              if (!snapshotAtCall || valOf[s] === undefined || valOf[s] === "Promise") valOf[s] = snap(value);
            }
            done(id);
          },
          (error) => {
            if (seq - id < cap && !(flagsOf[s]! & THREW)) {
              flagsOf[s]! |= THREW;
              valOf[s] = snap(error);
            }
            done(id);
          },
        );
      } else done(id);
      return result as ReturnType<typeof body>;
    },
    gn(site, args) {
      return startGenerator(site, args);
    },
    su(id, value) {
      if (id) suspend(id);
      return value as never;
    },
    sd(id, iterable) {
      if (!id) return iterable;
      const at = standIn(id);
      // What a fiber-run generator delegates to (an effect) yields once, to the fiber. No need to watch it.
      if (seq - at < cap && flagsOf[at & mask]! & FIBER_RUN) {
        suspend(id);
        return iterable;
      }
      return delegate(id, iterable as Iterable<unknown>) as never;
    },
    re(id, value) {
      if (id) resume(id);
      return value;
    },
    gx(id) {
      if (id) leave(id);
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
  /** How many functions are named for the calls inside a kept call's quick calls. */
  const INSIDE_MAX = 5;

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
      ...(flags & DONE || siteOf[s] === fiberSite ? {} : { open: true as const }),
      ...(flags & DROPPED ? { dropped: true as const } : {}),
      ...(flags & RESUMED ? { resumed: true as const, ...(waitOf[s]! >= 1 ? { waited: Math.round(waitOf[s]!) } : {}) } : {}),
      children: [],
    };
    // Remembered unless it already carried on elsewhere.
    if ((flags & (GEN | DONE)) === GEN && standIn(heldOf[s]!) === id) {
      if (openGens.size >= OPEN_GENS_MAX) openGens.delete(openGens.keys().next().value!);
      openGens.set(id, siteOf[s]!);
    }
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
      // Primitives (other than strings > 80 chars) render identically in preview() and previewFull().
      const mayDiffer = (v: unknown): boolean => (typeof v === "object" && v !== null) || (typeof v === "string" && v.length > 80);
      const trace = openAll ? undefined : root;
      const argsVal = argsOf[s];
      const outVal = valOf[s];
      const args = mayDiffer(argsVal) ? previewFull(argsVal, trace, firstShown) : node.args;
      const out = mayDiffer(outVal) ? previewFull(outVal, trace, firstShown) : (node.err ?? node.ret);
      if (args !== node.args || out !== (node.err ?? node.ret)) {
        const full: NonNullable<TraceNode["full"]> = {};
        if (args !== node.args) full.args = args;
        if (out !== (node.err ?? node.ret)) full.out = out;
        node.full = full;
      }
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
    // Generators that carried on from an earlier trace: the innermost is the one the work is in.
    while (node.resumed && node.children.length === 1 && !node.hidden?.length && node.children[0]!.resumed) node = node.children[0]!;
    // A fiber's root is named after the named function it spent longest in, else the first thing it did.
    if (node.fn === sites[fiberSite]) {
      const named = (name: string): boolean => !name.endsWith("→") && name !== "<anon>";
      let best: string | undefined;
      let longest = -1;
      for (const child of node.children) if (named(child.fn.name) && child.dur > longest) [best, longest] = [child.fn.name, child.dur];
      for (const group of node.hidden ?? []) if (named(group.fn.name) && group.ms > longest) [best, longest] = [group.fn.name, group.ms];
      if (best !== undefined) return best;
      if (node.children.length) node = node.children[0]!;
      else if (node.hidden?.length) return node.hidden[0]!.fn.name;
    }
    const start = node;
    while (node.fn.name.endsWith("→")) {
      const groups = node.hidden ?? [];
      if (node.children.length === 1 && !groups.length) node = node.children[0]!;
      else if (!node.children.length && groups.length === 1) return groups[0]!.fn.name;
      else break;
    }
    return node.fn.name.endsWith("→") ? start.fn.name : node.fn.name;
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
    const ferry = (flagsOf[root & mask]! & (FERRY | THREW | HAS_EDGE)) === FERRY;
    const nodes = new Map<number, TraceNode>();
    const runs: unknown[] = [];
    const base = t0Of[root & mask]!;
    // With nothing running, calls still open (suspended generators) end when the trace went quiet, not after the wait that followed.
    const quietAt = root === startupRoot ? startupEnd : info.quietAt;
    const end = pendingOf[root & mask] === 0 && quietAt !== undefined ? quietAt : now();
    // The startup root is not a call: it lasts as long as what is under it.
    if (root === startupRoot) t1Of[root & mask] = end;
    const rule = ruleFor(info.inbound, (fn) => callsNamed(root, fn));
    if (rule === "paused") return null;
    let keepMs = defaultKeepMs;
    openAll = rule !== undefined || config.detail === "full";
    if (rule) {
      if (rule.minMs !== undefined) keepMs = rule.minMs;
      else if (rule.detail === "spine") keepMs = config.minMs;
      if (rule.fn) forceUnder(root, rule.fn);
      else if (rule.detail === "full") keepMs = -Infinity;
    }
    const calls = scan(root, keepMs, base, end, nodes, runs);
    // A handler that only woke a fiber (the reply to a query, say): the work it set off is in the
    // fiber's trace, and with nothing of its own worth keeping this one says nothing.
    if (ferry && nodes.size === 1) return null;

    // Nodes were made newest first, so linking them in reverse puts children in call order.
    const tree = nodes.get(root)!;
    const kept = [...nodes];
    for (let i = kept.length - 1; i >= 0; i--) {
      const [id, node] = kept[i]!;
      if (id !== root) nodes.get(parentOf[id & mask]!)!.children.push(node);
    }
    // Runs, oldest first: attach those whose parent was kept, merging by function.
    const groups = new Map<TraceNode, Map<number, Hidden>>();
    // Defer previewing each group's newest sample until all runs for that function are merged.
    const latest = new Map<Hidden, [args: unknown, val: unknown]>();
    // Runs whose parent was itself hidden are counted by function on the nearest kept call above.
    const inside = new Map<TraceNode, Map<number, Inside>>();
    const above = new Map<number, TraceNode>();
    for (let i = runs.length - RUN; i >= 0; i -= RUN) {
      const node = nodes.get(runs[i] as number);
      const site = runs[i + 1] as number;
      const count = runs[i + 2] as number;
      if (!node) {
        const parent = runs[i] as number;
        let owner = above.get(parent);
        if (!owner) {
          let id = parent;
          while (!(owner = nodes.get(id))) id = parentOf[id & mask]!;
          above.set(parent, owner);
        }
        let bySite = inside.get(owner);
        if (!bySite) inside.set(owner, (bySite = new Map()));
        const tally = bySite.get(site);
        if (tally) tally.calls += count;
        else bySite.set(site, { fn: sites[site]!, calls: count });
        continue;
      }
      const total = runs[i + 3] as number;
      let bySite = groups.get(node);
      if (!bySite) groups.set(node, (bySite = new Map()));
      const group = bySite.get(site);
      if (group) {
        group.calls += count;
        group.ms += total;
        latest.set(group, [runs[i + 6], runs[i + 7]]);
      } else {
        const first = { args: text(runs[i + 4]), ret: text(runs[i + 5]) };
        const hidden: Hidden = { fn: sites[site]!, calls: count, ms: total, first };
        bySite.set(site, hidden);
        (node.hidden ??= []).push(hidden);
        if (count > 1) latest.set(hidden, [runs[i + 6], runs[i + 7]]);
      }
    }
    for (const [hidden, [args, val]] of latest) hidden.last = { args: text(args), ret: text(val) };
    for (const bySite of groups.values()) for (const group of bySite.values()) group.ms = ms(group.ms);
    for (const [node, bySite] of inside) node.hiddenInside = [...bySite.values()].sort((a, b) => b.calls - a.calls).slice(0, INSIDE_MAX);
    let last = 0;
    let cut = 0;
    for (const node of nodes.values()) {
      last = Math.max(last, node.t + node.dur);
      for (const e of node.edges ?? []) {
        last = Math.max(last, e.tEnd ?? e.tHeaders ?? e.t0);
        cut += (e.reqBody?.endsWith("…") ? 1 : 0) + (e.resBody?.endsWith("…") ? 1 : 0);
      }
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
    if (seq - root < cap) flagsOf[root & mask]! |= FLUSHED;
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
      if (inbound === handle) inbound = null;
      const info = handle.root ? rootInfo.get(handle.root) : undefined;
      if (info && status !== undefined) info.status = status;
      if (info && seq - handle.root! < cap) flagsOf[handle.root! & mask]! |= ROOT_CLOSED;
      letGo(handle);
    },
    flushAll() {
      closeStartup();
      for (const root of [...rootInfo.keys()]) flush(root);
    },
    callCount: () => seq,
  };
}
