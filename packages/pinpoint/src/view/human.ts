import type { HumanSpan, HumanSpanStatus, HumanView, TraceNode, TraceRecord } from "../types.ts";
import { bodyLines, edgeLine, headline, inner, where } from "./shared.ts";
import type { TraceHeader } from "./tracefile.ts";
import { numberedCalls } from "./tree.ts";

/**
 * Deterministic key for a trace derived solely from its header fields.
 * Allows O(1) lookups without parsing full call trees and survives `pinpoint clear --keep`.
 */
export function traceKey(h: Pick<TraceHeader, "wall" | "app" | "startup" | "inbound" | "calls" | "kept" | "name">): string {
  const what = h.inbound ? `${h.inbound.method} ${h.inbound.url}` : h.startup ? "startup" : (h.name ?? "");
  return `${h.wall}|${h.app ?? ""}|${what}|${h.calls}|${h.kept ?? h.calls}`;
}

/** Parses handle specs like `[1, 2]`, `["1-5", "#7"]`, or `"1-3, 5"` into sorted unique 1-based handles. */
export function parseHandleSpec(raw: unknown, maxHandle: number): number[] {
  const tokens: unknown[] = Array.isArray(raw) ? raw : typeof raw === "string" || typeof raw === "number" ? [raw] : [];
  if (!tokens.length) throw new Error("each span needs a non-empty `calls` list of handles or ranges (e.g. [\"1-5\"])");
  const handles = new Set<number>();
  const addRange = (from: number, to: number, label: string): void => {
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < 1) throw new Error(`invalid call handle "${label}" (must be 1 or more)`);
    if (from > to) throw new Error(`invalid call range "${label}" (start is after end)`);
    if (to > maxHandle) throw new Error(`call #${to} does not exist in this trace (handles run from #1 to #${maxHandle})`);
    for (let n = from; n <= to; n++) handles.add(n);
  };
  for (const token of tokens) {
    if (typeof token === "number") {
      addRange(token, token, String(token));
      continue;
    }
    if (typeof token !== "string") throw new Error(`call handle must be a number or string, got ${typeof token}`);
    for (const part of token.split(",").map((s) => s.trim()).filter(Boolean)) {
      const range = /^#?(\d+)\s*(?:-|–|\.\.)\s*#?(\d+)$/.exec(part);
      if (range) {
        addRange(Number(range[1]), Number(range[2]), part);
        continue;
      }
      const single = /^#?(\d+)$/.exec(part);
      if (single) {
        const n = Number(single[1]);
        addRange(n, n, part);
        continue;
      }
      throw new Error(`invalid call handle or range "${part}" (use e.g. 4, "#4", or "1-5")`);
    }
  }
  if (!handles.size) throw new Error("each span must cover at least one call handle");
  return [...handles].sort((a, b) => a - b);
}

/** Validates and normalizes JSON input for `pinpoint human <trace>` against the target trace. */
export function parseHumanInput(input: unknown, record: TraceRecord): HumanView {
  const calls = numberedCalls(record);
  const maxHandle = calls.length;
  let summary: string | undefined;
  let rawSpans: unknown;
  if (Array.isArray(input)) {
    rawSpans = input;
  } else if (input && typeof input === "object") {
    const obj = input as Record<string, unknown>;
    if (obj.summary !== undefined) {
      if (typeof obj.summary !== "string") throw new Error("`summary` must be a string");
      const trimmed = obj.summary.trim();
      if (trimmed) summary = trimmed;
    }
    rawSpans = obj.spans;
  } else {
    throw new Error('expected JSON object `{ "summary"?: "...", "spans": [...] }`');
  }
  if (!Array.isArray(rawSpans) || !rawSpans.length) throw new Error("`spans` must be a non-empty array");
  const spans: HumanSpan[] = rawSpans.map((entry, idx) => {
    if (!entry || typeof entry !== "object") throw new Error(`span ${idx + 1} must be an object`);
    const obj = entry as Record<string, unknown>;
    if (typeof obj.title !== "string" || !obj.title.trim()) throw new Error(`span ${idx + 1} needs a non-empty string \`title\``);
    const title = obj.title.trim();
    const rawDesc = obj.description ?? obj.desc;
    let description: string | undefined;
    if (rawDesc !== undefined) {
      if (typeof rawDesc !== "string") throw new Error(`span ${idx + 1} \`description\` must be a string`);
      const trimmed = rawDesc.trim();
      if (trimmed) description = trimmed;
    }
    const rawDetails = obj.details ?? obj.detail ?? obj.explanation;
    let details: string | undefined;
    if (rawDetails !== undefined) {
      if (typeof rawDetails !== "string") throw new Error(`span ${idx + 1} \`details\` must be a string`);
      const trimmed = rawDetails.trim();
      if (trimmed) details = trimmed;
    }
    let status: HumanSpanStatus | undefined;
    if (obj.status !== undefined) {
      if (obj.status === "warning") status = "warn";
      else if (obj.status === "ok" || obj.status === "warn" || obj.status === "error") status = obj.status;
      else throw new Error(`span ${idx + 1} \`status\` must be "ok", "warn", or "error"`);
    }
    const handles = parseHandleSpec(obj.calls, maxHandle);
    return {
      title,
      ...(description !== undefined ? { description } : {}),
      ...(details !== undefined ? { details } : {}),
      calls: handles,
      ...(status !== undefined ? { status } : {}),
    };
  });
  return {
    ...(summary !== undefined ? { summary } : {}),
    spans,
    updatedAt: new Date().toISOString(),
  };
}

/** Compact handle list: `[1,2,3,4,5]` → `"#1–#5"`, `[1,2,7]` → `"#1–#2, #7"`. */
export function formatHandles(handles: number[]): string {
  if (!handles.length) return "";
  const sorted = [...new Set(handles)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    const start = sorted[i]!;
    let end = start;
    while (i + 1 < sorted.length && sorted[i + 1] === end + 1) end = sorted[++i]!;
    parts.push(start === end ? `#${start}` : `#${start}–#${end}`);
    i++;
  }
  return parts.join(", ");
}

/** Total duration of a trace across all kept calls and their outgoing edges. */
export function traceTotalMs(record: TraceRecord): number {
  let end = 0;
  const visit = (n: TraceNode): void => {
    end = Math.max(end, n.t + n.dur);
    for (const e of n.edges ?? []) end = Math.max(end, e.tEnd ?? e.tHeaders ?? e.t0);
    for (const c of n.children) visit(c);
  };
  visit(record.tree);
  return Math.max(end, record.ms ?? 0, 0.01);
}

/** A generated span resolved against the real TraceNodes in the trace. */
export interface ResolvedHumanSpan {
  /** 1-based position in `view.spans`. */
  index: number;
  span: HumanSpan;
  /** The real kept TraceNodes referenced by `span.calls`, in trace order. */
  nodes: TraceNode[];
  /** Outermost nodes within this span (whose parent is not also in this span). */
  roots: TraceNode[];
  start: number;
  end: number;
  dur: number;
  /** Kept calls in this span plus their hidden (quick) call counts. */
  totalCalls: number;
  edges: number;
  failedEdges: number;
  hasError: boolean;
  effectiveStatus: HumanSpanStatus;
}

/** Maps each span in `view` onto its real TraceNodes and computes grounded timing and error telemetry. */
export function resolveHumanSpans(record: TraceRecord, view: HumanView): ResolvedHumanSpan[] {
  const all = numberedCalls(record);
  const parentOf = new Map<TraceNode, TraceNode>();
  for (const n of all) for (const c of n.children) parentOf.set(c, n);

  return view.spans.map((span, i) => {
    const nodeSet = new Set<TraceNode>();
    const nodes: TraceNode[] = [];
    for (const h of span.calls) {
      const node = all[h - 1];
      if (node && !nodeSet.has(node)) {
        nodeSet.add(node);
        nodes.push(node);
      }
    }
    const roots = nodes.filter((n) => {
      const p = parentOf.get(n);
      return !p || !nodeSet.has(p);
    });
    let start = Infinity;
    let end = 0;
    let totalCalls = nodes.length;
    let edges = 0;
    let failedEdges = 0;
    let hasError = false;
    for (const n of nodes) {
      if (n.t < start) start = n.t;
      if (n.t + n.dur > end) end = n.t + n.dur;
      totalCalls += n.hiddenCalls ?? 0;
      if (n.err !== undefined) hasError = true;
      for (const e of n.edges ?? []) {
        edges++;
        const eEnd = e.tEnd ?? e.tHeaders ?? e.t0;
        if (e.t0 < start) start = e.t0;
        if (eEnd > end) end = eEnd;
        if (e.error !== undefined || (e.status ?? 0) >= 400) failedEdges++;
      }
    }
    if (!Number.isFinite(start)) start = 0;
    const dur = Math.max(0, end - start);
    const effectiveStatus: HumanSpanStatus = span.status ?? (hasError || failedEdges > 0 ? "error" : "ok");
    return { index: i + 1, span, nodes, roots, start, end, dur, totalCalls, edges, failedEdges, hasError, effectiveStatus };
  });
}

/** 1-based handles of kept calls in `record` not referenced by any span in `view`. */
export function uncoveredHandles(record: TraceRecord, view: HumanView): number[] {
  const kept = numberedCalls(record).length;
  const covered = new Set<number>();
  for (const span of view.spans) for (const h of span.calls) covered.add(h);
  const missing: number[] = [];
  for (let h = 1; h <= kept; h++) if (!covered.has(h)) missing.push(h);
  return missing;
}

const fmtMs = (n: number): string => (n >= 100 ? `${Math.round(n)}ms` : `${+n.toFixed(1)}ms`);

/** 14-cell ASCII timeline strip showing where `[start, end]` sits in `[0, total]`. */
function asciiBar(start: number, end: number, total: number, width = 14): string {
  const from = Math.max(0, Math.min(width - 1, Math.floor((start / total) * width)));
  const to = Math.max(from, Math.min(width - 1, Math.ceil((end / total) * width) - 1));
  const thin = end - start < total / (width * 2);
  let out = "";
  for (let i = 0; i < width; i++) {
    if (i < from || i > to) out += "░";
    else out += thin && from === to ? "▏" : "▓";
  }
  return out;
}

export interface HumanRenderOptions {
  /** 1-based trace number, used in footer hints. */
  trace?: number;
  /** 1-based span indices to expand into raw calls, or `"all"`. */
  expand?: number[] | "all";
  /** Optional `--file` path to include in footer hints. */
  file?: string;
}

const shellWord = (s: string): string => (/^[\w./:@+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** Human-optimized terminal waterfall view of a trace's grouped spans. */
export function renderHuman(record: TraceRecord, view: HumanView, options: HumanRenderOptions = {}): string {
  const all = numberedCalls(record);
  const handles = new Map(all.map((n, i) => [n, i + 1]));
  const resolved = resolveHumanSpans(record, view);
  const total = traceTotalMs(record);
  const missing = uncoveredHandles(record, view);
  const covered = all.length - missing.length;
  const expandSet = options.expand === "all" ? null : new Set(options.expand ?? []);
  const expanded = (idx: number): boolean => options.expand === "all" || (expandSet?.has(idx) ?? false);

  const out: string[] = [];
  out.push(`${headline(record)}   ${fmtMs(total)}   ${resolved.length} ${resolved.length === 1 ? "span" : "spans"} (${covered}/${all.length} calls)`);
  if (view.summary) out.push(view.summary);

  // Align right-hand telemetry columns cleanly across spans.
  const rows = resolved.map((r) => {
    const badges: string[] = [];
    if (r.effectiveStatus === "error") badges.push("error");
    else if (r.effectiveStatus === "warn") badges.push("warn");
    if (r.edges > 0) badges.push(r.failedEdges > 0 ? `${r.edges} HTTP, ${r.failedEdges} failed` : `${r.edges} HTTP`);
    const tag = badges.length ? `  [${badges.join(" · ")}]` : "";
    const left = `  [${r.index}] ${r.span.title}${tag}`;
    const range = formatHandles(r.span.calls);
    const dur = fmtMs(r.dur);
    const pct = `${Math.min(100, Math.round((r.dur / total) * 100))}%`;
    const bar = asciiBar(r.start, r.end, total);
    return { r, left, range, dur, pct, bar };
  });

  const maxLeft = Math.min(64, rows.reduce((m, row) => Math.max(m, row.left.length), 0));
  const maxRange = rows.reduce((m, row) => Math.max(m, row.range.length), 0);
  const maxDur = rows.reduce((m, row) => Math.max(m, row.dur.length), 0);

  for (const { r, left, range, dur, pct, bar } of rows) {
    out.push("");
    const pad = left.length < maxLeft ? " ".repeat(maxLeft - left.length) : "";
    out.push(`${left}${pad}  ${range.padStart(maxRange)}  ${dur.padStart(maxDur)}  ${pct.padStart(4)}  ${bar}`);
    if (r.span.description) out.push(`      ${r.span.description}`);
    if (expanded(r.index)) {
      if (r.span.details) {
        out.push("");
        for (const line of r.span.details.split("\n")) out.push(line ? `      ${line}` : "");
        out.push("");
      }
      const inSpan = new Set(r.nodes);
      const printNode = (node: TraceNode, depth: number): void => {
        const indent = "      " + "  ".repeat(depth);
        const h = handles.get(node)!;
        const loc = where(node) ? ` ${where(node)}` : "";
        const outcome = node.err !== undefined ? ` ✗ ${node.err}` : node.ret !== undefined && node.ret !== "undefined" ? ` → ${node.ret}` : "";
        out.push(`${indent}#${h} ${node.fn.name}${loc}(${inner(node.args)})${outcome}  ${fmtMs(node.dur)}`);
        for (const e of node.edges ?? []) {
          out.push(`${indent}  ${edgeLine(e, 0)}`);
          for (const line of bodyLines(e, e.error !== undefined || (e.status ?? 0) >= 400 ? 800 : 250)) out.push(`${indent}    ${line}`);
        }
        for (const child of node.children) if (inSpan.has(child)) printNode(child, depth + 1);
        for (const group of node.hidden ?? []) {
          out.push(`${indent}  ${group.fn.name} ×${group.calls}  ${fmtMs(group.ms)}`);
        }
      };
      for (const root of r.roots) printNode(root, 0);
    }
  }

  if (missing.length) out.push("", `  Ungrouped calls: ${formatHandles(missing)}`);
  const traceArg = options.trace === undefined ? "" : ` ${options.trace}`;
  const flag = options.file ? ` --file ${shellWord(options.file)}` : "";
  out.push("", `pinpoint human${traceArg} --expand 1${flag}   unfold a span  |  pinpoint show${traceArg}${flag}   raw tree`);
  return out.join("\n");
}

/** A concise prompt for a coding agent to group a trace into human-readable spans. */
export function renderHumanPrompt(record: TraceRecord, options: { trace: number; file?: string; dir?: string }): string {
  const flag = options.file ? ` --file ${shellWord(options.file)}` : "";
  const started = new Date(record.wall).toTimeString().slice(0, 8);
  const whereDir = options.dir ? ` in ${options.dir}` : "";
  return [
    `Create a human-readable span view for Pinpoint trace ${options.trace} (${headline(record)}, started ${started}).`,
    `Inspect${whereDir} with \`pinpoint show ${options.trace}${flag}\` (and \`pinpoint call ${options.trace} <n>${flag}\` where needed), then group its calls into named spans with \`pinpoint human ${options.trace}${flag}\` (run \`pinpoint human --help\` for the JSON schema).`,
  ].join("\n");
}
