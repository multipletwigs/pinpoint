import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readConfig } from "../dist/config.js";
import { humanPath } from "../dist/human.js";
import { createRuntime } from "../dist/runtime.js";
import { formatHandles, parseHumanInput, resolveHumanSpans, uncoveredHandles } from "../dist/view/index.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

function makeSampleTraceFile(dir) {
  const out = path.join(dir, "traces.jsonl");
  const lines = [];
  const sites = [
    { file: "server.ts", line: 10, name: "handleCart" },
    { file: "cart.ts", line: 5, name: "loadCart" },
    { file: "coupons.ts", line: 12, name: "findRate" },
    { file: "coupons.ts", line: 28, name: "applyDiscount" },
    { file: "pay.ts", line: 40, name: "chargeCard" },
  ];
  const stats = {
    files: 4, wrapped: 5, cacheHits: 0, skipped: {}, unmapped: 0,
    transformMs: 0, roots: 0, late: 0, orphanEdges: 0, overwritten: 0, flushMsMax: 0, calls: 0,
  };
  const rt = createRuntime({ ...readConfig(), out, detail: "full", minMs: 0 }, sites, stats, (line) => lines.push(line));
  const api = rt.api;

  for (let i = 0; i < 2; i++) {
    const h = rt.beginInbound({ method: "GET", url: i === 0 ? "/api/cart?coupon=WELCOME" : "/api/cart?coupon=SPRING10" });
    const c1 = api.en(0, [i === 0 ? 41 : 42]);
    const c2 = api.en(1, [i === 0 ? 41 : 42]);
    api.rv(c2, { subtotal: 100 });
    api.ex(c2);
    const c3 = api.en(2, [i === 0 ? "WELCOME" : "SPRING10"]);
    api.rv(c3, i === 0 ? 0.1 : 10);
    api.ex(c3);
    const c4 = api.en(3, [100, i === 0 ? 0.1 : 10]);
    api.rv(c4, i === 0 ? 90 : -900);
    api.ex(c4);
    const c5 = api.en(4, [i === 0 ? 90 : -900]);
    rt.addEdge({ kind: "fetch", method: "POST", url: "http://127.0.0.1:4001/charge", t0: performance.now(), status: i === 0 ? 200 : 503, tEnd: performance.now() + 12 });
    if (i === 1) api.th(c5, new Error("Payment service unavailable"));
    else api.rv(c5, { paid: true });
    api.ex(c5);
    api.rv(c1, { total: i === 0 ? 90 : -900 });
    api.ex(c1);
    rt.endInbound(h, i === 0 ? 200 : 502);
  }
  rt.flushAll();
  writeFileSync(out, `${lines.join("\n")}\n`);
  return { out, records: lines.map((l) => JSON.parse(l)) };
}

test("pinpoint human saves spans via stdin, renders waterfall, expands, shows in list, survives clear --keep, and clears cleanly", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pinpoint-human-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { out } = makeSampleTraceFile(dir);

  const batch = JSON.stringify({
    summary: "SPRING10 applied a 10x discount (-$1000) and then chargeCard failed with 503.",
    spans: [
      { title: "Load cart", description: "Fetched cart 42 ($100 subtotal).", calls: ["2"] },
      {
        title: "Apply SPRING10 discount",
        description: "findRate returned 10 instead of 0.10.",
        details: "coupons.json stored SPRING10 as 10 instead of 0.10.\napplyDiscount computed 100 * (1 - 10) = -900.",
        calls: ["3-4"],
        status: "warn",
      },
      { title: "Charge card", description: "POST /charge returned 503.", calls: [5] },
    ],
  });

  // Save via stdin on trace 2
  const saved = execFileSync(process.execPath, [cli, "human", "2", "--file", out], {
    input: batch,
    encoding: "utf8",
  });
  assert.match(saved, /SPRING10 applied a 10x discount/);
  assert.match(saved, /\[1\] Load cart/);
  assert.match(saved, /\[2\] Apply SPRING10 discount\s+\[warn\]/);
  assert.match(saved, /\[3\] Charge card\s+\[error · 1 HTTP, 1 failed\]/);
  assert.match(saved, /Saved 3 spans for trace 2 \(4\/5 calls covered; ungrouped: #1\)/);
  assert.ok(existsSync(humanPath(out)));

  // Read back without stdin (details stay hidden until --expand)
  const readBack = execFileSync(process.execPath, [cli, "human", "2", "--file", out], { encoding: "utf8" });
  assert.match(readBack, /\[2\] Apply SPRING10 discount/);
  assert.doesNotMatch(readBack, /coupons\.json stored SPRING10/);
  assert.match(readBack, /Ungrouped calls: #1/);

  // Expand span 2 inline (shows multi-line details above raw calls)
  const expanded = execFileSync(process.execPath, [cli, "human", "2", "--expand", "2", "--file", out], { encoding: "utf8" });
  assert.match(expanded, /coupons\.json stored SPRING10 as 10 instead of 0\.10/);
  assert.match(expanded, /#3 findRate coupons\.ts:12\("SPRING10"\) → 10/);
  assert.match(expanded, /#4 applyDiscount coupons\.ts:28\(100, 10\) → -900/);

  // Expand all spans
  const expandedAll = execFileSync(process.execPath, [cli, "human", "2", "--expand", "all", "--file", out], { encoding: "utf8" });
  assert.match(expandedAll, /#5 chargeCard pay\.ts:40/);
  assert.match(expandedAll, /POST http:\/\/127\.0\.0\.1:4001\/charge → 503/);

  // pinpoint list marks grouped traces
  const listed = execFileSync(process.execPath, [cli, "list", "--file", out], { encoding: "utf8" });
  assert.match(listed, /SPRING10.*· 3 spans/);
  assert.doesNotMatch(listed, /WELCOME.*spans/);

  // pinpoint clear --keep 1 renumbers trace 2 -> trace 1 while preserving its human view
  execFileSync(process.execPath, [cli, "clear", "--keep", "1", "--file", out], { encoding: "utf8" });
  const afterKeep = execFileSync(process.execPath, [cli, "human", "1", "--file", out], { encoding: "utf8" });
  assert.match(afterKeep, /\[2\] Apply SPRING10 discount/);

  // Save a second time, replacing the first
  const viaFlag = execFileSync(process.execPath, [cli, "human", "1", "--file", out], {
    input: JSON.stringify({ spans: [{ title: "Whole request", calls: ["1-5"] }] }),
    encoding: "utf8",
  });
  assert.match(viaFlag, /Saved 1 span for trace 1 \(5\/5 calls covered\)/);

  // Clear human view removes the sidecar file when empty
  const cleared = execFileSync(process.execPath, [cli, "human", "1", "--clear", "--file", out], { encoding: "utf8" });
  assert.match(cleared, /Cleared human view for trace 1/);
  assert.ok(!existsSync(humanPath(out)));

  // Reading ungrouped trace gives a helpful message
  const empty = execFileSync(process.execPath, [cli, "human", "1", "--file", out], { encoding: "utf8" });
  assert.match(empty, /has no human view yet/);
});

test("pinpoint human validates handles, rejects bad input, and cleans up on full clear", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pinpoint-human-val-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { out, records } = makeSampleTraceFile(dir);

  const badHandle = spawnSync(process.execPath, [cli, "human", "1", "--file", out], {
    input: JSON.stringify({ spans: [{ title: "Bad", calls: ["1-99"] }] }),
    encoding: "utf8",
  });
  assert.equal(badHandle.status, 2);
  assert.match(badHandle.stderr, /call #99 does not exist/);

  const badRange = spawnSync(process.execPath, [cli, "human", "1", "--file", out], {
    input: JSON.stringify({ spans: [{ title: "Bad", calls: ["4-2"] }] }),
    encoding: "utf8",
  });
  assert.equal(badRange.status, 2);
  assert.match(badRange.stderr, /start is after end/);

  // Save on trace 1, then run full pinpoint clear -> sidecar removed too
  execFileSync(process.execPath, [cli, "human", "1", "--file", out], {
    input: JSON.stringify({ spans: [{ title: "All", calls: ["1-5"] }] }),
    encoding: "utf8",
  });
  assert.ok(existsSync(humanPath(out)));
  execFileSync(process.execPath, [cli, "clear", "--file", out], { encoding: "utf8" });
  assert.ok(!existsSync(humanPath(out)));

  // Direct unit checks on telemetry & formatting helpers
  assert.equal(formatHandles([1, 2, 3, 5, 7, 8]), "#1–#3, #5, #7–#8");
  const view = parseHumanInput({ spans: [{ title: "Payment", calls: ["#5"] }] }, records[1]);
  const resolved = resolveHumanSpans(records[1], view);
  assert.equal(resolved[0].effectiveStatus, "error");
  assert.equal(resolved[0].edges, 1);
  assert.equal(resolved[0].failedEdges, 1);
  assert.equal(resolved[0].hasError, true);
  assert.deepEqual(uncoveredHandles(records[1], view), [1, 2, 3, 4]);

  // Help mentions pinpoint human and schema
  const help = execFileSync(process.execPath, [cli, "human", "--help"], { encoding: "utf8" });
  assert.match(help, /pinpoint human \[<trace>\]/);
  assert.match(help, /--expand/);
});
