import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { numberedCalls, tracesFromText } from "../dist/view/index.js";

test("demo records both checkouts before and after the repair, separate from project traces", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "demo test "));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const original = path.join(cwd, "traces.jsonl");
  writeFileSync(original, "existing recording\n");
  const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
  const output = execFileSync(process.execPath, [cli, "demo", "--auto"], {
    cwd,
    env: { ...process.env, TMPDIR: cwd, TEMP: cwd, TMP: cwd, PINPOINT_OUT: original },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(readFileSync(original, "utf8"), "existing recording\n");
  assert.match(output, /pinpoint diff \d+ \d+ --values/);
  const [demo] = readdirSync(cwd).filter((name) => name.startsWith("pinpoint-demo-"));
  const file = tracesFromText(readFileSync(path.join(cwd, demo, "traces.jsonl"), "utf8"));
  const requests = [];
  for (let i = 0; i < file.count; i++) {
    const record = file.record(i);
    if (!record.inbound) continue;
    const calls = numberedCalls(record);
    const result = (name) => calls.find((call) => call.fn.name === name)?.ret;
    requests.push([record.inbound.url, record.status, result("findRate"), result("applyDiscount")]);
  }
  assert.deepEqual(requests, [
    ["/cart/41/total", 200, "0.1", "90"],
    ["/cart/42/total", 200, "10", "-900"],
    ["/cart/41/total", 200, "0.1", "90"],
    ["/cart/42/total", 200, "0.1", "90"],
  ]);
});
