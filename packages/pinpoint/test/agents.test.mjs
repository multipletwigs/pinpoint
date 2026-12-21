import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const CREATED = /wrote pinpoint\.json with the default settings/;

/** Runs `pinpoint run node -e ""` in `cwd` and returns what it printed on stderr. */
function run(cwd, { status = 0 } = {}) {
  const result = spawnSync(process.execPath, [cli, "run", process.execPath, "-e", ""], { cwd, encoding: "utf8" });
  assert.equal(result.status, status, result.stderr);
  return result.stderr;
}

/** A repository with `files`, and a package directory inside it to run from. */
function repo(files) {
  const root = mkdtempSync(path.join(tmpdir(), "pinpoint-agents-"));
  mkdirSync(path.join(root, ".git"));
  mkdirSync(path.join(root, "apps/api"), { recursive: true });
  for (const [name, text] of Object.entries(files)) writeFileSync(path.join(root, name), text);
  return root;
}

test("run writes pinpoint.json with the defaults where there is none, once", () => {
  const root = repo({});
  try {
    assert.match(run(root), CREATED);
    assert.deepEqual(JSON.parse(readFileSync(path.join(root, "pinpoint.json"), "utf8")), { root: ".", out: "traces.jsonl", agentRules: true });
    assert.equal(run(root), "");
    // No instructions file is created.
    assert.equal(existsSync(path.join(root, "AGENTS.md")), false);
    assert.equal(existsSync(path.join(root, "CLAUDE.md")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unknown setting in pinpoint.json is refused", () => {
  const root = repo({ "pinpoint.json": JSON.stringify({ minMS: 0 }) });
  try {
    assert.match(run(root, { status: 2 }), /unknown setting "minMS"/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run adds the block to the repository's AGENTS.md once, and leaves the rest of the file alone", () => {
  const root = repo({ "AGENTS.md": "# Rules\n\nUse pnpm.\n", "CLAUDE.md": "@AGENTS.md\n", "pinpoint.json": "{}" });
  try {
    assert.match(run(path.join(root, "apps/api")), /added Pinpoint notes in .*AGENTS\.md/);
    const text = readFileSync(path.join(root, "AGENTS.md"), "utf8");
    assert.ok(text.startsWith("# Rules\n\nUse pnpm.\n\n<!-- BEGIN:pinpoint-agent-rules -->\n"));
    assert.ok(text.endsWith("<!-- END:pinpoint-agent-rules -->\n"));
    assert.equal(readFileSync(path.join(root, "CLAUDE.md"), "utf8"), "@AGENTS.md\n");

    assert.equal(run(path.join(root, "apps/api")), "");
    assert.equal(readFileSync(path.join(root, "AGENTS.md"), "utf8"), text);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run replaces an older block in place", () => {
  const old = "<!-- BEGIN:pinpoint-agent-rules -->\nold notes\n<!-- END:pinpoint-agent-rules -->\n";
  const root = repo({ "CLAUDE.md": `# Top\n\n${old}\n# Bottom\n`, "pinpoint.json": "{}" });
  try {
    assert.match(run(root), /updated Pinpoint notes in CLAUDE\.md/);
    const text = readFileSync(path.join(root, "CLAUDE.md"), "utf8");
    assert.ok(text.startsWith("# Top\n\n<!-- BEGIN:pinpoint-agent-rules -->\n## Pinpoint"));
    assert.ok(text.endsWith("<!-- END:pinpoint-agent-rules -->\n\n# Bottom\n"));
    assert.equal(text.split("BEGIN:pinpoint-agent-rules").length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('"agentRules": false leaves AGENTS.md alone', () => {
  const root = repo({ "AGENTS.md": "# Rules\n", "pinpoint.json": '{ "agentRules": false }' });
  try {
    assert.equal(run(root), "");
    assert.equal(readFileSync(path.join(root, "AGENTS.md"), "utf8"), "# Rules\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
