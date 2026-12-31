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
    return { rules: Array.isArray(stored.rules) ? stored.rules.filter((rule) => typeof rule === "object" && rule !== null) : [], paused: Array.isArray(stored.paused) ? stored.paused.filter((app) => typeof app === "string") : [] };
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
  /** Which file `control` was read from. Every write makes a new file, and two can have the same time. */
  let seen: string | undefined;
  /** The file could not be written: rules are counted down in memory until it changes. */
  let stuck = false;
  const isPaused = (): boolean => app !== undefined && control.paused.includes(app);
  const match = (inbound: Inbound | undefined, calls: (fn: string) => boolean): DetailRule | undefined =>
    control.rules.find(
      (r) => r.remaining > 0 && (r.app === undefined || r.app === app) && (r.url === undefined || inbound?.url.includes(r.url)) && (r.fn === undefined || calls(r.fn)),
    );
  return (inbound, calls) => {
    const stat = statSync(controlPath(out), { throwIfNoEntry: false });
    const now = stat ? `${stat.mtimeMs} ${stat.ino} ${stat.size}` : "";
    if (now !== seen) {
      seen = now;
      stuck = false;
      control = stat ? readControl(out) : { rules: [], paused: [] };
    }
    // A paused app uses no rule up: the rule waits for a trace that is written.
    if (isPaused()) return "paused";
    if (!match(inbound, calls)) return undefined;
    if (!stuck) {
      // Read again before writing: since the last read an app may have been paused, a rule added,
      // or this one used up by another process. Without a lock two processes can still use the
      // same rule in the moment before the write; that costs one more detailed trace.
      control = readControl(out);
      // The next trace reads the file again: what is written here may be replaced at once.
      seen = undefined;
      if (isPaused()) return "paused";
    }
    const rule = match(inbound, calls);
    if (!rule) return undefined;
    rule.remaining--;
    try {
      writeControl(out, { paused: control.paused, rules: control.rules.filter((r) => r.remaining > 0) });
    } catch {
      // A rule that cannot be counted down in the file still applies to this trace.
      stuck = true;
      seen = now;
    }
    return rule;
  };
}
