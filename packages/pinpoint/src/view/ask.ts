import type { TraceRecord } from "../types.ts";
import { headline, where as sourceLocation } from "./shared.ts";
import { numberedCalls } from "./tree.ts";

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
 * A compact reference to paste into a coding agent: the question, the trace number (and picked
 * call handles), and the `pinpoint` command so the agent can inspect the trace itself.
 */
export function renderAsk(record: TraceRecord, options: AskOptions): string {
  const { trace } = options;
  const flag = options.file ? ` --file ${shellWord(options.file)}` : "";
  // The same local time "pinpoint list" prints, which still identifies the trace if a clear renumbers it.
  const started = new Date(record.wall).toTimeString().slice(0, 8);
  const what = `Pinpoint trace ${trace} (${headline(record)}, started ${started})`;
  const where = options.dir ? ` in ${options.dir}` : "";
  const out: string[] = [];
  const question = options.question?.trim();
  if (question) out.push(question, "");

  const calls = numberedCalls(record);
  // In the order the trace lists them, whatever order they were picked in.
  const picked = [...new Set(options.calls ?? [])].filter((n) => calls[n - 1]).sort((x, y) => x - y);
  if (picked.length) {
    const label = (n: number): string => {
      const call = calls[n - 1]!;
      const detail = [call.fn.name, sourceLocation(call)].filter(Boolean).join(" at ");
      return detail ? `#${n} (${detail})` : `#${n}`;
    };
    const names = picked.map(label);
    const which = picked.length === 1 ? `call ${names[0]}` : `calls ${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
    out.push(`Look at ${which} of ${what}.`);
    const inspect =
      picked.length === 1
        ? `\`pinpoint call ${trace} ${picked[0]}${flag}\` or \`pinpoint show ${trace}${flag}\``
        : picked.length <= 3
          ? `${picked.map((n) => `\`pinpoint call ${trace} ${n}${flag}\``).join(", ")} or \`pinpoint show ${trace}${flag}\``
          : `\`pinpoint show ${trace}${flag}\` and \`pinpoint call ${trace} <n>${flag}\``;
    out.push(`Inspect${where} with ${inspect}.`);
  } else {
    out.push(`Look at ${what}.`);
    out.push(`Inspect${where} with \`pinpoint show ${trace}${flag}\`.`);
  }
  return out.join("\n");
}
