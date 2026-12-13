#!/usr/bin/env node
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseTraces, renderSpine, renderTree, selectTraces } from "./view/index.ts";

const USAGE = `traces: record what a Node.js process did, call by call

  traces run [--out <file>] [--root <dir>] -- <command> [args...]
      Run a command with the recorder loaded into every Node.js process it starts.
      --out   trace file to append to (default: traces.jsonl)
      --root  only code under this directory is recorded (default: current directory)

  traces view [file] [all | last | <url substring>]
      Print every call of the chosen traces as an indented tree (default: traces.jsonl, last).

  traces spine [file] [<url substring>] [--min-ms <n>]
      Print only the calls that lead to I/O or errors, or took at least n ms (default 5).
`;

const fail = (message: string): never => {
  console.error(`traces: ${message}\n\n${USAGE}`);
  process.exit(2);
};

/** Splits `--flag value` pairs (only those in `known`) from positional arguments. */
function parseArgs(argv: string[], known: string[]): { flags: Record<string, string>; rest: string[] } {
  const flags: Record<string, string> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      rest.push(arg);
      continue;
    }
    const [name, inlineValue] = arg.slice(2).split(/=(.*)/s);
    if (!name || !known.includes(name)) fail(`unknown option ${arg}`);
    const value = inlineValue ?? argv[++i];
    if (value === undefined) fail(`${arg} needs a value`);
    flags[name!] = value!;
  }
  return { flags, rest };
}

function run(argv: string[]): void {
  const split = argv.indexOf("--");
  if (split === -1) fail("run needs `--` before the command");
  const { flags, rest } = parseArgs(argv.slice(0, split), ["out", "root"]);
  if (rest.length) fail(`unexpected argument ${rest[0]} (put the command after --)`);
  const [command, ...args] = argv.slice(split + 1);
  if (!command) fail("run needs a command after --");

  // A file URL has no spaces or quotes, so it is safe inside NODE_OPTIONS as is.
  const register = new URL("./register.js", import.meta.url).href;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import ${register}`.trim(),
    TRACES_OUT: path.resolve(flags.out ?? process.env.TRACES_OUT ?? "traces.jsonl"),
    TRACES_ROOT: path.resolve(flags.root ?? process.env.TRACES_ROOT ?? process.cwd()),
  };
  const child = spawn(command!, args, { stdio: "inherit", env });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => child.kill(signal));
  child.on("error", (error) => {
    console.error(`traces: could not start ${command}: ${error.message}`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exit(code ?? 1);
  });
}

function load(file: string | undefined) {
  const target = file ?? "traces.jsonl";
  try {
    return parseTraces(readFileSync(target, "utf8"));
  } catch (error) {
    return fail(`cannot read ${target}: ${(error as Error).message}`);
  }
}

function view(argv: string[]): void {
  const { rest } = parseArgs(argv, []);
  const picked = selectTraces(load(rest[0]), rest[1] ?? "last");
  if (!picked.length) fail("no trace matches");
  console.log(picked.map(renderTree).join("\n\n"));
}

function spine(argv: string[]): void {
  const { flags, rest } = parseArgs(argv, ["min-ms"]);
  const minMs = Number(flags["min-ms"] ?? 5);
  if (!Number.isFinite(minMs) || minMs < 0) fail("--min-ms must be a number");
  const record = selectTraces(load(rest[0]), rest[1] ?? "last").at(-1);
  if (!record) fail("no trace matches");
  console.log(renderSpine(record!, { minMs }));
}

const [command, ...argv] = process.argv.slice(2);
if (command === "run") run(argv);
else if (command === "view") view(argv);
else if (command === "spine") spine(argv);
else if (command === undefined || command === "help" || command === "--help" || command === "-h") console.log(USAGE);
else fail(`unknown command ${command}`);
