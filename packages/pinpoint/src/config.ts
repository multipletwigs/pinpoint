import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { defaultCacheDir } from "./cache.ts";
import { findProject, type App, type Project } from "./project.ts";

export type SyncContext = "none" | "root" | "every";
export type Snapshot = "ref" | "call";
export type Detail = "spine" | "full";

export interface Config {
  /** False when pinpoint.json registers apps and this process is none of them: nothing is recorded. */
  enabled: boolean;
  /** Names this process in every trace it writes, so several apps can share one trace file. */
  app: string | undefined;
  /** File paths in traces are relative to this: the directory that holds every entry of `roots`. */
  root: string;
  /** Only code under these directories is recorded. */
  roots: string[];
  /**
   * Where a bundler may write the code that actually runs (Next.js writes it to `.next`): the
   * app's package. A file loaded from here is recorded if its source map names files under `roots`.
   */
  bundles: string[];
  out: string;
  quietMs: number;
  snapshot: Snapshot;
  syncContext: SyncContext;
  capBits: number;
  detail: Detail;
  minMs: number;
  /** Where rewrite plans are cached; undefined for no cache. */
  cacheDir: string | undefined;
}

/** The `name` in the package.json nearest to the script being run, without its npm scope. */
function packageName(script: string | undefined): string | undefined {
  if (!script) return undefined;
  for (let dir = path.dirname(path.resolve(script)); ; dir = path.dirname(dir)) {
    try {
      const name = (JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as { name?: unknown }).name;
      if (typeof name === "string" && name) return name.replace(/^@[^/]+\//, "");
    } catch {
      // No readable package.json here; look one directory up.
    }
    if (dir === path.dirname(dir)) return undefined;
  }
}

const inside = (dir: string, parent: string): boolean => dir === parent || dir.startsWith(parent + path.sep);

/**
 * Which registered app this process is: one whose home (the package its first directory is in)
 * holds the working directory. An app with a `script` is only a match when that
 * package script started this process, and then wins over one without; after that the deepest
 * directory wins, then the first listed.
 */
function registeredApp(apps: Record<string, App>, cwd: string, script: string | undefined): string | undefined {
  let best: string | undefined;
  const better = (app: App, than: App): boolean =>
    (app.script !== undefined) !== (than.script !== undefined) ? app.script !== undefined : app.home.length > than.home.length;
  for (const [name, app] of Object.entries(apps)) {
    if (!inside(cwd, app.home) || (app.script !== undefined && app.script !== script)) continue;
    if (best === undefined || better(app, apps[best]!)) best = name;
  }
  return best;
}

/** The deepest directory that holds all of `dirs`. */
function commonDir(dirs: string[]): string {
  let common = dirs[0]!;
  for (const dir of dirs) while (!inside(dir, common)) common = path.dirname(common);
  return common;
}

const real = (dir: string): string => {
  const resolved = path.resolve(dir);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
};

/** Settings for this process: the nearest pinpoint.json, over the defaults. */
export function readConfig(project: Project | undefined = findProject()): Config {
  const registered = project?.apps ? registeredApp(project.apps, process.cwd(), process.env.npm_lifecycle_event) : undefined;
  const roots = registered ? project!.apps![registered]!.dirs.map(real) : [real(project?.root ?? process.cwd())];
  const root = commonDir(roots);
  return {
    enabled: !project?.apps || registered !== undefined,
    app: registered || packageName(process.argv[1]),
    root,
    roots,
    bundles: [real(registered ? project!.apps![registered]!.home : process.cwd())],
    out: path.resolve(project?.out ?? "traces.jsonl"),
    quietMs: 30,
    snapshot: "ref",
    syncContext: "root",
    capBits: 20,
    // The default for every trace; "pinpoint detail" changes it for the next ones without a restart.
    detail: "spine",
    minMs: 5,
    cacheDir: defaultCacheDir(root),
  };
}
