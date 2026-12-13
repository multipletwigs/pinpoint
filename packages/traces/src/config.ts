import path from "node:path";

export type SyncContext = "none" | "root" | "every";
export type Snapshot = "ref" | "call";

export interface Config {
  root: string;
  out: string;
  quietMs: number;
  snapshot: Snapshot;
  syncContext: SyncContext;
  capBits: number;
  dumpDir: string | undefined;
}

const oneOf = <T extends string>(name: string, value: string | undefined, allowed: readonly T[], fallback: T): T => {
  if (value === undefined || value === "") return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new Error(`traces: ${name} must be one of ${allowed.join(", ")}, got "${value}"`);
};

const positiveInt = (name: string, value: string | undefined, fallback: number): number => {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`traces: ${name} must be a positive integer, got "${value}"`);
  return n;
};

export function readConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    root: path.resolve(env.TRACES_ROOT ?? process.cwd()),
    out: path.resolve(env.TRACES_OUT ?? "traces.jsonl"),
    quietMs: positiveInt("TRACES_QUIET_MS", env.TRACES_QUIET_MS, 30),
    snapshot: oneOf("TRACES_SNAPSHOT", env.TRACES_SNAPSHOT, ["ref", "call"], "ref"),
    syncContext: oneOf("TRACES_SYNC_CONTEXT", env.TRACES_SYNC_CONTEXT, ["none", "root", "every"], "root"),
    capBits: positiveInt("TRACES_CAP_BITS", env.TRACES_CAP_BITS, 20),
    dumpDir: env.TRACES_DUMP || undefined,
  };
}
