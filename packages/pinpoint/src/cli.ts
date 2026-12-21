#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agentRulesFile, writeAgentRules } from "./agents.ts";
import { describeRule, readControl, readRules, setPaused, writeControl, writeRules, type DetailRule } from "./control.ts";
import { clearHumanStore, deleteHumanView, getHumanView, pruneHumanStore, readHumanMtime, readHumanStore, setHumanView } from "./human.ts";
import { createProject, findProject, type Project } from "./project.ts";
import { viewTraces } from "./serve.ts";
import { USAGE, usageOf } from "./usage.ts";
import { clearHint, LARGE, parseArgs, wholeNumber } from "./view/commands.ts";
import { formatHandles, numberedCalls, openTraces, parseHumanInput, READ_COMMANDS, readCommand, renderHuman, selectTraces, size, traceKey, uncoveredHandles, UsageError, type TraceFile } from "./view/index.ts";

const fail = (message: string): never => {
  console.error(`pinpoint: ${message}\nRun "pinpoint --help" for the commands.`);
  process.exit(2);
};

let cachedProject: Project | undefined | null = null;
/** The nearest pinpoint.json: where every setting comes from. Flags win over it. */
const project = (): Project | undefined => {
  if (cachedProject === null) {
    try {
      cachedProject = findProject();
    } catch (error) {
      fail((error as Error).message);
    }
  }
  return cachedProject ?? undefined;
};

const defaultFile = (): string => project()?.out ?? "traces.jsonl";

function hashGoSource(dir: string): string {
  const h = createHash("sha256");
  const walk = (cur: string): void => {
    for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === "bin" || entry.name.startsWith(".")) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name === "go.mod" || (entry.name.endsWith(".go") && !entry.name.endsWith("_test.go"))) {
        h.update(path.relative(dir, full));
        h.update(readFileSync(full));
      }
    }
  };
  walk(dir);
  return h.digest("hex").slice(0, 16);
}

/**
 * Ensures the self-contained `pinpoint-go` binary is available and returns its cached `go` shim
 * directory, or undefined if Go is not installed on this machine.
 */
function resolveGoShimDir(env: NodeJS.ProcessEnv): string | undefined {
  const ext = process.platform === "win32" ? ".exe" : "";
  const runShimDir = (bin: string): string | undefined => {
    try {
      const out = execFileSync(bin, ["shim-dir"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      return out && existsSync(path.join(out, `go${ext}`)) ? out : undefined;
    } catch {
      return undefined;
    }
  };

  // 1. Prefer an explicit binary, local monorepo build, or globally `go install`ed `pinpoint-go`.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const monorepoGoDir = path.resolve(here, "../../pinpoint-go");
  const bundledGoDir = path.resolve(here, "./go-src");
  const monorepoBin = path.join(monorepoGoDir, "bin", `pinpoint-go${ext}`);
  if (existsSync(monorepoBin)) {
    const dir = runShimDir(monorepoBin);
    if (dir) return dir;
  }
  const pathBin = runShimDir(`pinpoint-go${ext}`);
  if (pathBin) return pathBin;

  // 2. Otherwise auto-build once from bundled Go source (only if `go` is installed on the machine).
  const srcDir = existsSync(path.join(bundledGoDir, "go.mod")) ? bundledGoDir : existsSync(path.join(monorepoGoDir, "go.mod")) ? monorepoGoDir : undefined;
  if (!srcDir) return undefined;

  try {
    execFileSync(`go${ext}`, ["version"], { env, stdio: "ignore" });
  } catch {
    return undefined;
  }

  const hash = hashGoSource(srcDir);
  const cacheRoot = path.join(os.tmpdir(), "pinpoint-go-cli", `bin-${hash}`);
  const cachedBin = path.join(cacheRoot, `pinpoint-go${ext}`);
  if (!existsSync(cachedBin)) {
    mkdirSync(cacheRoot, { recursive: true });
    try {
      execFileSync(`go${ext}`, ["build", "-o", cachedBin, "./cmd/pinpoint-go"], { cwd: srcDir, env, stdio: ["ignore", "ignore", "pipe"] });
    } catch {
      return undefined;
    }
  }
  return runShimDir(cachedBin);
}

/** Keeps the Pinpoint block in the project's AGENTS.md or CLAUDE.md current, if it has one. Never stops a run. */
function keepAgentRules(): void {
  if (project()?.agentRules === false) return;
  const file = agentRulesFile(project() ? path.dirname(project()!.file) : process.cwd());
  if (!file) return;
  try {
    const result = writeAgentRules(file);
    if (result !== "unchanged") {
      console.error(`pinpoint: ${result} Pinpoint notes in ${path.relative(process.cwd(), file) || file} for agents ("agentRules": false in pinpoint.json turns this off)`);
    }
  } catch (error) {
    console.error(`pinpoint: could not update ${file}: ${(error as Error).message}`);
  }
}

/**
 * Writes pinpoint.json with the defaults where there is none, so every process run below finds its
 * settings in the same place and a person or agent can see and change them.
 */
function ensureProject(): void {
  if (project()) return;
  try {
    cachedProject = createProject(process.cwd());
    console.error(`pinpoint: wrote pinpoint.json with the default settings ("pinpoint help setup" lists them)`);
  } catch (error) {
    fail(`could not write pinpoint.json: ${(error as Error).message}`);
  }
}

function record(command: string, args: string[]): void {
  ensureProject();
  keepAgentRules();
  const out = path.resolve(defaultFile());
  mkdirSync(path.dirname(out), { recursive: true });

  // A file URL has no spaces or quotes, so it is safe inside NODE_OPTIONS as is.
  const register = new URL("./register.js", import.meta.url).href;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${register}`.trim(),
  };
  const goShimDir = resolveGoShimDir(env);
  if (goShimDir) env.PATH = `${goShimDir}${path.delimiter}${env.PATH ?? ""}`;
  const child = spawn(command, args, { stdio: "inherit", env });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  child.on("error", (error) => {
    console.error(`pinpoint: could not start ${command}: ${error.message}`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
}

/** Past this the reading commands say how large the file is, on stderr, until it is cleared. */

function load(file: string | undefined, quiet = false): TraceFile {
  const target = file ?? defaultFile();
  try {
    const traces = openTraces(target);
    if (!quiet && traces.bytes >= LARGE) console.error(`pinpoint: the trace file holds ${traces.count} traces in ${size(traces.bytes)}. ${clearHint}`);
    return traces;
  } catch (error) {
    // No file yet is the state right after "pinpoint clear": nothing recorded, not an error.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { count: 0, bytes: 0, offset: () => 0, header: missing, record: missing, raw: missing };
    return fail(`cannot read ${target}: ${(error as Error).message}`);
  }
}

const missing = (): never => fail("no traces recorded yet");

function clear(argv: string[]): void {
  const { flags, rest } = parseArgs(argv, ["file", "keep"]);
  if (rest.length) fail(`unexpected argument ${rest[0]}`);
  const file = path.resolve(flags.file ?? defaultFile());
  const keep = wholeNumber("--keep", flags.keep, 1) ?? 0;
  let traces: TraceFile;
  try {
    traces = openTraces(file);
  } catch {
    console.log(`No traces at ${file}.`);
    return;
  }
  const kept = Math.min(keep, traces.count);
  if (kept) {
    const keepKeys = new Set<string>();
    for (let i = traces.count - kept; i < traces.count; i++) keepKeys.add(traceKey(traces.header(i)));
    // The newest traces are copied to a file beside this one, which is then renamed over it, so
    // a reader never sees half a file. A trace the recorder appends meanwhile is lost.
    const temp = `${file}.${process.pid}.tmp`;
    const from = openSync(file, "r");
    const to = openSync(temp, "w");
    const chunk = Buffer.allocUnsafe(4 * 1024 * 1024);
    for (let at = traces.offset(traces.count - kept); at < traces.bytes; ) {
      const got = readSync(from, chunk, 0, Math.min(chunk.length, traces.bytes - at), at);
      if (got <= 0) break;
      writeSync(to, chunk, 0, got);
      at += got;
    }
    closeSync(from);
    closeSync(to);
    renameSync(temp, file);
    pruneHumanStore(file, keepKeys);
  } else {
    rmSync(file, { force: true });
    clearHumanStore(file);
  }
  const after = kept ? statSync(file).size : 0;
  console.log(`Removed ${traces.count - kept} of ${traces.count} traces from ${file} (${size(traces.bytes)} → ${size(after)}).`);
}

function humanSpansFor(file: string): Record<string, number> | undefined {
  if (!readHumanMtime(file)) return undefined;
  const store = readHumanStore(file);
  const counts: Record<string, number> = {};
  for (const [key, view] of Object.entries(store)) counts[key] = view.spans.length;
  return counts;
}

function parseExpand(raw: string | undefined): number[] | "all" | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed === "all") return "all";
  const indices: number[] = [];
  for (const part of trimmed.split(",").map((s) => s.trim()).filter(Boolean)) {
    const n = Number(part);
    if (!Number.isInteger(n) || n < 1) fail(`--expand expects "all" or 1-based span numbers (e.g. 1,3), got "${part}"`);
    indices.push(n);
  }
  if (!indices.length) fail('--expand expects "all" or at least one span number');
  return indices;
}

/**
 * `pinpoint human [<trace>]` saves or displays a human-optimized semantic span view for a trace.
 * Pipe JSON on stdin to save spans atomically; run with no input to read them.
 */
function human(argv: string[]): void {
  const { flags, rest } = parseArgs(argv, ["file", "app", "expand"], ["clear"]);
  if (rest.length > 1) fail(`unexpected argument ${rest[1]}`);
  const target = path.resolve(flags.file ?? defaultFile());
  const file = load(flags.file);
  const which = rest[0] ?? "last";
  const index = selectTraces(file, which, flags.app).at(-1);
  if (index === undefined) return fail(file.count ? `no trace matches "${which}"${flags.app ? ` for app ${flags.app}` : ""} (there are ${file.count}; see "pinpoint list")` : "no traces recorded yet");
  const header = file.header(index);
  const traceNum = index + 1;

  if (flags.clear !== undefined) {
    const removed = deleteHumanView(target, header);
    console.log(removed ? `Cleared human view for trace ${traceNum}.` : `Trace ${traceNum} has no saved human view.`);
    return;
  }

  let payload: string | undefined;
  if (flags.expand === undefined && !process.stdin.isTTY) {
    try {
      const stdinText = readFileSync(0, "utf8");
      if (stdinText.trim()) payload = stdinText;
    } catch {
      // Stdin unavailable or unreadable: fall back to read mode.
    }
  }

  const record = file.record(index);
  if (payload !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(payload);
    } catch (error) {
      return fail(`invalid JSON for pinpoint human: ${(error as Error).message}`);
    }
    let view;
    try {
      view = parseHumanInput(parsed, record);
    } catch (error) {
      return fail((error as Error).message);
    }
    setHumanView(target, header, view);
    const total = numberedCalls(record).length;
    const missing = uncoveredHandles(record, view);
    const covered = total - missing.length;
    console.log(renderHuman(record, view, { trace: traceNum, expand: parseExpand(flags.expand), file: flags.file }));
    console.log(`\nSaved ${view.spans.length} ${view.spans.length === 1 ? "span" : "spans"} for trace ${traceNum} (${covered}/${total} calls covered${missing.length ? `; ungrouped: ${formatHandles(missing)}` : ""}).`);
    return;
  }

  const existing = getHumanView(target, header);
  if (!existing) {
    const fileFlag = flags.file ? ` --file ${flags.file}` : "";
    console.log(`Trace ${traceNum} has no human view yet.\nInspect it with "pinpoint show ${traceNum}${fileFlag}", then pipe span JSON into "pinpoint human ${traceNum}${fileFlag}" (see "pinpoint human --help").`);
    return;
  }
  console.log(renderHuman(record, existing, { trace: traceNum, expand: parseExpand(flags.expand), file: flags.file }));
}

function detail(argv: string[]): void {
  const { flags, rest } = parseArgs(argv, ["file", "url", "fn", "app", "min-ms", "count"]);
  const file = path.resolve(flags.file ?? defaultFile());
  const [level, extra] = rest;
  if (extra !== undefined) fail(`unexpected argument ${extra}`);
  if (level === "off") {
    writeRules(file, []);
    console.log("No detail rules waiting.");
    return;
  }
  if (level !== undefined && level !== "full") fail(`detail takes "full" or "off", got ${level}`);
  const minMs = flags["min-ms"] === undefined ? undefined : Number(flags["min-ms"]);
  if (minMs !== undefined && (!Number.isFinite(minMs) || minMs < 0)) fail("--min-ms must be a number that is 0 or more");
  if (flags.fn !== undefined && level !== "full") fail("--fn needs the level full");
  const rules = readRules(file);
  if (level !== undefined || minMs !== undefined) {
    // One rule per app named, so "--app api,worker --count 2" is two traces from each.
    const apps = flags.app === undefined ? [undefined] : [...new Set(flags.app.split(",").map((a) => a.trim()).filter(Boolean))];
    for (const app of apps) {
      const rule: DetailRule = { detail: level === "full" ? "full" : "spine", remaining: wholeNumber("--count", flags.count, 1) ?? 1 };
      if (flags.url !== undefined) rule.url = flags.url;
      if (flags.fn !== undefined) rule.fn = flags.fn;
      if (app !== undefined) rule.app = app;
      if (minMs !== undefined) rule.minMs = minMs;
      rules.push(rule);
    }
    writeRules(file, rules);
  } else if (flags.url !== undefined || flags.app !== undefined || flags.count !== undefined) fail("say what detail you want: full, or --min-ms");
  console.log(rules.length ? `Detail rules waiting for ${file}:\n${rules.map((r) => `  ${describeRule(r)}`).join("\n")}` : `No detail rules waiting for ${file}.`);
}

/** `pinpoint pause <app>...` stops the writing of those apps' traces; `pinpoint resume [<app>...]` starts it again. */
function pause(argv: string[], paused: boolean): void {
  const { flags, rest } = parseArgs(argv, ["file"]);
  const file = path.resolve(flags.file ?? defaultFile());
  const known = Object.keys(project()?.apps ?? {});
  for (const app of rest) if (paused && known.length && !known.includes(app)) fail(`no app "${app}" in ${project()!.file} (it has ${known.join(", ")})`);
  for (const app of rest) setPaused(file, app, paused);
  // "pinpoint resume" alone starts every app again; "pinpoint pause" alone only lists.
  if (!paused && !rest.length) writeControl(file, { ...readControl(file), paused: [] });
  const now = readControl(file).paused;
  const recording = known.filter((app) => !now.includes(app));
  console.log(
    (now.length ? `Paused, their traces are not written: ${now.join(", ")}.` : "No app is paused.") +
      (recording.length ? `\nRecording: ${recording.join(", ")}.` : "") +
      (now.length ? `\n"pinpoint resume" starts them again; no restart is needed either way.` : ""),
  );
}

/** The port the viewer asks for first. */
const VIEW_PORT = 4747;

function view(argv: string[]): void {
  const { flags, rest } = parseArgs(argv, ["file", "app", "port"], ["no-open"]);
  if (rest.length > 1) fail(`unexpected argument ${rest[1]}`);
  const port = wholeNumber("--port", flags.port, 1);
  if (port !== undefined && port > 65535) fail("--port must be 65535 or less");
  const apps = flags.app === undefined ? undefined : [...new Set(flags.app.split(",").map((s) => s.trim()).filter(Boolean))];
  if (flags.app !== undefined && !apps?.length) fail("--app needs at least one app name");
  let trace: number | undefined;
  if (rest[0] !== undefined) {
    const file = load(flags.file, true);
    let index: number | undefined;
    if (apps?.length) {
      for (const app of apps) {
        const last = selectTraces(file, rest[0], app).at(-1);
        if (last !== undefined && (index === undefined || last > index)) index = last;
      }
    } else index = selectTraces(file, rest[0]).at(-1);
    if (index === undefined) fail(file.count ? `no trace matches "${rest[0]}"${apps?.length ? ` for app ${apps.join(", ")}` : ""} (there are ${file.count}; see "pinpoint list")` : "no traces recorded yet");
    trace = index! + 1;
  }
  viewTraces({
    file: path.resolve(flags.file ?? defaultFile()),
    // An agent the page's commands are pasted to does not have this command's --file.
    explicit: flags.file !== undefined,
    port: port ?? VIEW_PORT,
    fixed: port !== undefined,
    open: flags["no-open"] === undefined,
    trace,
    apps,
  }).catch((error: Error) => fail(error.message));
}

const [command, ...argv] = process.argv.slice(2);
try {
  const wantsHelp = (arg: string | undefined): boolean => arg === "--help" || arg === "-h";
  // "pinpoint help show" and "pinpoint show --help" print one command's part. Not for run: what follows it is the program's.
  const topic = command === "help" ? argv[0] : command !== "run" && argv.some(wantsHelp) ? command : undefined;
  if (topic !== undefined) console.log(usageOf(topic) ?? fail(`no command "${topic}"`));
  else if (command === undefined || command === "help" || wantsHelp(command)) console.log(USAGE);
  else if ((READ_COMMANDS as readonly string[]).includes(command)) {
    const extras = command === "list" ? { humanSpans: humanSpansFor(path.resolve(parseArgs(argv, ["file", "app", "last", "since"]).flags.file ?? defaultFile())) } : undefined;
    console.log(readCommand(command as (typeof READ_COMMANDS)[number], argv, load, extras));
  }
  else if (command === "human") human(argv);
  else if (command === "clear") clear(argv);
  else if (command === "detail") detail(argv);
  else if (command === "view") view(argv);
  else if (command === "pause" || command === "resume") pause(argv, command === "pause");
  else if (command === "run") {
    // `pinpoint run -- pnpm dev` also works, for a command that starts with a dash.
    const [program, ...args] = argv[0] === "--" ? argv.slice(1) : argv;
    if (!program) fail('run needs a command: "pinpoint run pnpm dev"');
    record(program!, args);
  } else if (command === "spine") fail(`"${command}" was replaced by "pinpoint show"`);
  else fail(`unknown command "${command}". To record a program: pinpoint run ${[command, ...argv].join(" ")}`);
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  fail(error.message);
}
