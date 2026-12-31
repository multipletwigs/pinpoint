import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { controlPath, createRuleSource, readControl, setPaused, writeControl } from "../dist/control.js";
import { metaPath } from "../dist/meta.js";

const dist = fileURLToPath(new URL("../dist", import.meta.url));
const cli = path.join(dist, "cli.js");

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), "pinpoint-multi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function write(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
}

// The same table is in go/rt/multi_test.go: both recorders must agree.
test("an app's meta file is named the same by both recorders", () => {
  for (const [app, want] of [
    [undefined, "t.jsonl.meta.json"],
    ["", "t.jsonl.meta.json"],
    ["api", "t.jsonl.api.meta.json"],
    ["Job_runner-2", "t.jsonl.Job_runner-2.meta.json"],
    ["web.v2", "t.jsonl.web_v2.meta.json"],
    ["a/b\\c d", "t.jsonl.a_b_c_d.meta.json"],
    ["../up", "t.jsonl.___up.meta.json"],
    ["café", "t.jsonl.caf_.meta.json"],
    ["e\u0301", "t.jsonl.e_.meta.json"],
    ["\u{1F680}go", "t.jsonl._go.meta.json"],
    ["\ufffd", "t.jsonl._.meta.json"],
  ])
    assert.equal(metaPath("t.jsonl", app), want);
});

test("apps that share a trace file keep their own function tables", (t) => {
  const dir = tempDir(t);
  const app = (fn) => `export function ${fn}() { return 1; }\n${fn}();\n`;
  write(dir, {
    "pinpoint.json": JSON.stringify({ out: "shared.jsonl", apps: { api: "api", worker: "worker" } }),
    "api/package.json": JSON.stringify({ name: "api", scripts: { go: "node main.mjs" } }),
    "api/main.mjs": app("handleOld"),
    "worker/package.json": '{"name":"worker"}',
    "worker/main.mjs": app("runJob"),
  });
  const run = (name, ...command) => execFileSync(process.execPath, [cli, "run", ...command], { cwd: path.join(dir, name), stdio: "pipe" });
  const sites = (name) =>
    JSON.parse(readFileSync(path.join(dir, `shared.jsonl.${name}.meta.json`), "utf8"))
      .sites.filter((site) => site.file)
      .map((site) => site.name);
  run("api", "node", "main.mjs");
  run("worker", "node", "main.mjs");
  assert.deepEqual([sites("api"), sites("worker")], [["handleOld"], ["runJob"]]);

  // A restart after an edit. npm is a recorded process too, and exits after the app.
  write(dir, { "api/main.mjs": app("handleApi") });
  run("api", "npm", "run", "go");
  assert.deepEqual([sites("api"), sites("worker")], [["handleApi"], ["runJob"]]);
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.includes(".meta.json")),
    ["shared.jsonl.api.meta.json", "shared.jsonl.worker.meta.json"],
  );
});

// `calls` runs between the first read of the control file and the write, which is where another
// process gets in.
test("a detail rule is checked against what another process wrote", async (t) => {
  const rule = { fn: "f", detail: "full", remaining: 2 };
  const other = { url: "/other", detail: "full", remaining: 1 };
  const cases = {
    nothing: { meanwhile: () => {}, got: rule, left: { rules: [{ ...rule, remaining: 1 }], paused: [] } },
    "the app paused": { meanwhile: (out) => setPaused(out, "api", true), got: "paused", left: { rules: [rule], paused: ["api"] }, next: "paused" },
    "a rule added": { meanwhile: (out) => writeControl(out, { rules: [rule, other], paused: [] }), got: rule, left: { rules: [{ ...rule, remaining: 1 }, other], paused: [] } },
    "the rule used up": { meanwhile: (out) => rmSync(controlPath(out)), got: undefined, left: { rules: [], paused: [] } },
  };
  for (const [name, { meanwhile, got, left, next }] of Object.entries(cases))
    await t.test(name, (t) => {
      const out = path.join(tempDir(t), "t.jsonl");
      writeControl(out, { rules: [rule], paused: [] });
      const source = createRuleSource(out, "api");
      let calls = 0;
      const applied = source(undefined, () => {
        if (++calls === 1) meanwhile(out);
        return true;
      });
      assert.equal(typeof applied === "object" ? applied.fn : applied, typeof got === "object" ? got.fn : got);
      assert.deepEqual(readControl(out), left);
      assert.equal(source(undefined, () => false), next);
    });
});

test("a control file that cannot be used never throws into the app", (t) => {
  const out = path.join(tempDir(t), "t.jsonl");
  const file = controlPath(out);
  const rules = [{ fn: "f", detail: "full", remaining: 2 }];
  const source = createRuleSource(out, "api");
  // Broken between the two reads: no rule, and the file is left as it is.
  writeControl(out, { rules, paused: [] });
  assert.equal(
    source(undefined, () => {
      writeFileSync(file, "{");
      return true;
    }),
    undefined,
  );
  assert.equal(readFileSync(file, "utf8"), "{");
  writeFileSync(file, '{"rules":[null]}');
  assert.equal(source(undefined, () => true), undefined);
  // Not writable (its temporary name is a directory): the rule is still used only twice.
  writeControl(out, { rules, paused: [] });
  mkdirSync(`${file}.${process.pid}.tmp`);
  assert.equal([1, 2, 3, 4, 5].filter(() => source(undefined, () => true)).length, 2);
});

test("a control file written at the same time as the last one is still read", (t) => {
  const out = path.join(tempDir(t), "t.jsonl");
  const at = new Date("2026-01-01");
  const pause = (app) => {
    writeControl(out, { rules: [], paused: [app] });
    utimesSync(controlPath(out), at, at);
  };
  const source = createRuleSource(out, "api");
  pause("job");
  assert.equal(source(undefined, () => true), undefined);
  pause("api");
  assert.equal(source(undefined, () => true), "paused");
});

const trace = (name) => `${JSON.stringify({ wall: "2026-01-01T00:00:00.000Z", calls: 1, kept: 1, ms: 1, name, tree: { fn: { file: "", line: 0, name }, t: 0, dur: 1, children: [] } })}\n`;

test("clear --keep drops half a line at the end, so the next trace is whole", (t) => {
  const out = path.join(tempDir(t), "t.jsonl");
  writeFileSync(out, trace("a") + trace("b") + trace("c") + trace("cut").slice(0, 100));
  execFileSync(process.execPath, [cli, "clear", "--keep", "2", "--file", out]);
  appendFileSync(out, trace("d"));
  assert.equal(readFileSync(out, "utf8"), trace("b") + trace("c") + trace("d"));
});

const RECORDED = ["t.jsonl", "t.jsonl.meta.json", "t.jsonl.api.meta.json", "t.jsonl.web_v2.meta.json", "t.jsonl.human.json"];
const OTHERS = [
  "t.jsonl.control.json", // rules and paused apps are for the traces to come
  "t.jsonl.old", // a trace file of its own, with one app that has no name
  "t.jsonl.old.meta.json",
  "t.jsonl.old.api.meta.json",
  "t.jsonl.2.jsonl.meta.json",
  "t.jsonl.2.jsonl.api.meta.json",
  "tXjsonl.api.meta.json", // a dot in the name is a dot
  "at.jsonl.api.meta.json",
  "t.jsonl.api.meta.json.bak",
];

test("clear deletes what was recorded beside that trace file, and nothing else", async (t) => {
  await t.test("from the command", (t) => {
    const dir = tempDir(t);
    write(dir, Object.fromEntries([...RECORDED, ...OTHERS].map((name) => [name, "{}\n"])));
    execFileSync(process.execPath, [cli, "clear", "--file", path.join(dir, "t.jsonl")]);
    assert.deepEqual(readdirSync(dir).sort(), [...OTHERS].sort());
  });
  await t.test("from the viewer", async (t) => {
    const dir = tempDir(t);
    write(dir, Object.fromEntries([...RECORDED, ...OTHERS].map((name) => [name, "{}\n"])));
    // The page has its own build, which the tests do not need: this copy has an empty one.
    const copy = tempDir(t);
    cpSync(dist, path.join(copy, "dist"), { recursive: true, filter: (from) => from !== path.join(dist, "viewer") });
    write(copy, { "package.json": readFileSync(path.join(dist, "../package.json"), "utf8"), "dist/viewer/index.html": "" });
    const viewer = spawn(process.execPath, [path.join(copy, "dist/cli.js"), "view", "--no-open", "--port", "4870", "--file", path.join(dir, "t.jsonl")], { cwd: dir });
    t.after(() => viewer.kill());
    let errors = "";
    viewer.stderr.on("data", (chunk) => (errors += chunk));
    const address = await new Promise((resolve, reject) => {
      viewer.stdout.on("data", (chunk) => resolve(/http:\/\/localhost:\d+\/[^/\s]+/.exec(chunk)?.[0]));
      viewer.on("exit", () => reject(new Error(`the viewer stopped: ${errors}`)));
    });
    const { origin, pathname } = new URL(address);
    const res = await fetch(`${origin}/api${pathname}/clear`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" });
    assert.equal(res.status, 200, await res.text());
    assert.deepEqual(readdirSync(dir).sort(), [...OTHERS].sort());
  });
});
