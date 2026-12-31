import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { readConfig } from "../dist/config.js";
import { createRuntime } from "../dist/runtime.js";

const STARTUP = 0;
const LOAD = 1;
const NEXT = 2;

function recorder() {
  const lines = [];
  const sites = ["startup", "load", "next"].map((name, line) => ({ file: line ? "a.mjs" : "", line, name }));
  const stats = { files: 1, wrapped: 2, cacheHits: 0, skipped: {}, unmapped: 0, transformMs: 0, roots: 0, late: 0, orphanEdges: 0, overwritten: 0, flushMsMax: 0, calls: 0 };
  const rt = createRuntime({ ...readConfig(), out: "unused.jsonl", detail: "full", minMs: 0 }, sites, stats, (l) => lines.push(l), undefined, STARTUP);
  return { rt, startup: () => lines.map((l) => JSON.parse(l)).find((r) => r.startup) };
}

/** The root ends with the last call under it, give or take the rounding of written times. */
const endsWith = (record, last) => {
  const end = Math.max(...record.tree.children.map((c) => c.t + c.dur));
  assert.ok(Math.abs(record.tree.dur - end) < 2, `startup lasted ${record.tree.dur}ms, and what is under it ended at ${end}ms`);
  assert.ok(end >= last, `expected at least ${last}ms, got ${end}ms`);
};

test("startup lasts until its last call ended, not until that call began", async () => {
  const { rt, startup } = recorder();
  const id = rt.api.en(LOAD, []);
  await wait(40);
  rt.api.ex(id);
  await wait(30);
  rt.flushAll();
  endsWith(startup(), 35);
  assert.ok(startup().tree.dur < 65, "the wait after the last call is not part of startup");
});

test("startup lasts as long as a call that is still running when it is written", async () => {
  const { rt, startup } = recorder();
  rt.api.ex(rt.api.en(LOAD, []));
  rt.api.en(NEXT, []);
  await wait(40);
  rt.flushAll();
  assert.equal(startup().tree.children.at(-1).open, true);
  endsWith(startup(), 35);
});
