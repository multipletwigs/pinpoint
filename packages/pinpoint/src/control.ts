import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Inbound } from "./types.ts";

/** A request, written by `pinpoint detail`, for more (or less) detail on the next matching traces. */
export interface DetailRule {
  /** Only traces whose request URL contains this. */
  url?: string;
  /** Only traces recorded by the app with this name. */
  app?: string;
  /**
   * Write every call under functions with this name (or `file:line`) in full; the rest of the
   * trace as usual. The rule only applies to, and is only used up by, a trace that calls one.
   */
  fn?: string;
  /** `full`: write every call (of the whole trace, or under `fn`). `spine`: the default keep rule. */
  detail: "full" | "spine";
  /** Keep calls at least this slow, in place of the recorder's default. */
  minMs?: number;
  /** How many more traces this rule applies to. It is removed at 0. */
  remaining: number;
}

/** The control file sits next to the trace file, so the CLI and a running recorder agree on where it is. */
export const controlPath = (out: string): string => `${out}.control.json`;

/** What the CLI and the viewer ask of running recorders. */
export interface Control {
  rules: DetailRule[];
  /** Apps whose traces are not written for now (`pinpoint pause`). */
  paused: string[];
}

export function readControl(out: string): Control {
  try {
    const stored = JSON.parse(readFileSync(controlPath(out), "utf8")) as Partial<Control>;
    return { rules: Array.isArray(stored.rules) ? stored.rules : [], paused: Array.isArray(stored.paused) ? stored.paused.filter((app) => typeof app === "string") : [] };
  } catch {
    return { rules: [], paused: [] };
  }
}

export function writeControl(out: string, control: Control): void {
  const file = controlPath(out);
  if (!control.rules.length && !control.paused.length) {
    rmSync(file, { force: true });
    return;
  }
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ rules: control.rules, ...(control.paused.length ? { paused: control.paused } : {}) }, null, 1)}\n`);
  renameSync(temp, file);
}

export const readRules = (out: string): DetailRule[] => readControl(out).rules;
export const writeRules = (out: string, rules: DetailRule[]): void => writeControl(out, { ...readControl(out), rules });

/** Stops (or starts again) the writing of one app's traces. Returns the apps now paused. A running recorder sees it at its next trace. */
export function setPaused(out: string, app: string, paused: boolean): string[] {
  const control = readControl(out);
  control.paused = control.paused.filter((name) => name !== app);
  if (paused) control.paused.push(app);
  writeControl(out, control);
  return control.paused;
}

export const describeRule = (rule: DetailRule): string =>
  [
    rule.fn ? `full under ${rule.fn}` : rule.detail,
    rule.minMs !== undefined ? `min ${rule.minMs}ms` : "",
    rule.app ? `app ${rule.app}` : "",
    rule.url ? `url contains "${rule.url}"` : "",
    rule.fn ? `next trace that calls ${rule.fn}` : rule.url || rule.app ? "" : "any trace",
    `${rule.remaining} more`,
  ]
    .filter(Boolean)
    .join(", ");

/**
 * For the recorder, asked once per trace about to be written: `"paused"` when this app's traces
 * are not being written, else the first rule that matches, which is counted as used. The file
 * is only read when it has changed, so a trace with nothing asked of it costs one stat.
 */
export function createRuleSource(out: string, app?: string): (inbound: Inbound | undefined, calls: (fn: string) => boolean) => DetailRule | "paused" | undefined {
  let control: Control = { rules: [], paused: [] };
  let seen = -1;
  return (inbound, calls) => {
    const mtime = statSync(controlPath(out), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (mtime !== seen) {
      seen = mtime;
      control = mtime ? readControl(out) : { rules: [], paused: [] };
    }
    // A paused app uses no rule up: the rule waits for a trace that is written.
    if (app !== undefined && control.paused.includes(app)) return "paused";
    const rule = control.rules.find(
      (r) => r.remaining > 0 && (r.app === undefined || r.app === app) && (r.url === undefined || inbound?.url.includes(r.url)) && (r.fn === undefined || calls(r.fn)),
    );
    if (!rule) return undefined;
    rule.remaining--;
    try {
      // Read again first: another process may have paused an app since.
      writeControl(out, { paused: readControl(out).paused, rules: control.rules.filter((r) => r.remaining > 0) });
      seen = statSync(controlPath(out), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    } catch {
      // A rule that cannot be counted down still applies to this trace.
    }
    return rule;
  };
}
