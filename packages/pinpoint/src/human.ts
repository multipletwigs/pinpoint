import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { HumanView } from "./types.ts";
import { traceKey } from "./view/human.ts";
import type { TraceHeader } from "./view/tracefile.ts";

interface HumanStoreFile {
  version: 1;
  traces: Record<string, HumanView>;
}

/** The human-view sidecar file sits beside the trace file, matching `<out>.control.json`. */
export const humanPath = (out: string): string => `${out}.human.json`;

/** Modification timestamp of `<out>.human.json`, or 0 when absent. Fast O(1) change check. */
export function readHumanMtime(out: string): number {
  return statSync(humanPath(out), { throwIfNoEntry: false })?.mtimeMs ?? 0;
}

/** Reads every saved human view for `out`, keyed by `traceKey(header)`. */
export function readHumanStore(out: string): Record<string, HumanView> {
  try {
    const parsed = JSON.parse(readFileSync(humanPath(out), "utf8")) as Partial<HumanStoreFile>;
    if (parsed && typeof parsed.traces === "object" && parsed.traces !== null) return parsed.traces;
    return {};
  } catch {
    return {};
  }
}

/** Writes the human-view store atomically; removes the file when empty. */
export function writeHumanStore(out: string, traces: Record<string, HumanView>): void {
  const file = humanPath(out);
  if (!Object.keys(traces).length) {
    rmSync(file, { force: true });
    return;
  }
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ version: 1, traces } satisfies HumanStoreFile, null, 1)}\n`);
  renameSync(temp, file);
}

export function getHumanView(out: string, header: TraceHeader): HumanView | undefined {
  return readHumanStore(out)[traceKey(header)];
}

export function setHumanView(out: string, header: TraceHeader, view: HumanView): void {
  const store = readHumanStore(out);
  store[traceKey(header)] = view;
  writeHumanStore(out, store);
}

export function deleteHumanView(out: string, header: TraceHeader): boolean {
  const store = readHumanStore(out);
  const key = traceKey(header);
  if (!(key in store)) return false;
  delete store[key];
  writeHumanStore(out, store);
  return true;
}

export function clearHumanStore(out: string): void {
  rmSync(humanPath(out), { force: true });
}

export function pruneHumanStore(out: string, keepKeys: Set<string>): void {
  if (!readHumanMtime(out)) return;
  const store = readHumanStore(out);
  let changed = false;
  for (const key of Object.keys(store)) {
    if (!keepKeys.has(key)) {
      delete store[key];
      changed = true;
    }
  }
  if (changed) writeHumanStore(out, store);
}
