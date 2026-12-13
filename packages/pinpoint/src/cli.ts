#!/usr/bin/env node
import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import path from "node:path";
import { describeRule, readRules, writeRules, type DetailRule } from "./control.ts";
import { findProject, type Project } from "./project.ts";
import { USAGE } from "./usage.ts";
import { clearHint, LARGE, parseArgs, wholeNumber } from "./view/commands.ts";
import { openTraces, READ_COMMANDS, readCommand, size, UsageError, type TraceFile } from "./view/index.ts";

const fail = (message: string): never => {
  console.error(`pinpoint: ${message}\nRun "pinpoint --help" for the commands.`);
  process.exit(2);
};

let cachedProject: Project | undefined | null = null;
/** The nearest pinpoint.json; flags and PINPOINT_* variables win over it. */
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

const defaultFile = (): string => process.env.PINPOINT_OUT ?? project()?.out ?? "traces.jsonl";

function record(command: string, args: string[]): void {
  const out = path.resolve(defaultFile());
  mkdirSync(path.dirname(out), { recursive: true });

  // A file URL has no spaces or quotes, so it is safe inside NODE_OPTIONS as is.
  const register = new URL("./register.js", import.meta.url).href;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${register}`.trim(),
    PINPOINT_OUT: out,
  };
  if (project()?.apps) {
    // Each process finds out from pinpoint.json which app it is. A PINPOINT_APP or PINPOINT_ROOT left
    // exported in this shell would give every process the same name and directories.
    delete env.PINPOINT_APP;
    delete env.PINPOINT_ROOT;
  } else env.PINPOINT_ROOT = process.env.PINPOINT_ROOT ?? project()?.root ?? process.cwd();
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
  } else rmSync(file, { force: true });
  const after = kept ? statSync(file).size : 0;
  console.log(`Removed ${traces.count - kept} of ${traces.count} traces from ${file} (${size(traces.bytes)} → ${size(after)}).`);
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
    const rule: DetailRule = { detail: level === "full" ? "full" : "spine", remaining: wholeNumber("--count", flags.count, 1) ?? 1 };
    if (flags.url !== undefined) rule.url = flags.url;
    if (flags.fn !== undefined) rule.fn = flags.fn;
    if (flags.app !== undefined) rule.app = flags.app;
    if (minMs !== undefined) rule.minMs = minMs;
    rules.push(rule);
    writeRules(file, rules);
  } else if (flags.url !== undefined || flags.app !== undefined || flags.count !== undefined) fail("say what detail you want: full, or --min-ms");
  console.log(rules.length ? `Detail rules waiting for ${file}:\n${rules.map((r) => `  ${describeRule(r)}`).join("\n")}` : `No detail rules waiting for ${file}.`);
}

const [command, ...argv] = process.argv.slice(2);
try {
  if (command === undefined || command === "help" || command === "--help" || command === "-h") console.log(USAGE);
  else if ((READ_COMMANDS as readonly string[]).includes(command)) console.log(readCommand(command as (typeof READ_COMMANDS)[number], argv, load));
  else if (command === "clear") clear(argv);
  else if (command === "detail") detail(argv);
  else if (command === "run") {
    // `pinpoint run -- pnpm dev` also works, for a command that starts with a dash.
    const [program, ...args] = argv[0] === "--" ? argv.slice(1) : argv;
    if (!program) fail('run needs a command: "pinpoint run pnpm dev"');
    record(program!, args);
  } else if (command === "view" || command === "spine") fail(`"${command}" was replaced by "pinpoint show"`);
  else fail(`unknown command "${command}". To record a program: pinpoint run ${[command, ...argv].join(" ")}`);
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  fail(error.message);
}
