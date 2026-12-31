// Run by the Release workflow on every push to main. It compares main with the released tags, so
// running it again, or after a run that failed, picks up where things are:
//
//   1. A version in the files without a tag is tagged, with a GitHub release.
//   2. The changes since the last tags become one release pull request, updated in place.
//
// Node.js and Go share the major and minor version. The last number is each one's own:
//
//   type(go,node)!: or any other with "!"   3.0.0 for both
//   type(go,node):                          2.3.0 for both
//   type(go): or type(node):                2.3.1 for that one
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

const BRANCH = "release/next";
const REPO = process.env.GITHUB_REPOSITORY;
const URL = `https://github.com/${REPO}`;
/** The types that are released. refactor is, only when it breaks something. */
const TITLE = /^(feat|fix|perf|revert|refactor)\(([a-z,]+)\)(!)?: (.+)$/;

const run = (program, ...args) => execFileSync(program, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }).trim();
const git = (...args) => run("git", ...args);
const gh = (...args) => run("gh", ...args);
/** Sends `body` to GitHub's API and returns the field `pick` names. */
const post = (method, route, body, pick) =>
  execFileSync("gh", ["api", "-X", method, `repos/${REPO}/${route}`, "--input", "-", "--jq", pick], { input: JSON.stringify(body), encoding: "utf8", stdio: ["pipe", "pipe", "inherit"] }).trim();

const PACKAGE = "packages/pinpoint/package.json";
const SIDES = [
  {
    name: "node", label: "Node", file: PACKAGE,
    read: () => JSON.parse(readFileSync(PACKAGE, "utf8")).version,
    write: (version) => writeFileSync(PACKAGE, readFileSync(PACKAGE, "utf8").replace(/("version": ")[^"]+/, `$1${version}`)),
  },
  {
    // The file is written by the first release that Node.js and Go share.
    name: "go", label: "Go", file: "go/VERSION",
    read: () => (existsSync("go/VERSION") ? readFileSync("go/VERSION", "utf8").trim() : undefined),
    write: (version) => writeFileSync("go/VERSION", `${version}\n`),
  },
];

const parts = (version) => version.split(".").map(Number);
const compare = (a, b) => parts(a).map((n, i) => n - parts(b)[i]).find((n) => n !== 0) ?? 0;

/** The released versions of a side, oldest first, each with its tag. 2.1.0 was tagged before the sides had tags of their own. */
function released(side) {
  const pattern = side.name === "node" ? /^(?:node\/)?v(\d+\.\d+\.\d+)$/ : /^go\/v(\d+\.\d+\.\d+)$/;
  return git("tag", "--list").split("\n").map((tag) => ({ tag, version: pattern.exec(tag)?.[1] }))
    .filter(({ version }) => version).sort((a, b) => compare(a.version, b.version));
}

/** The changes to a side after `from`, up to `to`, newest first. */
function changes(side, from, to) {
  return git("log", "--first-parent", "--format=%H%x09%s", `${from}..${to}`).split("\n").filter(Boolean).flatMap((line) => {
    const [sha, title] = line.split("\t");
    const [, type, scope, breaking] = TITLE.exec(title) ?? [];
    const sides = scope?.split(",") ?? [];
    if (!sides.includes(side.name) && !breaking) return [];
    if (!type || (type === "refactor" && !breaking)) return [];
    return [{ sha, title, breaking: !!breaking, shared: sides.length > 1 }];
  });
}

/** The list GitHub writes for a release, with only this side's changes. */
function notes(side, from, to, tag) {
  const lines = changes(side, from, to).reverse().map(({ sha, title }) => {
    const login = gh("api", `repos/${REPO}/commits/${sha}`, "--jq", '.author.login // ""');
    const [, text, number] = /^(.*?)(?: \(#(\d+)\))?$/.exec(title);
    return `* ${text}${login ? ` by @${login}` : ""}${number ? ` in ${URL}/pull/${number}` : ""}`;
  });
  return `## What's Changed\n${lines.join("\n")}\n\n**Full Changelog**: ${URL}/compare/${from}...${tag}`;
}

/** Tags the versions that main has and GitHub does not, and returns their tags by side. */
function tagReleased() {
  const tags = {};
  const nodeTags = released(SIDES[0]);
  // Node last: npm is published only by the run that tags it, so nothing may fail after that.
  for (const side of SIDES.toReversed()) {
    const version = side.read();
    const all = released(side);
    if (!version || all.some((release) => release.version === version)) continue;
    const tag = `${side.name}/v${version}`;
    const commit = git("log", "-1", "--format=%H", "--", side.file);
    const from = (all.at(-1) ?? nodeTags.at(-1)).tag;
    // The tag exists as soon as this returns; the last line below brings it here.
    gh("release", "create", tag, "--target", commit, "--title", `${side.label} v${version}`, "--notes", notes(side, from, commit, tag), `--latest=${side.name === "node"}`);
    tags[side.name] = tag;
  }
  git("fetch", "--quiet", "--tags", "origin");
  return tags;
}

/** The version each side gets next, or undefined if nothing changed for it. */
function plan() {
  const pending = SIDES.map((side) => {
    const last = released(side).at(-1);
    return { side, version: side.read(), from: last?.tag, list: last ? changes(side, last.tag, "HEAD") : [] };
  });
  const all = pending.flatMap(({ list }) => list);
  const [major, minor] = parts(pending[0].version);
  const both = all.some((change) => change.breaking) ? `${major + 1}.0.0` : all.some((change) => change.shared) ? `${major}.${minor + 1}.0` : undefined;
  return pending.map(({ version, list, ...rest }) => {
    const patch = list.length ? `${version.replace(/\d+$/, "")}${parts(version)[2] + 1}` : undefined;
    return { ...rest, version, list, next: both ?? patch, major: both?.endsWith(".0.0") ? major + 1 : undefined };
  });
}

/** Makes the changed files one commit on top of main, as BRANCH. GitHub makes it, not git, so that it is signed and shows as verified. */
function commit(message) {
  git("add", "--all");
  const files = git("diff", "--cached", "--name-only").split("\n");
  const tree = post("POST", "git/trees", {
    base_tree: git("rev-parse", "HEAD^{tree}"),
    tree: files.map((file) => ({ path: file, mode: "100644", type: "blob", content: readFileSync(file, "utf8") })),
  }, ".sha");
  git("reset", "--quiet", "--hard");
  const sha = post("POST", "git/commits", { message, tree, parents: [git("rev-parse", "HEAD")] }, ".sha");
  if (git("ls-remote", "origin", `refs/heads/${BRANCH}`)) post("PATCH", `git/refs/heads/${BRANCH}`, { sha, force: true }, ".ref");
  else post("POST", "git/refs", { ref: `refs/heads/${BRANCH}`, sha }, ".ref");
}

/** Opens the release pull request or brings it up to date. Closes it if nothing is left to release. */
function propose() {
  const next = plan();
  const open = gh("pr", "list", "--head", BRANCH, "--state", "open", "--json", "number", "--jq", ".[0].number // \"\"");
  const releasing = next.filter((side) => side.next);
  if (!releasing.length) {
    if (open) gh("pr", "close", open, "--delete-branch", "--comment", "Nothing is left to release.");
    return "nothing to release";
  }

  const same = releasing.length === SIDES.length && releasing.every((side) => side.next === releasing[0].next);
  const title = `chore(main): release ${same ? releasing[0].next : releasing.map(({ side, next }) => `${side.name} ${next}`).join(", ")}`;
  const sections = next.map(({ side, version, next, list }) => {
    const lines = list.toReversed().map((change) => `* ${change.title}`);
    return `## ${side.label} ${next ? `${version ?? "(first release)"} → ${next}` : `${version ?? ""} (unchanged)`}\n${lines.join("\n") || "No changes of its own."}`;
  });
  const body = `Merging this releases the versions below. It is updated with every merge to \`main\`.\n\n${sections.join("\n\n")}`;

  for (const { side, next } of releasing) side.write(next);
  const { major } = next[0];
  if (major) {
    // Go has the major version in the module path.
    for (const file of git("grep", "-l", `usepinpoint.dev/go/v${major - 1}`, "--", ":!scripts").split("\n")) {
      writeFileSync(file, readFileSync(file, "utf8").replaceAll(`usepinpoint.dev/go/v${major - 1}`, `usepinpoint.dev/go/v${major}`));
    }
  }
  commit(title);

  if (open) gh("pr", "edit", open, "--title", title, "--body", body);
  else gh("pr", "create", "--head", BRANCH, "--base", "main", "--title", title, "--body", body);
  // A pull request opened with GITHUB_TOKEN does not start CI, but it may be started like this.
  gh("workflow", "run", "ci.yml", "--ref", BRANCH);
  return title;
}

const tags = tagReleased();
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `node=${tags.node ?? ""}\ngo=${tags.go ?? ""}\n`);
console.log(`released: ${Object.values(tags).join(", ") || "nothing"}`);
console.log(`next: ${propose()}`);
