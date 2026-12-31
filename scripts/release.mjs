// Releases Pinpoint. See USAGE, which "pnpm release --help" prints.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const USAGE = `pnpm release <patch|minor|major|x.y.z>      Release usepinpoint to npm.
pnpm release                               Tag the version on main, if an earlier release stopped before that.
pnpm release go <patch|minor|x.y.z>        Release the Go recorder. Do this first if it changed.
Add --dry-run to see what would happen.

An npm release opens a pull request with the new version and the newest Go recorder, waits for CI,
merges it and pushes the tag. The Release workflow then publishes to npm.`;

const PACKAGE = "packages/pinpoint/package.json";
const GO_PIN = "packages/pinpoint/src/go.ts";
const GO_DIR = "packages/pinpoint-go";
const PIN = /(GO_RECORDER = ")([^"]+)(")/;

process.chdir(fileURLToPath(new URL("..", import.meta.url)));

const stop = (message) => {
  console.error(`release: ${message}`);
  process.exit(1);
};
/** Runs a program and returns what it printed. */
const read = (program, ...args) => execFileSync(program, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
const run = (program, ...args) => void execFileSync(program, args, { stdio: "inherit" });

const ORDER = ["major", "minor", "patch"];
const parts = (version) => version.split(".").map(Number);
const newer = (a, b) => parts(a).map((n, i) => n - parts(b)[i]).find((n) => n !== 0) > 0;

/** The version `bump` asks for, which has to be newer than `current`. */
function next(current, bump) {
  const at = ORDER.indexOf(bump);
  const version = at < 0 ? bump : parts(current).map((n, i) => (i < at ? n : i === at ? n + 1 : 0)).join(".");
  if (!/^\d+\.\d+\.\d+$/.test(version)) stop(`"${bump}" is not patch, minor, major or a version such as 2.2.0`);
  if (!newer(version, current)) stop(`${version} is not newer than ${current}`);
  return version;
}

/** The released versions whose tags start with `prefix`, as GitHub has them, oldest first. */
const released = (prefix) =>
  read("git", "ls-remote", "--tags", "--refs", "origin", `refs/tags/${prefix}*`)
    .split("\n").filter(Boolean).map((line) => line.split(`refs/tags/${prefix}`)[1])
    .filter((version) => /^\d+\.\d+\.\d+$/.test(version)).sort((a, b) => (newer(a, b) ? 1 : -1));

async function confirm(question) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await terminal.question(`${question} [y/N] `);
  terminal.close();
  if (answer.trim().toLowerCase() !== "y") stop("stopped, nothing was changed");
}

function pushTag(tag, message, commit) {
  run("git", "tag", "-m", message, tag, commit);
  run("git", "push", "origin", `refs/tags/${tag}`);
}

/** Waits for the pull request's checks, which take a few seconds to be registered. */
async function checksPass(branch) {
  for (let tries = 0; read("gh", "pr", "view", branch, "--json", "statusCheckRollup", "--jq", ".statusCheckRollup | length") === "0"; tries++) {
    if (tries === 12) stop(`no checks started on ${branch}`);
    await sleep(5000);
  }
  try {
    run("gh", "pr", "checks", branch, "--watch", "--fail-fast");
  } catch {
    stop(`checks failed on ${branch}. Fix the pull request and merge it, then run "pnpm release"`);
  }
}

const words = process.argv.slice(2).filter((word) => word !== "--dry-run");
const dry = process.argv.includes("--dry-run");
if (words.includes("--help") || words.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
const go = words[0] === "go";
const [bump, extra] = go ? words.slice(1) : words;
if (extra !== undefined || (go && !bump)) stop(`unexpected arguments\n\n${USAGE}`);

if (read("git", "status", "--porcelain")) stop("commit or stash your changes first");
if (read("git", "branch", "--show-current") !== "main") stop("switch to main first");
run("git", "fetch", "-q", "--tags", "origin", "main");
if (read("git", "rev-parse", "HEAD") !== read("git", "rev-parse", "origin/main")) stop("main is not the same as origin/main; pull or push first");

const goPrefix = `${GO_DIR}/v`;
const goLatest = released(goPrefix).at(-1);

if (go) {
  const version = next(goLatest, bump);
  if (parts(version)[0] > 1) stop("from v2 the Go module path has to end in /v2; that needs a code change first");
  console.log(`Go recorder ${goLatest} → ${version}, from ${read("git", "log", "-1", "--format=%h %s")}`);
  if (dry) process.exit(0);
  await confirm("A Go version can never be changed or reused. Push the tag?");
  pushTag(`${goPrefix}${version}`, `pinpoint-go ${version}`, "HEAD");
  console.log('\nReleased. "pnpm release patch" makes usepinpoint use it.');
  process.exit(0);
}

const text = readFileSync(PACKAGE, "utf8");
const current = JSON.parse(text).version;
const tagged = released("v").includes(current);

if (!bump) {
  if (tagged) stop(`v${current} is already released\n\n${USAGE}`);
  console.log(`usepinpoint ${current} is on main without a tag.`);
  if (dry) process.exit(0);
  await confirm(`Push v${current} and publish it to npm?`);
  pushTag(`v${current}`, `usepinpoint ${current}`, "HEAD");
} else {
  if (!tagged) stop(`v${current} is on main but was never tagged. Run "pnpm release" first`);
  const version = next(current, bump);
  const source = readFileSync(GO_PIN, "utf8");
  const pinned = PIN.exec(source)[2];
  console.log(`usepinpoint ${current} → ${version}`);
  console.log(`Go recorder ${pinned === goLatest ? pinned : `${pinned} → ${goLatest}`}`);
  const unreleased = read("git", "log", "--oneline", `${goPrefix}${goLatest}..HEAD`, "--", GO_DIR, `:!${GO_DIR}/README.md`);
  if (unreleased) console.log(`\nNot in this release, because the Go recorder has not been released since:\n${unreleased}\nStop and run "pnpm release go patch" first to include it.\n`);
  if (dry) process.exit(0);
  await confirm("Open the pull request, merge it when CI passes, and publish to npm?");

  const branch = `release-${version}`;
  const title = `Release usepinpoint ${version}`;
  run("git", "switch", "-qc", branch);
  writeFileSync(PACKAGE, text.replace(`"version": "${current}"`, `"version": "${version}"`));
  writeFileSync(GO_PIN, source.replace(PIN, `$1${goLatest}$3`));
  run("git", "commit", "-qam", title);
  run("git", "push", "-qu", "origin", branch);
  const head = read("git", "rev-parse", "HEAD");
  run("git", "switch", "-q", "main");
  run("gh", "pr", "create", "--head", branch, "--title", title, "--body", `Releases \`usepinpoint\` ${version} with the Go recorder ${goLatest}. Opened by \`pnpm release\`.`);
  await checksPass(branch);
  run("gh", "pr", "merge", branch, "--squash", "--match-head-commit", head);
  run("git", "pull", "-q", "--ff-only", "origin", "main");
  // The merged commit itself, in case something else reached main meanwhile.
  pushTag(`v${version}`, `usepinpoint ${version}`, read("gh", "pr", "view", branch, "--json", "mergeCommit", "--jq", ".mergeCommit.oid"));
}
console.log(`\nPublishing. Follow it at ${read("gh", "repo", "view", "--json", "url", "--jq", ".url")}/actions/workflows/release.yml`);
