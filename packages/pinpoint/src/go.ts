import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Project } from "./project.ts";

/**
 * The release of the Go recorder this CLI runs. It has its own version and is not in the npm
 * package: tag `packages/pinpoint-go/v<version>` first, then change this.
 */
export const GO_RECORDER = "0.2.0";

const COMMAND = "github.com/multipletwigs/pinpoint/packages/pinpoint-go/cmd/pinpoint-go";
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

/** The recorder's program: this checkout's, an installed one of the right version, or the cached one, installed on first use. */
function recorder(): string {
  // The recorder is built for this machine, whatever the app is being built for.
  const env: NodeJS.ProcessEnv = { ...process.env, GOFLAGS: "" };
  delete env.GOOS;
  delete env.GOARCH;

  const checkout = fileURLToPath(new URL("../../pinpoint-go", import.meta.url));
  if (existsSync(path.join(checkout, "go.mod"))) {
    const bin = path.join(checkout, "bin", `pinpoint-go${EXE}`);
    output("go", ["build", "-buildvcs=false", "-o", bin, "./cmd/pinpoint-go"], { cwd: checkout, env });
    return bin;
  }

  try {
    if (output("pinpoint-go", ["version"]) === `pinpoint-go ${GO_RECORDER}`) return "pinpoint-go";
  } catch {
    // None on PATH, which is the usual case.
  }

  const cache = cacheDir();
  const bin = path.join(cache, `pinpoint-go-${GO_RECORDER}${EXE}`);
  if (existsSync(bin)) return bin;
  console.error(`pinpoint: installing the Go recorder ${GO_RECORDER} (once)`);
  mkdirSync(cache, { recursive: true });
  // Installed beside its final place and renamed, so a stopped install never leaves half a program.
  const temp = mkdtempSync(path.join(cache, "install-"));
  try {
    output("go", ["install", `${COMMAND}@v${GO_RECORDER}`], { env: { ...env, GOBIN: temp } });
    renameSync(path.join(temp, `pinpoint-go${EXE}`), bin);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return bin;
}

/** The directory with the recorder's `go`, to put first on PATH. Throws, with the reason, if there is no recorder to run. */
export const goShimDir = (): string => output(recorder(), ["shim-dir"]);
