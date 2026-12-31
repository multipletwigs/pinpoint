import { existsSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TraceMeta } from "./types.ts";

/**
 * Where an app's recorder statistics and function table go. Each app has a file of its own, so
 * apps that share a trace file do not write over each other. The Go recorder names it the same
 * way (`metaPath` in go/rt/runtime.go). A dot in the name is replaced too: `clear` can then tell
 * an app of this trace file from the unnamed app of another one beside it.
 */
export const metaPath = (out: string, app: string | undefined): string => `${out}${app ? `.${app.replace(/[^A-Za-z0-9_-]/gu, "_")}` : ""}.meta.json`;

/** For the recorder. A file that cannot be written is not the app's problem. */
export function writeMeta(out: string, app: string | undefined, meta: TraceMeta): void {
  // A process that ran none of the app's code (npm starting the app) would hide what the app wrote.
  if (!meta.stats.files) return;
  const file = metaPath(out, app);
  const temp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(meta, null, 1));
    renameSync(temp, file);
  } catch {
    // The next write may work.
  }
}

/** Deletes the files of every app that wrote to this trace file, and of no other trace file. */
export function clearMeta(out: string): void {
  rmSync(metaPath(out, undefined), { force: true });
  const dir = path.dirname(out);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const prefix = `${path.basename(out)}.`;
  const suffix = ".meta.json";
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith(suffix) || !/^[A-Za-z0-9_-]+$/.test(name.slice(prefix.length, -suffix.length))) continue;
    // `traces.jsonl.old.meta.json` is app "old", unless there is a trace file `traces.jsonl.old`.
    if (existsSync(path.join(dir, name.slice(0, -suffix.length)))) continue;
    rmSync(path.join(dir, name), { force: true });
  }
}
