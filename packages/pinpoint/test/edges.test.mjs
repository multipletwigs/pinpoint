import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { numberedCalls, tracesFromText } from "../dist/view/index.js";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

/**
 * Records a program in which each function named in `calls` makes one request, and returns those
 * requests by function. In the program, `port` is a server and `closed` a port nothing listens on.
 */
function record(t, calls) {
  const cwd = mkdtempSync(path.join(tmpdir(), "pinpoint-edges-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // Outside the recorded root, so only the client side is in the traces.
  writeFileSync(
    path.join(cwd, "server.mjs"),
    `import http from "node:http";
const listen = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server.address().port)));
const server = http.createServer((req, res) => {
  if (req.url === "/hang") return;
  if (req.url !== "/cut") return res.end("ok");
  res.writeHead(200, { "content-length": 100 });
  res.write("part", () => res.destroy());
});
export const port = await listen(server);
const other = http.createServer();
export const closed = await listen(other);
await new Promise((resolve) => other.close(resolve));
export const get = (options, before) => new Promise((resolve) => {
  const req = http.get({ host: "127.0.0.1", ...options }, (res) => res.on("error", () => {}).on("close", resolve).resume());
  req.on("error", resolve);
  before?.(req);
});
`,
  );
  execFileSync("mkdir", ["-p", path.join(cwd, "app")]);
  writeFileSync(
    path.join(cwd, "app", "client.mjs"),
    `import { closed, get, port } from "../server.mjs";
${Object.entries(calls)
  .map(([name, body]) => `async function ${name}() { await ${body}; }`)
  .join("\n")}
async function run() { ${Object.keys(calls)
      .map((name) => `await ${name}();`)
      .join(" ")} }
await run();
console.log(JSON.stringify({ port, closed }));
process.exit(0);
`,
  );
  writeFileSync(path.join(cwd, "pinpoint.json"), JSON.stringify({ root: "app", out: "traces.jsonl" }));
  const stdout = execFileSync(process.execPath, [cli, "run", process.execPath, "app/client.mjs"], { cwd, encoding: "utf8", timeout: 15000 });
  const file = tracesFromText(readFileSync(path.join(cwd, "traces.jsonl"), "utf8"));
  const edges = {};
  for (let i = 0; i < file.count; i++) for (const call of numberedCalls(file.record(i))) if (call.edges) edges[call.fn.name] = call.edges[0];
  return { ...JSON.parse(stdout.trim().split("\n").at(-1)), edges };
}

test("a node:http request is recorded with the port it went to, whatever its Host header says", (t) => {
  const { port, closed, edges } = record(t, {
    plain: `get({ port, path: "/a" })`,
    virtualHost: `get({ port, path: "/a", headers: { Host: "app.local" } })`,
    forwardedHost: `get({ port, path: "/a", headers: { host: "127.0.0.1:3000" } })`,
    refusedVirtualHost: `get({ port: closed, path: "/a", headers: { Host: "app.local" } })`,
    ipv6: `get({ host: "::1", port: closed, path: "/a" })`,
    defaultPort: `get({ port: 80, path: "/a" })`,
  });
  assert.equal(edges.plain.url, `http://127.0.0.1:${port}/a`);
  assert.equal(edges.virtualHost.url, `http://127.0.0.1:${port}/a`);
  assert.equal(edges.forwardedHost.url, `http://127.0.0.1:${port}/a`);
  assert.equal(edges.refusedVirtualHost.url, `http://127.0.0.1:${closed}/a`);
  assert.equal(edges.ipv6.url, `http://[::1]:${closed}/a`);
  assert.equal(edges.defaultPort.url, "http://127.0.0.1/a");
});

test("a node:http request that fails is recorded with its error and duration", (t) => {
  const { closed, edges } = record(t, {
    refused: `get({ port: closed })`,
    aborted: `get({ port, path: "/hang" }, (req) => setTimeout(() => req.destroy(), 20))`,
    cutOff: `get({ port, path: "/cut" })`,
  });
  assert.equal(edges.refused.error, `connect ECONNREFUSED 127.0.0.1:${closed}`);
  assert.ok(edges.refused.tEnd >= edges.refused.t0);
  assert.equal(edges.aborted.error, "socket hang up");
  assert.ok(edges.aborted.tEnd - edges.aborted.t0 >= 15, `expected at least 15ms, got ${edges.aborted.tEnd - edges.aborted.t0}`);
  assert.equal(edges.cutOff.status, 200);
  assert.equal(edges.cutOff.error, "aborted");
});

test("a request refused on every address of a name says so", (t) => {
  const { closed, edges } = record(t, {
    // What "localhost" gives where it has an IPv6 and an IPv4 address.
    viaHttp: `get({ host: "both.test", port: closed, lookup: (_host, _options, done) => done(null, [{ address: "127.0.0.1", family: 4 }, { address: "127.0.0.2", family: 4 }]) })`,
  });
  assert.equal(edges.viaHttp.error, `connect ECONNREFUSED 127.0.0.1:${closed}, connect ECONNREFUSED 127.0.0.2:${closed}`);
  assert.equal(edges.viaHttp.url, `http://both.test:${closed}/`);
});
