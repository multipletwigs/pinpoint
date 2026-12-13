/** A place in the app's source: one per instrumented function, built once at load. */
export interface Site {
  /** Path relative to the traced root. */
  file: string;
  /** 1-based line in the original source. */
  line: number;
  name: string;
}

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
  /** Preview of the returned value. Absent when the call threw. */
  ret?: string;
  /** Preview of the thrown value. */
  err?: string;
  /** The call started after its parent had finished (a callback or timer). */
  late?: true;
  /** The call had not finished when the trace was written. */
  open?: true;
  edges?: Edge[];
  children: TraceNode[];
}

export interface Inbound {
  method: string;
  url: string;
}

/** One line of a .jsonl trace file: everything that ran under one root call. */
export interface TraceRecord {
  /** ISO time the root call started. */
  wall: string;
  /** The incoming HTTP request that started this trace, if there was one. */
  inbound?: Inbound;
  status?: number;
  calls: number;
  tree: TraceNode;
}

export interface TraceStats {
  files: number;
  wrapped: number;
  /** Function kinds that are not instrumented (generator, constructor, accessor), by count. */
  skipped: Record<string, number>;
  /** Functions with no usable original position, or outside the root. */
  unmapped: number;
  transformMs: number;
  roots: number;
  /** Calls that joined a trace after it was written. */
  late: number;
  /** Outgoing requests with no current call to attach to. */
  orphanEdges: number;
  /** Unfinished calls whose slot was reused because the ring wrapped. */
  overwritten: number;
  flushMsMax: number;
  calls: number;
}

/** Contents of `<out>.meta.json`. */
export interface TraceMeta {
  stats: TraceStats;
  sites: Site[];
}
