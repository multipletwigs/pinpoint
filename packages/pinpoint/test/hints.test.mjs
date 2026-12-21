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
  { file: "events.ts", line: 40, name: "encodeEvent" },
];
const stats = { files: 1, wrapped: 4, cacheHits: 0, skipped: {}, unmapped: 0, transformMs: 0, roots: 0, late: 0, orphanEdges: 0, overwritten: 0, flushMsMax: 0, calls: 0 };

/** Busy-waits, so a call is slow enough to be kept. */
const spin = (ms) => {
  for (const end = performance.now() + ms; performance.now() < end; );
};

/**
 * A trace file of `traces` requests. Each calls routeEvent (slow, so kept), which calls filterEvent
 * `quick` times; with `detail` "spine" those quick calls are only counted.
 */
function traceFile(dir, { traces, quick, detail }) {
  const out = path.join(dir, "traces.jsonl");
  const lines = [];
  const rt = createRuntime({ ...readConfig(), out, detail, minMs: 5 }, sites, stats, (line) => lines.push(line));
  for (let i = 0; i < traces; i++) {
    const h = rt.beginInbound({ method: "POST", url: `/orders/${i}?coupon=SPRING10` });
    const root = rt.api.en(0, ["SPRING10"]);
    const route = rt.api.en(1, [i]);
    for (let q = 0; q < quick; q++) {
      const c = rt.api.en(q % 2 ? 2 : 3, [{ type: "node.updated", q }]);
      rt.api.rv(c, null);
      rt.api.ex(c);
    }
    spin(6);
    rt.api.rv(route, null);
    rt.api.ex(route);
    rt.api.rv(root, { ok: true });
    rt.api.ex(root);
    rt.endInbound(h, 200);
  }
  rt.flushAll();
  writeFileSync(out, `${lines.join("\n")}\n`);
  return out;
}

const pinpoint = (args) => {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  return { status: result.status, out: result.stdout, err: result.stderr };
};

test("show names the call whose quick calls were counted, with the detail command that writes them", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pinpoint-hints-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = traceFile(dir, { traces: 1, quick: 40, detail: "spine" });
  const { out } = pinpoint(["show", "1", "--file", file]);
  assert.match(out, /40 quick calls are counted \(×N\), not written\. All are under #2 routeEvent; "pinpoint detail full --fn routeEvent", then run it again, writes them all\./);
});

test("long output says how to narrow it, and narrowed output does not", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pinpoint-hints-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = traceFile(dir, { traces: 35, quick: 200, detail: "full" });

  const list = pinpoint(["list", "--file", file]).out;
  assert.match(list, /--last 10 lists the newest, --since 5m the recent ones\./);
  assert.doesNotMatch(pinpoint(["list", "--last", "5", "--file", file]).out, /--last 10 lists/);

  const show = pinpoint(["show", "1", "--file", file, "--all"]).out;
  assert.match(show, /\d+ lines\. To narrow it: --under <n> for call #n and what is under it/);
  assert.doesNotMatch(pinpoint(["show", "1", "--file", file, "--all", "--under", "3"]).out, /To narrow it/);

  const find = pinpoint(["find", "SPRING10", "--file", file]).out;
  assert.match(find, /Found in \d+ places\. To narrow it: pinpoint find "SPRING10" <trace>, or --app <name>\./);
  assert.doesNotMatch(pinpoint(["find", "SPRING10", "3", "--file", file]).out, /To narrow it/);
});

test("an unknown option names the options the command takes", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pinpoint-hints-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = traceFile(dir, { traces: 1, quick: 0, detail: "full" });
  const { status, err } = pinpoint(["show", "1", "--file", file, "--width", "80"]);
  assert.equal(status, 2);
  assert.match(err, /unknown option --width; this command takes --file, --app, --under, --fn, --all, --io/);
});

test("--app takes several apps separated by commas", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "pinpoint-hints-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, "traces.jsonl");
  const lines = [];
  for (const app of ["api", "worker", "web"]) {
    const rt = createRuntime({ ...readConfig(), app, out, detail: "full", minMs: 0 }, sites, stats, (line) => lines.push(line));
    const h = rt.beginInbound({ method: "GET", url: `/${app}` });
    const c = rt.api.en(0, [app]);
    rt.api.rv(c, null);
    rt.api.ex(c);
    rt.endInbound(h, 200);
    rt.flushAll();
  }
  writeFileSync(out, `${lines.join("\n")}\n`);
  const list = pinpoint(["list", "--app", "api,web", "--file", out]).out;
  assert.match(list, /GET \/api/);
  assert.match(list, /GET \/web/);
  assert.doesNotMatch(list, /GET \/worker/);
  assert.match(pinpoint(["show", "--app", "worker,web", "--file", out]).out, /handleOrder/);
});
