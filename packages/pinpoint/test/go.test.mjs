import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { COMMAND, GO_VERSION, usesGo } from "../dist/go.js";

const packageDir = fileURLToPath(new URL("..", import.meta.url));

/** Runs `body` in a new directory holding `files`, given as path to text. */
function inDir(files, body) {
  const root = mkdtempSync(path.join(tmpdir(), "pinpoint-go-"));
  try {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      writeFileSync(path.join(root, name), text, { mode: 0o755 });
    }
    return body(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("Go is used for Go commands and Go modules, unless pinpoint.json says", () => {
  inDir({ "go.mod": "", "services/billing/go.mod": "", "services/billing/cmd/main.go": "", "node/apps/web/main.ts": "" }, (root) => {
    const node = { file: path.join(root, "node/pinpoint.json") };
    assert.equal(usesGo("pnpm", node), false, "a go.mod above pinpoint.json is another project's");
    assert.equal(usesGo("go", node), true);
    assert.equal(usesGo("/usr/bin/air", node), true);
    assert.equal(usesGo("go", { ...node, go: false }), false);
    assert.equal(usesGo("pnpm", { ...node, go: true }), true);

    const file = path.join(root, "services/pinpoint.json");
    const app = (dir) => ({ dirs: [path.join(root, "services", dir)], home: "" });
    assert.equal(usesGo("pnpm", { file }), false);
    assert.equal(usesGo("pnpm", { file, apps: { web: app("web"), billing: app("billing/cmd") } }), true);
    assert.equal(usesGo("pnpm", { file, apps: { web: app("web") } }), false);
  });
});

/** A recorder whose `go` says that it ran, and a `go` that installs it as `go install` would. */
const RECORDER = (version) => `#!/bin/sh
case "$1" in
  version) echo "pinpoint-go ${version}" ;;
  shim-dir) echo "$SHIM" ;;
esac
`;
const FILES = {
  "app/pinpoint.json": "{}",
  "shim/go": "#!/bin/sh\necho recorded\n",
  "recorder": RECORDER(`${GO_VERSION}.0`),
  "go/go": '#!/bin/sh\n[ "$1" = install ] || { echo plain; exit 0; }\necho "$2" >> "$LOG"\ncase "$2" in *@v$UNLISTED) echo "no matching versions for query" >&2; exit 1;; esac\n[ -z "$BROKEN" ] || { echo "no such host" >&2; exit 1; }\ncp "$RECORDER" "$GOBIN/pinpoint-go"\n',
  "old/pinpoint-go": RECORDER("0.1.0"),
  "same/pinpoint-go": RECORDER(`${GO_VERSION}.7`),
};

/** Runs the built CLI from a copy outside this repository, where there is no recorder source beside it. */
function released(root, command, { bins = ["go"], env = {} } = {}) {
  const copy = path.join(root, "node_modules/usepinpoint");
  if (!existsSync(copy)) {
    cpSync(path.join(packageDir, "dist"), path.join(copy, "dist"), { recursive: true });
    cpSync(path.join(packageDir, "package.json"), path.join(copy, "package.json"));
  }
  const log = path.join(root, "log");
  const result = spawnSync(process.execPath, [path.join(copy, "dist/cli.js"), "run", ...command], {
    cwd: path.join(root, "app"),
    encoding: "utf8",
    env: {
      PATH: [...bins.map((dir) => path.join(root, dir)), "/usr/bin", "/bin"].join(path.delimiter),
      HOME: root, XDG_CACHE_HOME: path.join(root, "cache"),
      SHIM: path.join(root, "shim"), RECORDER: path.join(root, "recorder"), LOG: log, ...env,
    },
  });
  return { ...result, installs: existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [] };
}

test("the Go recorder is installed on the first run that uses Go, and only then", () => {
  inDir(FILES, (root) => {
    const node = released(root, ["true"]);
    assert.deepEqual([node.status, node.stderr, node.installs], [0, "", []]);

    const first = released(root, ["go", "run", "."]);
    assert.equal(first.stdout, "recorded\n", first.stderr);
    assert.match(first.stderr, /installing pinpoint-go/);
    const second = released(root, ["go", "run", "."]);
    assert.deepEqual([second.stdout, second.stderr], ["recorded\n", ""]);
    assert.deepEqual(second.installs, [`${COMMAND}@v${GO_VERSION}`]);
  });
});

test("a recorder on PATH is used only if it has this CLI's major and minor version", () => {
  inDir(FILES, (root) => {
    assert.equal(released(root, ["go", "run", "."], { bins: ["same", "go"] }).installs.length, 0);
    assert.equal(released(root, ["go", "run", "."], { bins: ["old", "go"] }).installs.length, 1);
  });
});

test("a failed install is reported, and the command still runs", () => {
  inDir(FILES, (root) => {
    const run = released(root, ["go", "run", "."], { env: { BROKEN: "1" } });
    assert.equal(run.status, 0);
    assert.equal(run.stdout, "plain\n");
    assert.match(run.stderr, /Go code will not be recorded: no such host/);
  });
});

test("a recorder is brought up to date once a day, and the old one serves when that fails", () => {
  inDir(FILES, (root) => {
    released(root, ["go", "run", "."]);
    const bin = path.join(root, "cache/pinpoint-go", `pinpoint-go-${GO_VERSION}`);
    const age = () => utimesSync(bin, new Date(0), new Date(0));
    age();
    assert.equal(released(root, ["go", "run", "."]).installs.length, 2);
    age();
    const offline = released(root, ["go", "run", "."], { env: { BROKEN: "1" } });
    assert.deepEqual([offline.stdout, offline.stderr, offline.installs.length], ["recorded\n", "", 3]);
    assert.equal(released(root, ["go", "run", "."]).installs.length, 3);
  });
});

test("a version Go's proxy does not list yet is installed by its exact number", () => {
  inDir(FILES, (root) => {
    const run = released(root, ["go", "run", "."], { env: { UNLISTED: GO_VERSION } });
    assert.equal(run.stdout, "recorded\n", run.stderr);
    assert.deepEqual(run.installs, [`${COMMAND}@v${GO_VERSION}`, `${COMMAND}@v${GO_VERSION}.0`]);
  });
});

test("go.mod has the major version of the npm package", () => {
  const module = readFileSync(path.join(packageDir, "../../go/go.mod"), "utf8").match(/^module (.+)$/m)[1];
  assert.equal(COMMAND, `${module}/cmd/pinpoint-go`);
});

const hasGo = spawnSync("go", ["version"]).status === 0;

test("a Go program is recorded", { skip: hasGo ? false : "Go is not installed" }, () => {
  const main = 'package main\n\nimport "time"\n\nfunc slowAdd(a, b int) int {\n\ttime.Sleep(20 * time.Millisecond)\n\treturn a + b\n}\n\nfunc main() {\n\tprintln(slowAdd(2, 3))\n}\n';
  inDir({ "go.mod": "module example.com/adder\n\ngo 1.24\n", "main.go": main }, (root) => {
    const cli = (...args) => spawnSync(process.execPath, [path.join(packageDir, "dist/cli.js"), ...args], { cwd: root, encoding: "utf8" });
    const run = cli("run", "go", "run", ".");
    assert.equal(run.status, 0, run.stderr);
    assert.doesNotMatch(run.stderr, /will not be recorded/);
    assert.match(cli("show").stdout, /slowAdd/);
  });
});

test("Go programs are recorded as their app in pinpoint.json, from any directory", { skip: hasGo ? false : "Go is not installed" }, () => {
  const main = (name) => `package main\n\nimport "example.com/mono/shared"\n\nfunc ${name}() { shared.Shared() }\n\nfunc main() { ${name}() }\n`;
  const server = `package main

import (
	"net/http"
	"net/http/httptest"
	"time"

	"example.com/mono/shared"
)

func main() {
	s := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { shared.Shared() }))
	http.Get(s.URL)
	time.Sleep(500 * time.Millisecond)
}
`;
  const files = {
    "go.mod": "module example.com/mono\n\ngo 1.24\n",
    "shared/shared.go": 'package shared\n\nimport "time"\n\nfunc Shared() { time.Sleep(20 * time.Millisecond) }\n',
    "api/main.go": main("apiWork"),
    "worker/main.go": main("workerWork"),
    "other/main.go": server,
  };
  inDir(files, (root) => {
    const apps = (value) => writeFileSync(path.join(root, "pinpoint.json"), JSON.stringify({ out: "t.jsonl", apps: value }));
    /** The app and the recorded functions of the one trace that `go run` writes, or undefined. */
    const run = (dir, target) => {
      const out = path.join(root, "t.jsonl");
      rmSync(out, { force: true });
      const result = spawnSync(process.execPath, [path.join(packageDir, "dist/cli.js"), "run", "go", "run", target], { cwd: path.join(root, dir), encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      if (!existsSync(out)) return undefined;
      const lines = readFileSync(out, "utf8").trim().split("\n");
      assert.equal(lines.length, 1);
      const found = [];
      const walk = (node) => {
        if (node.fn.file) found.push(`${node.fn.file}:${node.fn.name}`);
        node.children.forEach(walk);
      };
      const trace = JSON.parse(lines[0]);
      walk(trace.tree);
      return [trace.app, ...found];
    };
    const api = ["api", "api/main.go:main", "api/main.go:apiWork", "shared/shared.go:Shared"];

    apps({ api: ["api", "shared"], worker: "worker" });
    // The worker is first, so the package they share is in the build cache before the API needs it.
    assert.deepEqual(run("worker", "."), ["worker", "main.go:main", "main.go:workerWork"]);
    assert.deepEqual(run("api", "."), api);
    assert.deepEqual(run(".", "./api"), api);
    assert.deepEqual(run(".", "./worker"), ["worker", "main.go:main", "main.go:workerWork"]);
    assert.equal(run("other", "."), undefined, "a program that is no app is not recorded");

    // Go does not know that pinpoint.json changes what it compiles.
    apps({ worker: "worker" });
    run("worker", ".");
    apps({ worker: ["worker", "shared"] });
    assert.deepEqual(run("worker", "."), ["worker", "worker/main.go:main", "worker/main.go:workerWork", "shared/shared.go:Shared"]);
  });
});
