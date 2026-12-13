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

export function readRules(out: string): DetailRule[] {
  try {
    const stored = JSON.parse(readFileSync(controlPath(out), "utf8")) as { rules?: DetailRule[] };
    return Array.isArray(stored.rules) ? stored.rules : [];
  } catch {
    return [];
  }
}

export function writeRules(out: string, rules: DetailRule[]): void {
  const file = controlPath(out);
  if (!rules.length) {
    rmSync(file, { force: true });
    return;
  }
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ rules }, null, 1)}\n`);
  renameSync(temp, file);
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
 * For the recorder: returns the first rule that matches a trace about to be written and counts
 * it as used. The file is only read when it has changed, so a trace with no rules costs one stat.
 */
export function createRuleSource(out: string, app?: string): (inbound: Inbound | undefined, calls: (fn: string) => boolean) => DetailRule | undefined {
  let rules: DetailRule[] = [];
  let seen = -1;
  return (inbound, calls) => {
    const mtime = statSync(controlPath(out), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (mtime !== seen) {
      seen = mtime;
      rules = mtime ? readRules(out) : [];
    }
    const rule = rules.find(
      (r) => r.remaining > 0 && (r.app === undefined || r.app === app) && (r.url === undefined || inbound?.url.includes(r.url)) && (r.fn === undefined || calls(r.fn)),
    );
    if (!rule) return undefined;
    rule.remaining--;
    try {
      writeRules(out, rules.filter((r) => r.remaining > 0));
      seen = statSync(controlPath(out), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    } catch {
      // A rule that cannot be counted down still applies to this trace.
    }
    return rule;
  };
}
