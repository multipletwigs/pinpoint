import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Nothing from the machine's own git settings, such as signing.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";

const script = fileURLToPath(new URL("./release.mjs", import.meta.url));

/** A `gh` that keeps one pull request in a file, tags for `release create`, and logs what it was asked. */
const GH = `#!/usr/bin/env node
const { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
const args = process.argv.slice(2), at = (flag) => args[args.indexOf(flag) + 1];
appendFileSync("../gh.log", JSON.stringify(args) + "\\n");
const command = args.slice(0, 2).join(" ");
if (command === "pr list") console.log(existsSync("../pr.json") ? "7" : "");
if (command === "pr create" || command === "pr edit") writeFileSync("../pr.json", JSON.stringify({ title: at("--title"), body: at("--body") }));
if (command === "pr close") rmSync("../pr.json");
if (command === "release create") execFileSync("git", ["--git-dir=../origin.git", "tag", args[2], at("--target")]);
const git = (args, input) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "--git-dir=../origin.git", ...args], { input, encoding: "utf8", env: { ...process.env, GIT_INDEX_FILE: "../origin.index" } }).trim();
if (args[0] === "api" && !args.includes("-X")) console.log("someone");
else if (args[0] === "api") {
  const body = JSON.parse(readFileSync(0, "utf8")), route = args[3].replace("repos/o/r/", "");
  if (route === "git/trees") {
    git(["read-tree", body.base_tree]);
    for (const { path, mode, content } of body.tree) git(["update-index", "--add", "--cacheinfo", [mode, git(["hash-object", "-w", "--stdin"], content), path].join()]);
    console.log(git(["write-tree"]));
  } else if (route === "git/commits") console.log(git(["commit-tree", body.tree, "-p", body.parents[0], "-m", body.message]));
  else git(["update-ref", body.ref ?? "refs/heads/release/next", body.sha]);
}
`;

/** A repository at 2.1.0, as it was when this script was added, with a remote. */
function repository(body) {
  const root = mkdtempSync(path.join(tmpdir(), "pinpoint-release-"));
  const cwd = path.join(root, "repo");
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" }).trim();
  try {
    mkdirSync(path.join(root, "bin"));
    writeFileSync(path.join(root, "bin/gh"), GH, { mode: 0o755 });
    mkdirSync(path.join(cwd, "packages/pinpoint"), { recursive: true });
    mkdirSync(path.join(cwd, "go"));
    writeFileSync(path.join(cwd, "packages/pinpoint/package.json"), '{\n  "name": "usepinpoint",\n  "version": "2.1.0"\n}\n');
    writeFileSync(path.join(cwd, "go/go.mod"), "module usepinpoint.dev/go/v2\n");
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-qm", "Release usepinpoint 2.1.0 (#4)");
    git("tag", "v2.1.0");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", "../origin.git"], { cwd });
    git("remote", "add", "origin", "../origin.git");
    git("push", "-q", "--tags", "origin", "main");
    const read = (file) => readFileSync(path.join(root, file), "utf8");
    return body({
      git,
      merge: (...titles) => {
        git("switch", "-q", "main");
        for (const title of titles) git("commit", "-q", "--allow-empty", "-m", title);
      },
      /** Runs the script on main, as a push does, and returns the pull request it leaves open. */
      push: () => {
        git("switch", "-q", "main");
        git("push", "-q", "origin", "main");
        writeFileSync(path.join(root, "gh.log"), "");
        execFileSync(process.execPath, [script], {
          cwd, encoding: "utf8",
          env: { ...process.env, PATH: `${path.join(root, "bin")}${path.delimiter}${process.env.PATH}`, GITHUB_REPOSITORY: "o/r", GITHUB_OUTPUT: path.join(root, "output") },
        });
        try {
          return JSON.parse(read("pr.json"));
        } catch {
          return undefined;
        }
      },
      /** Squashes the release pull request into main, as GitHub does. */
      mergeRelease: () => {
        const { title } = JSON.parse(read("pr.json"));
        git("switch", "-q", "main");
        git("fetch", "-q", "origin");
        git("merge", "-q", "--squash", "origin/release/next");
        git("commit", "-qm", `${title} (#7)`);
        rmSync(path.join(root, "pr.json"));
      },
      calls: () => read("gh.log").split("\n").filter(Boolean).map((line) => JSON.parse(line)),
      output: () => read("output").trim().split("\n").slice(-2),
      tags: () => git("tag", "--list").split("\n"),
      file: (name) => git("--git-dir=../origin.git", "show", `release/next:${name}`),
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("nothing is proposed for changes that are not released", () => {
  repository(({ merge, push, output, tags }) => {
    merge("docs: a (#5)", "ci: b (#6)", "refactor(go): c (#7)", "Old style title (#8)");
    assert.equal(push(), undefined);
    assert.deepEqual(output(), ["node=", "go="]);
    assert.deepEqual(tags(), ["v2.1.0"]);
  });
});

test("a shared change releases both, and later ones only the side they are for", () => {
  repository(({ merge, push, mergeRelease, calls, output, tags, file }) => {
    merge("feat(go,node): record database calls (#5)");
    assert.equal(push().title, "chore(main): release 2.2.0");
    assert.match(file("packages/pinpoint/package.json"), /"version": "2\.2\.0"/);
    assert.equal(file("go/VERSION"), "2.2.0");
    assert.ok(calls().some((args) => args.join(" ") === "workflow run ci.yml --ref release/next"));

    mergeRelease();
    assert.equal(push(), undefined);
    assert.deepEqual(output(), ["node=node/v2.2.0", "go=go/v2.2.0"]);
    assert.deepEqual(tags(), ["go/v2.2.0", "node/v2.2.0", "v2.1.0"]);
    const [go, node] = calls().filter((args) => args[0] === "release");
    assert.equal(node[node.indexOf("--title") + 1], "Node v2.2.0");
    assert.equal(go[go.indexOf("--title") + 1], "Go v2.2.0");
    assert.match(node[node.indexOf("--notes") + 1], /^## What's Changed\n\* feat\(go,node\): record database calls by @someone in https:\/\/github\.com\/o\/r\/pull\/5\n\n\*\*Full Changelog\*\*: .*\/compare\/v2\.1\.0\.\.\.node\/v2\.2\.0$/);

    merge("fix(node): handle tsx (#8)");
    const pull = push();
    assert.equal(pull.title, "chore(main): release node 2.2.1");
    assert.match(pull.body, /## Go 2\.2\.0 \(unchanged\)/);
    mergeRelease();
    push();
    assert.deepEqual(output(), ["node=node/v2.2.1", "go="]);

    merge("feat(go): name goroutines (#10)", "fix(node): b (#11)");
    assert.equal(push().title, "chore(main): release node 2.2.2, go 2.2.1");
    merge("fix(node,go): c (#12)");
    assert.equal(push().title, "chore(main): release 2.3.0");
    assert.equal(calls().some((args) => args.slice(0, 2).join(" ") === "pr edit"), true);
  });
});

test("a breaking change releases a major version of both and moves the Go module", () => {
  repository(({ merge, push, file }) => {
    merge("feat(node)!: drop Node 22 (#5)");
    assert.equal(push().title, "chore(main): release 3.0.0");
    assert.equal(file("go/go.mod"), "module usepinpoint.dev/go/v3");
  });
});

test("a release is tagged where it was merged, even if that run failed and more was merged since", () => {
  repository(({ git, merge, push, mergeRelease, tags }) => {
    merge("fix(go,node): a (#5)");
    push();
    mergeRelease();
    const commit = git("rev-parse", "HEAD");
    merge("fix(node): b (#8)");
    assert.equal(push().title, "chore(main): release node 2.2.1");
    assert.equal(git("rev-parse", "node/v2.2.0"), commit);
    assert.deepEqual(tags(), ["go/v2.2.0", "node/v2.2.0", "v2.1.0"]);
  });
});
