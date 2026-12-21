import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { readConfig } from "../dist/config.js";
import { createRuntime } from "../dist/runtime.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const sites = [
  { file: "server.ts", line: 10, name: "handleOrder" },
  { file: "events.ts", line: 20, name: "routeEvent" },
  { file: "events.ts", line: 30, name: "filterEvent" },
  { file: "watch.ts", line: 5, name: "filterEvent" },
];
const stats = { files: 1, wrapped: 3, cacheHits: 0, skipped: {}, unmapped: 0, transformMs: 0, roots: 0, late: 0, orphanEdges: 0, overwritten: 0, flushMsMax: 0, calls: 0 };

/**
 * `traces` requests. In each, routeEvent calls filterEvent for 3 node.updated events, which it drops
 * (returns null), and 1 message.updated event, which it lets through; the last one throws.
 */
function traceFile(dir, { traces, detail, twin = false }) {
  const out = path.join(dir, "traces.jsonl");
  const lines = [];
  const rt = createRuntime({ ...readConfig(), out, detail, minMs: 5 }, sites, stats, (line) => lines.push(line));
  for (let i = 0; i < traces; i++) {
    const h = rt.beginInbound({ method: "POST", url: `/orders/${i}` });
    const root = rt.api.en(0, []);
    const route = rt.api.en(1, []);
    for (const type of ["node.updated", "node.updated", "node.updated", "message.updated"]) {
      const c = rt.api.en(2, [{ type, n: i }]);
      if (type === "node.updated") rt.api.rv(c, null);
      else if (i === traces - 1) rt.api.th(c, new Error("closed stream"));
      else rt.api.rv(c, { type, delivered: true });
      rt.api.ex(c);
    }
    if (twin) {
      const c = rt.api.en(3, ["src"]);
      rt.api.rv(c, true);
      rt.api.ex(c);
    }
    for (const end = performance.now() + 6; performance.now() < end; );
    rt.api.rv(route, null);
    rt.api.ex(route);
    rt.api.rv(root, null);
    rt.api.ex(root);
    rt.endInbound(h, 200);
  }
  rt.flushAll();
  writeFileSync(out, `${lines.join("\n")}\n`);
  return out;
}

const top = (file, ...args) => {
  const result = spawnSync(process.execPath, [cli, "top", ...args, "--file", file], { encoding: "utf8" });
  return { status: result.status, out: result.stdout, err: result.stderr };
};

/** The rows of a `top` table: count, then the rest of the line. */
const rows = (out) => [...out.matchAll(/^\s+(\d+)\s{2}(.+)$/gm)].map((m) => [Number(m[1]), m[2].trim()]);

test("top all counts every trace together, and --since / --last choose which", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pinpoint-top-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = traceFile(dir, { traces: 4, detail: "full" });

  const one = top(file).out;
  assert.match(one, /^\S+  POST \/orders\/3 → 200/);
  assert.match(one, /This is one trace of 4; "pinpoint top all" counts them together/);

  const all = top(file, "all").out;
  assert.match(all, /^4 traces {2}24 calls/);
  assert.match(all, /^\s+16\s+0\.0\s+filterEvent events\.ts:30$/m);
  assert.doesNotMatch(all, /This is one trace/);

  assert.match(top(file, "--last", "2").out, /^2 traces {2}12 calls/);
  assert.match(top(file, "--since", "5m").out, /^4 traces/);
  assert.match(top(file, "1", "--since", "5m").err, /--since and --last choose traces for "all"/);
  assert.match(top(file, "all", "--under", "2").out, /--under names a call in one trace/);
});

test("top --fn --by counts one function's calls by what they were given and returned", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pinpoint-top-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = traceFile(dir, { traces: 4, detail: "full" });

  const byResult = top(file, "all", "--fn", "filterEvent", "--by", "result").out;
  assert.match(byResult, /^filterEvent events\.ts:30 ran 16 times in 4 traces; by result:/);
  assert.deepEqual(rows(byResult), [
    [12, "null"],
    [3, "{…}"],
    [1, "threw Error: closed stream"],
  ]);

  const both = top(file, "all", "--fn", "events.ts:30", "--by", "type,result").out;
  assert.deepEqual(rows(both), [
    [12, '"node.updated"  null'],
    [3, '"message.updated"  {…}'],
    [1, '"message.updated"  threw Error: closed stream'],
  ]);

  // A field missing from the arguments is looked up in the result.
  assert.deepEqual(rows(top(file, "all", "--fn", "filterEvent", "--by", "delivered").out), [[13, "(no delivered)"], [3, "true"]]);
  assert.match(top(file, "all", "--fn", "nothing", "--by", "result").out, /no call to nothing is in 4 traces/);
  assert.match(top(file, "all", "--by", "result").err, /--fn and --by go together/);
});

test("top --by says which calls were only counted, and how to have them written", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pinpoint-top-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = traceFile(dir, { traces: 2, detail: "spine" });
  const out = top(file, "all", "--fn", "filterEvent", "--by", "result").out;
  assert.match(out, /ran 8 times in 2 traces/);
  assert.match(out, /of the 8 were only counted \(×N\), so their values were not kept\. "pinpoint detail full --fn routeEvent", then run it again, writes them\./);
});

test("top --by asks for file:line when a name belongs to several functions", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pinpoint-top-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = traceFile(dir, { traces: 2, detail: "full", twin: true });
  const out = top(file, "all", "--fn", "filterEvent", "--by", "result").out;
  assert.match(out, /^filterEvent names 2 functions in 2 traces; give one as file:line:/);
  assert.deepEqual(rows(out), [[8, "filterEvent events.ts:30"], [2, "filterEvent watch.ts:5"]]);
  assert.match(top(file, "all", "--fn", "watch.ts:5", "--by", "result").out, /ran 2 times in 2 traces/);
});

test("top --callers names calls whose callers were not kept, instead of saying there are none", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pinpoint-top-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, "traces.jsonl");
  const lines = [];
  const rt = createRuntime({ ...readConfig(), out, detail: "spine", minMs: 5 }, sites, stats, (line) => lines.push(line));
  // routeEvent is kept (slow); filterEvent is counted under it, and calls encode-like work inside.
  const h = rt.beginInbound({ method: "POST", url: "/orders/1" });
  const root = rt.api.en(0, []);
  const route = rt.api.en(1, []);
  for (let q = 0; q < 5; q++) {
    const f = rt.api.en(2, [{ type: "node.updated" }]);
    const inner = rt.api.en(3, []);
    rt.api.rv(inner, null);
    rt.api.ex(inner);
    rt.api.rv(f, null);
    rt.api.ex(f);
  }
  for (const end = performance.now() + 6; performance.now() < end; );
  rt.api.rv(route, null);
  rt.api.ex(route);
  rt.api.rv(root, null);
  rt.api.ex(root);
  rt.endInbound(h, 200);
  rt.flushAll();
  writeFileSync(out, `${lines.join("\n")}\n`);

  const inner = top(out, "--callers", "watch.ts:5").out;
  assert.match(inner, /watch\.ts:5 ran 5 times in this trace, all inside counted calls, so who called it was not kept\./);
  assert.match(inner, /To see who calls watch\.ts:5: pinpoint detail full --url \/orders\/1, then run it again\./);
  assert.match(top(out, "--callers", "filterEvent").out, /filterEvent ran 5 times, called by:/);
});

test("top --threw lists where errors began, with a call to open", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pinpoint-top-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = traceFile(dir, { traces: 4, detail: "full" });
  const out = top(file, "all", "--threw").out;
  assert.match(out, /^1 call in 4 traces threw where the error began:/);
  assert.match(out, /^\s+1 {2}filterEvent events\.ts:30 {2}— {2}Error: closed stream {2}— {2}pinpoint call 4 6$/m);
  assert.match(top(file, "1", "--threw").out, /^Nothing threw in this trace, and no generator was left unfinished\./);
});
