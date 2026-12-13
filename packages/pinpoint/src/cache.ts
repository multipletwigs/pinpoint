import { hash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Plan } from "./transform.ts";

const KEEP_DAYS = 14;
const SAVE_DELAY_MS = 200;

interface Entry {
  plan: Plan;
  /** Day number (days since 1970) this entry was last used. */
  used: number;
}

interface CacheFile {
  /** Identifies the transform code that made the plans. A different build ignores the file. */
  stamp: string;
  entries: Record<string, Entry>;
}

export interface PlanCache {
  /** Key for one exact source text of one file. */
  key(src: string, file: string): string;
  get(key: string): Plan | undefined;
  set(key: string, plan: Plan): void;
  /** Writes the file now if anything changed. */
  save(): void;
}

const today = (): number => Math.floor(Date.now() / 86_400_000);

/** Size and modification time of the built transform module: changes whenever the recorder is rebuilt or upgraded. */
const transformStamp = (): string => {
  const file = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./transform.ts" : "./transform.js", import.meta.url));
  const { size, mtimeMs } = statSync(file);
  return `${size}:${mtimeMs}`;
};

/**
 * Default cache directory: `.cache/pinpoint` inside the nearest `node_modules` at or above `root`.
 * That directory already holds code the process runs, so cached edits there need no extra trust.
 * Without one there is no cache.
 */
export function defaultCacheDir(root: string): string | undefined {
  for (let dir = root; ; dir = path.dirname(dir)) {
    const modules = path.join(dir, "node_modules");
    if (existsSync(modules)) return path.join(modules, ".cache", "pinpoint");
    if (dir === path.dirname(dir)) return undefined;
  }
}

/**
 * Plans kept in one JSON file, so a later start rewrites files without parsing them. A plan is
 * only ever used for the exact text it was made from: the key is a hash of that text, the file
 * path and the root.
 */
export function openPlanCache(dir: string | undefined, root: string): PlanCache {
  const file = dir === undefined ? undefined : path.join(dir, "plans.json");
  let entries: Record<string, Entry> | undefined;
  let stamp = "";
  let dirty = false;
  let timer: NodeJS.Timeout | undefined;

  const load = (): Record<string, Entry> => {
    if (entries) return entries;
    entries = {};
    if (file === undefined) return entries;
    stamp = transformStamp();
    try {
      const stored = JSON.parse(readFileSync(file, "utf8")) as CacheFile;
      if (stored.stamp === stamp) entries = stored.entries;
    } catch {
      // Missing or unreadable: start empty.
    }
    return entries;
  };

  const save = (): void => {
    clearTimeout(timer);
    if (!dirty || file === undefined || !entries) return;
    dirty = false;
    const oldest = today() - KEEP_DAYS;
    const kept: Record<string, Entry> = {};
    for (const [key, entry] of Object.entries(entries)) if (entry.used >= oldest) kept[key] = entry;
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      // Write then rename, so another process never reads half a file.
      const temp = `${file}.${process.pid}.tmp`;
      writeFileSync(temp, JSON.stringify({ stamp, entries: kept } satisfies CacheFile));
      renameSync(temp, file);
    } catch {
      // The cache is only a speed-up: a read-only directory must not break the app.
    }
  };

  const touch = (): void => {
    dirty = true;
    clearTimeout(timer);
    timer = setTimeout(save, SAVE_DELAY_MS);
    timer.unref();
  };

  return {
    key: (src, sourceFile) => hash("sha1", `${root}\0${sourceFile}\0${src}`, "base64url"),
    get(key) {
      const entry = load()[key];
      if (!entry) return undefined;
      if (entry.used !== today()) {
        entry.used = today();
        touch();
      }
      return entry.plan;
    },
    set(key, plan) {
      load()[key] = { plan, used: today() };
      touch();
    },
    save,
  };
}
