import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readConfig } from "../dist/config.js";
import { createRuntime } from "../dist/runtime.js";
import { shiftMappings } from "../dist/sourcemap.js";
import { numberedCalls, openTraces, renderAsk, renderDiff, renderFind, renderList, renderTop, selectTraces, tracesFromText } from "../dist/view/index.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

test("multiple instrumented calls from an uninstrumented HTTP handler stay in one trace with status", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pinpoint-inbound-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const appDir = path.join(cwd, "app");
  const out = path.join(cwd, "traces.jsonl");
  const helper = path.join(appDir, "helper.mjs");
  const server = path.join(cwd, "server.mjs"); // outside the recorded root, like an uninstrumented framework router
  execFileSync("mkdir", ["-p", appDir]);
  writeFileSync(
    helper,
    `export function stepA(x) { return x + 1; }\nexport function stepB(x) { return x * 2; }\nexport function stepC(x) { return x - 3; }\n`,
  );
  writeFileSync(
    server,
    `import { createServer } from "node:http";
import { stepA, stepB, stepC } from "./app/helper.mjs";
const s = createServer((req, res) => {
  const a = stepA(10);
  const b = stepB(a);
  const c = stepC(b);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ c }));
});
s.listen(0, "127.0.0.1", async () => {
  const { port } = s.address();
  await fetch(\`http://127.0.0.1:\${port}/orders?coupon=SPRING10\`);
  s.close();
});
`,
  );
  writeFileSync(path.join(cwd, "pinpoint.json"), JSON.stringify({ root: "app", out: "traces.jsonl" }));
  execFileSync(process.execPath, [cli, "detail", "--min-ms", "0", "--count", "100"], { cwd });
  execFileSync(process.execPath, [cli, "run", process.execPath, server], {
    cwd,
    timeout: 15000,
  });
  const file = tracesFromText(readFileSync(out, "utf8"));
  const inbound = [];
  for (let i = 0; i < file.count; i++) {
    const rec = file.record(i);
    if (rec.inbound) inbound.push(rec);
  }
  assert.equal(inbound.length, 1, "expected a single trace for one HTTP request");
  assert.equal(inbound[0].status, 200);
  const names = numberedCalls(inbound[0]).map((c) => c.fn.name);
  assert.deepEqual(names, ["stepA", "stepB", "stepC"]);
});

test("async functions returning an unawaited promise record resolved value, error, and full duration", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pinpoint-async-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const out = path.join(cwd, "traces.jsonl");
  const script = path.join(cwd, "app.mjs");
  writeFileSync(
    script,
    `async function innerOk() {
  await new Promise((r) => setTimeout(r, 25));
  return { total: 42 };
}
async function passThroughOk() {
  return innerOk();
}
async function innerFail() {
  await new Promise((r) => setTimeout(r, 25));
  throw new Error("boom");
}
async function passThroughFail() {
  return innerFail();
}
async function run() {
  await passThroughOk();
  try { await passThroughFail(); } catch {}
}
await run();
`,
  );
  writeFileSync(path.join(cwd, "pinpoint.json"), JSON.stringify({ root: ".", out: "traces.jsonl" }));
  execFileSync(process.execPath, [cli, "detail", "--min-ms", "0", "--count", "100"], { cwd });
  execFileSync(process.execPath, [cli, "run", process.execPath, script], {
    cwd,
    timeout: 15000,
  });
  const file = tracesFromText(readFileSync(out, "utf8"));
  assert.ok(file.count >= 1);
  const calls = numberedCalls(file.record(file.count - 1));
  const ok = calls.find((c) => c.fn.name === "passThroughOk");
  const fail = calls.find((c) => c.fn.name === "passThroughFail");
  assert.ok(ok && fail);
  assert.equal(ok.ret, "{total:42}");
  assert.ok(ok.dur >= 15, `expected passThroughOk dur >= 15ms, got ${ok.dur}`);
  assert.equal(fail.err, "Error: boom");
  assert.ok(fail.dur >= 15, `expected passThroughFail dur >= 15ms, got ${fail.dur}`);
});

test("shiftMappings preserves fields 1..4 and shifts generated columns accurately", () => {
  const mappings = "AAAA,OAAO,SAAS,KAAK;AACP,GAAG,IAAI,CAAC";
  const inserts = new Map([
    [0, [[0, 10], [12, 5]]],
    [1, [[3, 7]]],
  ]);
  const shifted = shiftMappings(mappings, inserts);
  // Decode every segment with a reference VLQ decoder to verify exact columns and unchanged fields 1..4.
  const b64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const decode = (seg) => {
    const nums = [];
    let val = 0;
    let shift = 0;
    for (const ch of seg) {
      const d = b64.indexOf(ch);
      val += (d & 31) * 2 ** shift;
      if (d & 32) shift += 5;
      else {
        nums.push(val % 2 ? -Math.floor(val / 2) : Math.floor(val / 2));
        val = 0;
        shift = 0;
      }
    }
    return nums;
  };
  const origLines = mappings.split(";");
  const newLines = shifted.split(";");
  assert.equal(newLines.length, origLines.length);
  for (let l = 0; l < origLines.length; l++) {
    const oSegs = origLines[l].split(",").map(decode);
    const nSegs = newLines[l].split(",").map(decode);
    let oCol = 0;
    let nCol = 0;
    const lineIns = inserts.get(l) ?? [];
    for (let s = 0; s < oSegs.length; s++) {
      oCol += oSegs[s][0];
      nCol += nSegs[s][0];
      const expectedShift = lineIns.reduce((acc, [at, len]) => (at <= oCol ? acc + len : acc), 0);
      assert.equal(nCol, oCol + expectedShift);
      assert.deepEqual(nSegs[s].slice(1), oSegs[s].slice(1));
    }
  }
});

test("agent prompts include source locations for every selected call that has one", () => {
  const call = (name, file, line, children = []) => ({ fn: { name, file, line }, children });
  const record = {
    wall: "2026-12-14T15:04:49.038Z",
    startup: true,
    tree: call("startup", "", 0, [
      call("checkout", "server.ts", 7),
      call("loadCart", "src/db.ts", 34),
      call("chargeCard", "server.ts", 14),
    ]),
  };
  const ask = (calls) => renderAsk(record, { trace: 3, calls });
  assert.ok(ask([3, 4]).includes("calls #3 (loadCart at src/db.ts:34) and #4 (chargeCard at server.ts:14)"));
  assert.ok(ask([1, 2, 3, 4]).includes("#1 (startup), #2 (checkout at server.ts:7), #3 (loadCart at src/db.ts:34) and #4 (chargeCard at server.ts:14)"));
});

test("renderFind matches inbound URLs and quoted text, and renderList --last reads only the tail", (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pinpoint-readers-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const out = path.join(cwd, "traces.jsonl");
  const lines = [];
  const sites = [
    { file: "a.ts", line: 1, name: "root" },
    { file: "a.ts", line: 10, name: "child" },
    { file: "b/c.ts", line: 20, name: "leaf" },
  ];
  const stats = { files: 1, wrapped: 3, cacheHits: 0, skipped: {}, unmapped: 0, transformMs: 0, roots: 0, late: 0, orphanEdges: 0, overwritten: 0, flushMsMax: 0, calls: 0 };
  const rt = createRuntime({ ...readConfig(), out, detail: "full", minMs: 0 }, sites, stats, (l) => lines.push(l));
  for (let i = 0; i < 15; i++) {
    const h = rt.beginInbound({ method: "GET", url: `/items/${i}?coupon=SPRING${i}` });
    const r = rt.api.en(0, [i]);
    const c = rt.api.en(1, [{ tag: i === 14 ? "special" : "normal" }]);
    const l = rt.api.en(2, [i]);
    rt.api.rv(l, i);
    rt.api.ex(l);
    rt.api.rv(c, { status: "ok" });
    rt.api.ex(c);
    rt.api.rv(r, "done");
    rt.api.ex(r);
    rt.endInbound(h, 200);
  }
  rt.flushAll();
  writeFileSync(out, `${lines.join("\n")}\n`);

  const tf = openTraces(out);
  t.after(() => tf.close());

  const last3 = renderList(tf, { last: 3 });
  assert.match(last3, /\(12 earlier traces not shown\)/);
  assert.match(last3, /SPRING14/);
  assert.doesNotMatch(last3, /SPRING0\b/);

  const all = selectTraces(tf, "all");
  const urlHit = renderFind(tf, "SPRING14", all);
  assert.match(urlHit, /request  url:.*SPRING14/);

  const quotedHit = renderFind(tf, '"special"', all);
  assert.match(quotedHit, /trace 15/);
  assert.match(quotedHit, /#2 child/);

  const quotedMiss = renderFind(tf, '"never_seen"', all);
  assert.match(quotedMiss, /does not appear/);

  const rec14 = tf.record(14);
  const topAll = renderTop(rec14);
  assert.match(topAll, /1\s+2\.0\s+root a\.ts:1/);
  assert.match(topAll, /1\s+1\.0\s+child a\.ts:10/);
  const topWithout = renderTop(rec14, { without: ["leaf"] });
  assert.match(topWithout, /1\s+1\.0\s+root a\.ts:1/);
  assert.match(topWithout, /1\s+0\.0\s+child a\.ts:10/);

  const diffOut = renderDiff(tf.record(13), rec14, { a: "14", b: "15" }, { values: true });
  assert.match(diffOut, /special/);
});

test("runtime handles ring wrap without crashing or corrupting newer calls", () => {
  const lines = [];
  const sites = [
    { file: "a.ts", line: 1, name: "outer" },
    { file: "a.ts", line: 5, name: "inner" },
  ];
  const stats = { files: 1, wrapped: 2, cacheHits: 0, skipped: {}, unmapped: 0, transformMs: 0, roots: 0, late: 0, orphanEdges: 0, overwritten: 0, flushMsMax: 0, calls: 0 };
  // Tiny ring of 16 slots (capBits = 4) to force wrap
  const rt = createRuntime({ ...readConfig(), capBits: 4, detail: "spine", minMs: 0 }, sites, stats, (l) => lines.push(l));
  const root = rt.api.en(0, []);
  for (let i = 0; i < 40; i++) {
    const id = rt.api.en(1, [i]);
    rt.api.rv(id, i);
    rt.api.ex(id);
  }
  rt.api.ex(root);
  rt.flushAll();
  lines.length = 0;
  // Next trace after wrap should record cleanly
  const next = rt.api.en(0, ["after"]);
  rt.api.rv(next, "ok");
  rt.api.ex(next);
  rt.flushAll();
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).tree.ret, '"ok"');
});

test("an object is [long-lived] only where its own runtime showed it in an earlier trace", () => {
  const sites = [{ file: "a.ts", line: 1, name: "load" }];
  const stats = { files: 1, wrapped: 1, cacheHits: 0, skipped: {}, unmapped: 0, transformMs: 0, roots: 0, late: 0, orphanEdges: 0, overwritten: 0, flushMsMax: 0, calls: 0 };
  const config = { region: "us-east-1", nested: { deep: { deeper: true } } };
  /** Records one trace per argument, and returns the full previews of those arguments. */
  const record = (...args) => {
    const lines = [];
    const rt = createRuntime({ ...readConfig(), detail: "spine", minMs: 0 }, sites, stats, (l) => lines.push(l));
    for (const arg of args) {
      const id = rt.api.en(0, [arg]);
      rt.api.rv(id, "ok");
      rt.api.ex(id);
      rt.flushAll();
    }
    return lines.map((l) => JSON.parse(l).tree).map((tree) => tree.full?.args ?? tree.args);
  };
  const [first, again] = record(config, config);
  assert.doesNotMatch(first, /long-lived/);
  assert.match(again, /\[long-lived\]/);
  assert.equal(record("init", config)[1], first);
});
