import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Project } from "./project.ts";

/**
 * The Go recorder this CLI runs: the newest release with the CLI's major and minor version. Those
 * two are the same for Node.js and Go; the last number is each one's own.
 */
export const GO_VERSION = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version.split(".", 2).join(".");

/** What `go install` installs. Go has the major version in the path. */
export const COMMAND = `usepinpoint.dev/go/v${GO_VERSION.split(".")[0]}/cmd/pinpoint-go`;
const DAY = 24 * 60 * 60 * 1000;
const EXE = process.platform === "win32" ? ".exe" : "";

/**
 * Whether `pinpoint run <command>` may start Go code: `"go"` in pinpoint.json if it is set, else
 * whether the command is Go's own or the recorded code belongs to a Go module.
 */
export function usesGo(command: string, project: Project | undefined): boolean {
  if (project?.go !== undefined) return project.go;
  if (["go", "air"].includes(path.basename(command, EXE))) return true;
  if (!project) return false;
  const stop = path.dirname(project.file);
  const dirs = project.apps ? Object.values(project.apps).map((app) => app.dirs[0]!) : [project.root ?? stop];
  return dirs.some((dir) => inGoModule(dir, stop));
}

/** Whether `from` or a directory above it, up to `stop`, has a go.mod. */
function inGoModule(from: string, stop: string): boolean {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, "go.mod"))) return true;
    if (dir === stop || dir === path.dirname(dir)) return false;
  }
}

/** The directory Go calls os.UserCacheDir, where the recorder keeps its own files too. */
function cacheDir(): string {
  const base =
    process.platform === "win32" ? process.env.LOCALAPPDATA
    : process.platform === "darwin" ? path.join(os.homedir(), "Library/Caches")
    : process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return path.join(base || os.tmpdir(), "pinpoint-go");
}

/** Runs a program and returns what it printed. A failure throws with the program's own message. */
function output(program: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): string {
  try {
    return execFileSync(program, args, { ...options, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (error) {
    const { code, stderr, message } = error as NodeJS.ErrnoException & { stderr?: string };
    throw new Error(code === "ENOENT" ? `${program} is not installed or not on PATH` : stderr?.trim() || message);
  }
}

/** The recorder's program: this checkout's, a matching one on PATH, or the cached one, which is installed on first use and brought up to date once a day. */
function recorder(): string {
  // The recorder is built for this machine, whatever the app is being built for.
  const env: NodeJS.ProcessEnv = { ...process.env, GOFLAGS: "" };
  delete env.GOOS;
  delete env.GOARCH;

  const checkout = fileURLToPath(new URL("../../../go", import.meta.url));
  if (existsSync(path.join(checkout, "cmd/pinpoint-go/main.go"))) {
    const bin = path.join(checkout, "bin", `pinpoint-go${EXE}`);
    output("go", ["build", "-buildvcs=false", "-o", bin, "./cmd/pinpoint-go"], { cwd: checkout, env });
    return bin;
  }

  try {
    if (output("pinpoint-go", ["version"]).startsWith(`pinpoint-go ${GO_VERSION}.`)) return "pinpoint-go";
  } catch {
    // None on PATH, which is the usual case.
  }

  const bin = path.join(cacheDir(), `pinpoint-go-${GO_VERSION}${EXE}`);
  const cached = statSync(bin, { throwIfNoEntry: false });
  if (cached && Date.now() - cached.mtimeMs < DAY) return bin;
  if (!cached) console.error(`pinpoint: installing pinpoint-go ${GO_VERSION} (once)`);
  try {
    install(bin, env);
  } catch (error) {
    if (!cached) throw error;
    // Offline, most likely: the one there still works. Try again tomorrow.
    utimesSync(bin, new Date(), new Date());
  }
  return bin;
}

/** Installs the newest matching recorder as `bin`. */
function install(bin: string, env: NodeJS.ProcessEnv): void {
  mkdirSync(path.dirname(bin), { recursive: true });
  // Installed beside its final place and renamed, so a stopped install never leaves half a program.
  const temp = mkdtempSync(path.join(path.dirname(bin), "install-"));
  const get = (version: string) => output("go", ["install", `${COMMAND}@v${version}`], { env: { ...env, GOBIN: temp } });
  try {
    try {
      get(GO_VERSION);
    } catch (error) {
      // Go's proxy lists a new version some minutes after it can serve it by its exact number.
      if (!(error as Error).message.includes("no matching versions")) throw error;
      get(`${GO_VERSION}.0`);
    }
    renameSync(path.join(temp, `pinpoint-go${EXE}`), bin);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/** The directory with the recorder's `go`, to put first on PATH. Throws, with the reason, if there is no recorder to run. */
export const goShimDir = (): string => output(recorder(), ["shim-dir"]);
