import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Settings from the nearest `pinpoint.json`, with its paths made absolute: what a person sets once.
 * How much a trace holds is not here: an agent changes that on a running app with `pinpoint detail`.
 */
export interface Project {
  /** The file the settings came from. */
  file: string;
  root?: string;
  out?: string;
  /** False: `pinpoint run` leaves AGENTS.md and CLAUDE.md alone. */
  agentRules?: boolean;
  /** Whether `pinpoint run` records Go. Without it, usesGo in go.ts decides. */
  go?: boolean;
  /** Registered apps, by name. */
  apps?: Record<string, App>;
}

const KEYS = new Set(["$schema", "root", "out", "agentRules", "go", "apps"]);

/** What `pinpoint run` writes where there is no pinpoint.json: the defaults, spelled out so they can be changed. */
export const STARTER = `${JSON.stringify({ root: ".", out: "traces.jsonl", agentRules: true }, null, 2)}\n`;

/** Writes STARTER to `dir`/pinpoint.json and returns the project it describes. */
export function createProject(dir: string): Project {
  const file = path.join(dir, "pinpoint.json");
  writeFileSync(file, STARTER, { flag: "wx" });
  return findProject(dir)!;
}

export interface App {
  /** The directories whose code is recorded for this app. */
  dirs: string[];
  /**
   * Where the app's processes are started: the package that holds its first directory (the
   * nearest directory at or above it with a package.json), or that directory if there is none.
   */
  home: string;
  /**
   * The package script that starts this app (`dev`, `dev:worker`). Tells apart apps that share
   * a directory: a process is this app only if that script started it.
   */
  script?: string;
}

/** The nearest directory with a package.json, from `from` up to `stop` (the pinpoint.json directory); `from` if none has one. */
function packageDir(from: string, stop: string): string {
  for (let dir = from; dir.startsWith(stop); dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, "package.json"))) return dir;
    if (dir === stop) break;
  }
  return from;
}

/**
 * Reads `pinpoint.json` from `from` or the nearest directory above it. Paths are relative to that file:
 * `{ "out": ".pinpoint/traces.jsonl", "apps": { "api": ["apps/api", "packages"], "web": "apps/web" } }`,
 * or `{ "root": "src" }` for a single app. An app may also be `{ "dirs": [...], "script": "dev:worker" }`.
 */
export function findProject(from: string = process.cwd()): Project | undefined {
  for (let dir = path.resolve(from); ; dir = path.dirname(dir)) {
    const file = path.join(dir, "pinpoint.json");
    let text: string | undefined;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      // No pinpoint.json here; look one directory up.
    }
    if (text !== undefined) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        throw new Error(`${file} is not valid JSON: ${(error as Error).message}`);
      }
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error(`${file} must hold an object`);
      const project: Project = { file };
      for (const key of ["root", "out"] as const) {
        const value = (parsed as Record<string, unknown>)[key];
        if (value === undefined) continue;
        if (typeof value !== "string" || value === "") throw new Error(`${file}: "${key}" must be a path`);
        project[key] = path.resolve(dir, value);
      }
      const settings = parsed as Record<string, unknown>;
      for (const key of Object.keys(settings)) if (!KEYS.has(key)) throw new Error(`${file}: unknown setting "${key}" (the settings are ${[...KEYS].slice(1).join(", ")})`);
      for (const key of ["agentRules", "go"] as const) {
        const value = settings[key];
        if (value === undefined) continue;
        if (typeof value !== "boolean") throw new Error(`${file}: "${key}" must be true or false`);
        project[key] = value;
      }
      const apps = (parsed as Record<string, unknown>).apps;
      if (apps !== undefined) {
        if (typeof apps !== "object" || apps === null || Array.isArray(apps)) throw new Error(`${file}: "apps" must map app names to directories`);
        project.apps = {};
        for (const [name, value] of Object.entries(apps)) {
          const long = typeof value === "object" && value !== null && !Array.isArray(value) ? (value as { dirs?: unknown; script?: unknown }) : undefined;
          const listed = long ? long.dirs : value;
          const dirs: unknown[] = Array.isArray(listed) ? listed : [listed];
          if (!dirs.length || !dirs.every((d): d is string => typeof d === "string" && d !== "")) {
            throw new Error(`${file}: app "${name}" must be a directory, a list of directories, or { "dirs": [...], "script": "..." }`);
          }
          if (long?.script !== undefined && (typeof long.script !== "string" || long.script === "")) throw new Error(`${file}: app "${name}": "script" must be the name of a package script`);
          const resolved = dirs.map((d) => path.resolve(dir, d));
          project.apps[name] = { dirs: resolved, home: packageDir(resolved[0]!, dir), ...(long?.script !== undefined ? { script: long.script as string } : {}) };
        }
      }
      return project;
    }
    if (dir === path.dirname(dir)) return undefined;
  }
}
