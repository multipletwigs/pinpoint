import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { controlPath } from "../dist/control.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const page = fileURLToPath(new URL("../dist/viewer/index.html", import.meta.url));

test("a malformed request is answered, and the viewer keeps running", async (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), "pinpoint-serve-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // The page has its own build, which the tests do not need.
  if (!existsSync(page)) {
    mkdirSync(path.dirname(page), { recursive: true });
    writeFileSync(page, "");
    t.after(() => rmSync(path.dirname(page), { recursive: true, force: true }));
  }
  writeFileSync(path.join(cwd, "pinpoint.json"), JSON.stringify({ root: ".", out: "traces.jsonl" }));
  const viewer = spawn(process.execPath, [cli, "view", "--no-open", "--port", "4850"], { cwd });
  t.after(() => viewer.kill());
  let errors = "";
  viewer.stderr.on("data", (chunk) => (errors += chunk));
  const port = await new Promise((resolve, reject) => {
    viewer.stdout.on("data", (chunk) => resolve(/localhost:(\d+)/.exec(chunk)?.[1]));
    viewer.on("exit", () => reject(new Error(`the viewer stopped: ${errors}`)));
  });

  // Written by hand: fetch corrects or refuses these addresses before they are sent.
  const status = (method, target, body = "", headers = []) =>
    new Promise((resolve) => {
      let text = "";
      const socket = connect(Number(port), "127.0.0.1", () =>
        socket.write([`${method} ${target} HTTP/1.1`, `Host: localhost:${port}`, "Connection: close", "Content-Type: application/json", `Content-Length: ${body.length}`, ...headers, "", body].join("\r\n")),
      );
      socket.on("data", (chunk) => (text += chunk));
      socket.on("error", () => {});
      socket.on("close", () => resolve(Number(text.split(" ")[1])));
    });
  for (const target of ["/%E0%A4%A", "/api/%ff/traces", "//", "http://["]) assert.equal(await status("GET", target), 400, `GET ${target}`);
  const own = [`Origin: http://localhost:${port}`];
  const apps = `/api/${path.basename(cwd)}/apps`;
  for (const body of ["{", "null"]) {
    assert.equal(await status("POST", "/api/worktrees", body), 400, `worktrees ${body}`);
    assert.equal(await status("POST", apps, body, own), 400, `apps ${body}`);
  }
  // A file that cannot be written.
  mkdirSync(controlPath(path.join(cwd, "traces.jsonl")));
  assert.equal(await status("POST", apps, JSON.stringify({ app: "api", paused: true }), own), 500);
  assert.equal(await status("GET", "/api/worktrees"), 200, errors);
});
