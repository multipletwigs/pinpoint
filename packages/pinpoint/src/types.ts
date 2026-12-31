/** A place in the app's source: one per instrumented function, built once at load. */
export interface Site {
  /** Path relative to the traced root. */
  file: string;
  /** 1-based line in the original source. */
  line: number;
  name: string;
}

/**
 * Whether `wanted` names this function: its exact name, its `file:line`, or the name it was
 * derived from. `skipRateLimitPaths` also names the function it returns (`skipRateLimitPaths()→`)
 * and a callback passed to it (`skipRateLimitPaths→`).
 */
export const siteMatches = (site: Site, wanted: string): boolean =>
  site.name === wanted || `${site.file}:${site.line}` === wanted || site.name.replace(/(\(.*\))?→$/, "") === wanted;

/** One outgoing request, attached to the call that was current when it started. */
export interface Edge {
  kind: "fetch" | "http";
  method: string;
  url: string;
  /** Milliseconds from the start of the trace's root call. Same base for tHeaders and tEnd. */
  t0: number;
  tHeaders?: number;
  tEnd?: number;
  status?: number;
  error?: string;
  /** The JSON-RPC method (or methods, for a batch) named in the request body. */
  rpc?: string;
  /** The start of the request body as text. Only for requests made with fetch or undici. */
  reqBody?: string;
  /** The start of the response body as text, decompressed. Only for requests made with fetch or undici. */
  resBody?: string;
}

export interface TraceNode {
  fn: Site;
  /** Start, in milliseconds from the start of the root call. */
  t: number;
  /** Milliseconds until the call returned (sync) or its body finished (async). */
  dur: number;
  async?: true;
  /** Preview of the arguments. */
  args: string;
  /**
   * Fuller previews of the arguments and of the returned or thrown value, kept when they say
   * more than `args`, `ret` and `err` do. `pinpoint show --value <n>` prints them.
   */
  full?: { args?: string; out?: string };
  /** Preview of the returned value. Absent when the call threw. */
  ret?: string;
  /** Preview of the thrown value. */
  err?: string;
  /** The call started after its parent had finished (a callback or timer). */
  late?: true;
  /** The call had not finished when the trace was written. */
  open?: true;
  /** A generator that was never run to its end: a failure or an interruption passed through it. */
  dropped?: true;
  /** A generator carrying on after the trace it started in was written. Its earlier part is in that trace. */
  resumed?: true;
  /** On a resumed generator: milliseconds it had been suspended before it carried on. */
  waited?: number;
  edges?: Edge[];
  /** Calls written in full: those that lead to I/O or an error, are slow, or are still running. */
  children: TraceNode[];
  /** Direct children that were not kept, grouped by function. */
  hidden?: Hidden[];
  /** Every call under this one that was not kept (the groups in `hidden` plus the calls inside them). */
  hiddenCalls?: number;
  /** The functions called most inside the groups in `hidden`, most calls first. At most five; `hiddenCalls` counts the rest too. */
  hiddenInside?: Inside[];
}

/** Calls to one function made somewhere inside a kept call's quick calls: a count, with no values. */
export interface Inside {
  fn: Site;
  calls: number;
}

/** Calls to one function from the same parent that were quick and led to no I/O or error. */
export interface Hidden {
  fn: Site;
  calls: number;
  /** Sum of their durations. */
  ms: number;
  /** `ret` is absent for a Go function that returns nothing. */
  first: { args: string; ret?: string };
  /** Present when there was more than one call. */
  last?: { args: string; ret?: string };
}

export interface Inbound {
  method: string;
  url: string;
}

/** One line of a .jsonl trace file: everything that ran under one root call. */
export interface TraceRecord {
  /** ISO time the root call started. */
  wall: string;
  /** The app that wrote this trace: its name in pinpoint.json, or the name of the package the process was started from. */
  app?: string;
  /** Set on the one trace that gathers what ran while the process started (its root is not a real call). */
  startup?: true;
  /** The incoming HTTP request that started this trace, if there was one. */
  inbound?: Inbound;
  status?: number;
  /** Every call recorded under the root. */
  calls: number;
  /** How many of them are written in full as nodes of `tree`. */
  kept: number;
  /** Milliseconds from the root's start to the end of the last kept call. */
  ms?: number;
  /** How many request or response bodies in this trace were cut at the size limit. */
  cut?: number;
  /** Name of the root function, repeated here so a trace can be listed without reading its tree. */
  name?: string;
  /** Set when a `pinpoint detail` rule changed what was kept: `full`, `full:<function>` or `min:<n>ms`. */
  detail?: string;
  tree: TraceNode;
}

export interface TraceStats {
  files: number;
  wrapped: number;
  /** Files rewritten from a cached plan, without parsing. */
  cacheHits: number;
  /** Function kinds that are not instrumented (async generator, constructor, accessor), by count. */
  skipped: Record<string, number>;
  /** Functions with no usable original position, or outside the root. */
  unmapped: number;
  transformMs: number;
  roots: number;
  /** Calls made from a callback whose trace was already written (a timer, a cron tick); each began a trace of its own. */
  late: number;
  /** Outgoing requests with no current call to attach to. */
  orphanEdges: number;
  /** Unfinished calls whose slot was reused because the ring wrapped. */
  overwritten: number;
  flushMsMax: number;
  calls: number;
}

/** Contents of `<out>.<app>.meta.json`, or `<out>.meta.json` for an app with no name. */
export interface TraceMeta {
  stats: TraceStats;
  sites: Site[];
}

export type HumanSpanStatus = "ok" | "warn" | "error";

/** One AI-generated semantic span grouping a set of real calls in a trace. */
export interface HumanSpan {
  /** Short plain-English label describing what this section does. */
  title: string;
  /** Optional 1-line summary shown directly on the span row. */
  description?: string;
  /** Optional longer multi-line explanation (root cause, key values, walkthrough) shown when expanded or inspected. */
  details?: string;
  /** Sorted, deduplicated 1-based call handles belonging to this span. */
  calls: number[];
  /** Optional status override; errors and failed HTTP requests are also inferred from underlying calls. */
  status?: HumanSpanStatus;
}

/** Human-optimized grouped span view for one trace, written by `pinpoint human`. */
export interface HumanView {
  /** Optional 1-line summary of the trace as a whole. */
  summary?: string;
  spans: HumanSpan[];
  /** ISO timestamp when this human view was saved. */
  updatedAt: string;
}
