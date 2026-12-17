import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { styleText } from "node:util";
import { parseArgs } from "../view/commands.ts";
import { readCommand, selectTraces, tracesFromText, UsageError, type TraceFile } from "../view/index.ts";

interface Checkout {
  path: string;
  status: number;
  body: { total: number };
}

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });

// A fresh process loads the same recorder as "pinpoint run". Exiting flushes every
// trace before the presenter reads it, even when the whole demo runs without pauses.
function checkout(dir: string, springRate: number, previousCount = 0) {
  writeFileSync(path.join(dir, "coupons.json"), JSON.stringify({ WELCOME: 0.1, SPRING10: springRate }, null, 2));
  const stdout = execFileSync(process.execPath, ["--import", new URL("../register.js", import.meta.url).href, "shop.mjs"], {
    cwd: dir,
    encoding: "utf8",
    timeout: 15000,
    env: { PINPOINT_APP: "shop", PINPOINT_DETAIL: "full", PINPOINT_ROOT: dir, PINPOINT_OUT: "traces.jsonl" },
  });
  const results: Checkout[] = stdout.trim().split("\n").map((line) => JSON.parse(line));
  for (const { path, status, body } of results) {
    const amount = styleText(body.total === 90 ? "green" : "red", money.format(body.total));
    console.log(`  GET ${path}   →   ${status}    ${amount}`);
  }
  const [first, second] = results;
  const expected = springRate === 10 ? -900 : 90;
  if (results.length !== 2 || first?.status !== 200 || second?.status !== 200 || first.body.total !== 90 || second.body.total !== expected) {
    throw new Error("Unexpected checkout results");
  }
  const file = tracesFromText(readFileSync(path.join(dir, "traces.jsonl"), "utf8"));
  const trace = (url: string) => {
    const index = selectTraces(file, url).at(-1);
    if (index === undefined || index < previousCount) throw new Error(`Missing new trace for ${url}`);
    return String(index + 1);
  };
  return { file, control: trace(first.path), spring: trace(second.path) };
}

function command(file: TraceFile, name: "list" | "show" | "diff", ...args: string[]) {
  console.log(styleText("cyan", `\n$ pinpoint ${[name, ...args].join(" ")}`));
  console.log(readCommand(name, args, () => file));
}

export async function demo(argv: string[]) {
  const { flags, rest } = parseArgs(argv, [], ["auto", "view"]);
  if (rest.length) throw new UsageError(`unexpected argument ${rest[0]}`);

  // Installed packages live under node_modules, which the recorder deliberately skips.
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "pinpoint-demo-")));
  copyFileSync(new URL("./shop.mjs", import.meta.url), path.join(dir, "shop.mjs"));
  const interactive = process.stdin.isTTY && process.stdout.isTTY && !flags.auto;
  const input = interactive ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  const pause = (label: string) => input?.question(styleText("dim", `\n  ↵ ${label}  `));
  const heading = (label: string) => console.log(styleText("bold", `\n${label}\n`));

  try {
    heading("Pinpoint   /   Two $100 carts, two 10% coupons");
    const { file: before, control: good, spring: bad } = checkout(dir, 10);
    command(before, "list");

    const question = "Both carts should cost $90. Why did cart 42 go negative?";
    console.log(`\n${question}`);
    const answer = await pause("Inspect the request   ·   a + Enter for an agent prompt");
    if (answer?.trim().toLowerCase() === "a") {
      heading("Copy this into your coding agent");
      console.log(question, "Cite the first call that explains it and suggest a fix.");
      for (const n of [good, bad]) console.log(`\nTrace ${n}\n${readCommand("show", [n], () => before)}`);
      await pause("Continue");
    }

    command(before, "show", bad);
    await pause("Compare with the working cart");
    command(before, "diff", good, bad, "--values");
    console.log("\nfindRate returned 10 for SPRING10. The shop deducted 10 × $100.");
    console.log("For WELCOME it returned 0.1, so the shop deducted $10.");

    await pause("Correct SPRING10 and resend both requests");
    heading("coupons.json   /   SPRING10   10 → 0.1");
    const after = checkout(dir, 0.1, before.count);
    command(after.file, "show", after.spring);
    console.log(styleText("green", "\n✓ Both totals verified at $90.00."));
    console.log(`\nDemo files saved in ${dir}`);
    return flags.view ? { dir, trace: bad } : undefined;
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "AbortError") throw error;
    process.exitCode = 130;
  } finally {
    input?.close();
  }
}
