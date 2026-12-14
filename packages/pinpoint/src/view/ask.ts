import type { TraceNode, TraceRecord } from "../types.ts";
import { headline } from "./shared.ts";
import { numberedCalls, renderCall, renderTree } from "./tree.ts";

/** Characters of each value of the call that go into the message; the commands under it print the rest. */
const VALUE = 1500;
/** Characters of a trace's tree that go into the message. */
const TREE = 6000;
/** The least of each value shown when several calls are picked. */
const MIN_VALUE = 300;

export interface AskOptions {
  /** The trace's number in `pinpoint list`. */
  trace: number;
  /** The calls the question is about, by handle; with none it is about the whole trace. */
  calls?: number[];
  /** What the person wants to know. */
  question?: string;
  /** The trace file, when it is not the one `pinpoint` reads by default: added to each command as `--file`. */
  file?: string;
  /** The directory the trace file belongs to (a worktree), named as where to run the commands. */
  dir?: string;
}

const shellWord = (s: string): string => (/^[\w./:@+-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/**
 * A message to paste into a coding agent: the question, the trace or call it is about as recorded,
 * and the commands that read the rest. It is what the viewer copies for a picked trace or call.
 */
export function renderAsk(record: TraceRecord, options: AskOptions): string {
  const { trace } = options;
  const flag = options.file ? ` --file ${shellWord(options.file)}` : "";
  // The same local time "pinpoint list" prints, which still names the trace after a clear renumbers it.
  const started = new Date(record.wall).toTimeString().slice(0, 8);
  const what = `trace ${trace} (${headline(record)}, started ${started})`;
  const more = options.dir ? `To read more, in ${options.dir}:` : "To read more:";
  const out: string[] = [];
  const question = options.question?.trim();
  if (question) out.push(question, "");

  const calls = numberedCalls(record);
  // In the order the trace lists them, whatever order they were picked in.
  const picked = [...new Set(options.calls ?? [])].filter((n) => calls[n - 1]).sort((x, y) => x - y);
  if (picked.length) {
    const names = picked.map((n) => `#${n}`);
    const which = picked.length === 1 ? `call ${names[0]}` : `calls ${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    out.push(`This is about ${which} of ${what}, recorded by Pinpoint:`);
    // Several calls share the room one would have.
    const max = picked.length === 1 ? VALUE : Math.max(MIN_VALUE, Math.round((VALUE * 2) / picked.length));
    let inside = 0;
    for (const n of picked) {
      const node = calls[n - 1]!;
      out.push("", renderCall(record, n, { max }));
      const callers = callersOf(record.tree, node);
      if (callers.length) out.push(`called from: ${callers.map((c) => `#${calls.indexOf(c) + 1} ${c.fn.name}`).join(" › ")}`);
      inside += node.children.length + (node.hiddenCalls ?? 0);
    }
    const one = picked.length === 1 ? picked[0] : undefined;
    out.push(
      "",
      more,
      ...(inside ? [`  pinpoint show ${trace} --under ${one ?? "<n>"}${flag}    what ${one === undefined ? "call #n" : "it"} called`] : []),
      `  pinpoint call ${trace} <n>${flag}    any ${one === undefined ? "" : "other "}call #n in full`,
      `  pinpoint show ${trace}${flag}    the whole trace`,
    );
  } else {
    const tree = renderTree(record, { handles: true, compact: true, summary: true });
    out.push(`This is about ${what}, recorded by Pinpoint:`, "");
    if (tree.length <= TREE) out.push(tree);
    else {
      const lines = tree.split("\n");
      let size = 0;
      let kept = 0;
      while (kept < lines.length && size + lines[kept]!.length + 1 <= TREE) size += lines[kept++]!.length + 1;
      out.push(...lines.slice(0, kept), `(${lines.length - kept} more lines; "pinpoint show ${trace}${flag}" prints them all)`);
    }
    out.push("", more, `  pinpoint call ${trace} <n>${flag}    call #n in full: arguments, result, request and response bodies`, `  pinpoint show ${trace} --under <n>${flag}    only call #n and what it called`);
  }
  out.push(`"pinpoint --help" explains the output and the other commands.`);
  return out.join("\n");
}

/** The calls `node` was made under, outermost first. */
function callersOf(root: TraceNode, node: TraceNode): TraceNode[] {
  const path: TraceNode[] = [];
  const visit = (n: TraceNode): boolean => {
    if (n === node) return true;
    path.push(n);
    if (n.children.some(visit)) return true;
    path.pop();
    return false;
  };
  visit(root);
  return path;
}
