import { execFile, execFileSync, spawn } from "node:child_process";
import { createReadStream, existsSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readControl, setPaused } from "./control.ts";
import { clearHumanStore, getHumanView, readHumanMtime, readHumanStore } from "./human.ts";
import { findProject } from "./project.ts";
import { openTraces, type OpenTraceFile } from "./view/file.ts";
import { traceKey } from "./view/human.ts";

export interface ViewOptions {
  /** The trace file to show, as an absolute path. */
  file: string;
  /** Set when `pinpoint` run with no flags would read another file: the page adds `--file` to the commands it writes. */
  explicit: boolean;
  /** The port to listen on. Without `fixed`, the next free port after it is used when another program has it. */
  port: number;
  fixed: boolean;
  /** Open the page in the default browser. */
  open: boolean;
  /** A trace number to open the page at. */
  trace?: number;
  /** Services (apps) to filter the trace list to when opening the page. */
  apps?: string[];
}

/** One checkout with a trace file: a git worktree, or the directory `pinpoint view` was run in. */
interface Worktree {
  /** Its place in the page's address: `http://localhost:4747/<slug>/`. The directory's name, made unique. */
  slug: string;
  dir: string;
  branch?: string;
  file: string;
  explicit: boolean;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".map": "application/json",
  ".woff2": "font/woff2",
};

/** Where the built page is: `viewer/` beside this file in the published package. */
const PAGE = fileURLToPath(new URL("./viewer/", import.meta.url));
/** First path segments that are not worktrees. */
const RESERVED = new Set(["api", "assets"]);
/** How often, at most, git is asked again which worktrees exist. */
const DISCOVER_MS = 3000;

/** Parses `git worktree list --porcelain` output. */
function parseWorktrees(listing: string): { dir: string; branch?: string }[] {
  const found: { dir: string; branch?: string }[] = [];
  for (const line of listing.split("\n")) {
    if (line.startsWith("worktree ")) found.push({ dir: line.slice(9) });
    else if (line.startsWith("branch ") && found.length) found.at(-1)!.branch = line.slice(7).replace(/^refs\/heads\//, "");
  }
  return found;
}

/** The worktrees of the repository `cwd` is in, as git lists them. Empty outside a repository. */
function gitWorktrees(cwd: string): { dir: string; branch?: string }[] {
  try {
    const listing = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
    return parseWorktrees(listing);
  } catch {
    return [];
  }
}

/** Async version of `gitWorktrees` so live `/api/` polls never block the event loop on git. */
function gitWorktreesAsync(cwd: string): Promise<{ dir: string; branch?: string }[]> {
  return new Promise((resolve) => {
    execFile("git", ["worktree", "list", "--porcelain"], { cwd, encoding: "utf8", timeout: 5000 }, (err, stdout) => {
      resolve(err ? [] : parseWorktrees(stdout));
    });
  });
}

/** The trace file `pinpoint` reads by default when run in `dir`, if that can be worked out. */
function defaultFileIn(dir: string): string | undefined {
  try {
    return findProject(dir)?.out ?? path.join(dir, "traces.jsonl");
  } catch {
    // A pinpoint.json that cannot be read: that worktree is left out.
    return undefined;
  }
}

/** What a second `pinpoint view` sends to the one already running. */
interface Joining {
  cwd: string;
  file: string;
  explicit: boolean;
}

/**
 * Shows the traces in the browser. One server shows every worktree of the repository, each at
 * its own path (`/<worktree>/`), and any other directory `pinpoint view` is later run in: that
 * run adds its trace file to the server already listening and exits.
 */
export async function viewTraces(options: ViewOptions): Promise<void> {
  const cwd = process.cwd();
  const queryParts: string[] = [];
  if (options.trace !== undefined) queryParts.push(`trace=${options.trace}`);
  if (options.apps?.length) queryParts.push(`app=${options.apps.map(encodeURIComponent).join(",")}`);
  const query = queryParts.length ? `?${queryParts.join("&")}` : "";
  const address = (port: number, slug: string): string => `http://localhost:${port}/${encodeURIComponent(slug)}/${query}`;

  // A viewer already on the port takes this worktree too, so every worktree is one address apart.
  try {
    const res = await fetch(`http://127.0.0.1:${options.port}/api/worktrees`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd, file: options.file, explicit: options.explicit } satisfies Joining),
      signal: AbortSignal.timeout(2000),
    });
    const body = (await res.json()) as { pinpoint?: boolean; slug?: string };
    if (res.ok && body.pinpoint && typeof body.slug === "string") {
      const url = address(options.port, body.slug);
      console.log(`Pinpoint viewer: ${url}\nAdded ${options.file} to the viewer already running on port ${options.port}.`);
      if (options.open) openBrowser(url);
      return;
    }
  } catch {
    // Nothing is listening there, or it is not a Pinpoint viewer: start one.
  }

  if (!existsSync(path.join(PAGE, "index.html"))) throw new Error(`the viewer page is missing from ${PAGE}; in the Pinpoint repository, build it with "pnpm build"`);

  const worktrees: Worktree[] = [];
  const add = (dir: string, file: string, explicit: boolean, branch?: string): Worktree => {
    const known = worktrees.find((w) => w.file === file);
    if (known) {
      known.branch = branch ?? known.branch;
      return known;
    }
    const base = path.basename(dir) || "traces";
    let slug = base;
    for (let n = 2; RESERVED.has(slug) || worktrees.some((w) => w.slug === slug); n++) slug = `${base}-${n}`;
    const worktree: Worktree = { slug, dir, file, explicit, ...(branch === undefined ? {} : { branch }) };
    worktrees.push(worktree);
    return worktree;
  };

  /** Directories `pinpoint view` was run in; git is asked about each one's repository. */
  const origins: string[] = [];
  let discovered = 0;
  let discovering = false;
  const applyWorktrees = (origin: string, all: { dir: string; branch?: string }[]): void => {
    const mine = all.filter((w) => origin === w.dir || origin.startsWith(w.dir + path.sep)).sort((a, b) => b.dir.length - a.dir.length)[0];
    if (!mine) return;
    const inside = path.relative(mine.dir, origin);
    for (const w of all) {
      const file = defaultFileIn(path.join(w.dir, inside));
      if (file && existsSync(file)) add(w.dir, file, false, w.branch);
    }
  };
  /**
   * Adds the worktrees that have a trace file. `cwd` may be a directory inside a worktree (an
   * app in a monorepo): the same directory is looked at in each of the others.
   */
  const discoverSync = (): void => {
    discovered = Date.now();
    for (const origin of origins) applyWorktrees(origin, gitWorktrees(origin));
  };
  const discover = (): void => {
    if (discovering || Date.now() - discovered < DISCOVER_MS) return;
    discovering = true;
    discovered = Date.now();
    void Promise.all(origins.map((origin) => gitWorktreesAsync(origin).then((all) => applyWorktrees(origin, all)))).finally(() => {
      discovering = false;
    });
  };
  const join = (from: Joining): Worktree => {
    const all = gitWorktrees(from.cwd);
    const mine = all.filter((w) => from.cwd === w.dir || from.cwd.startsWith(w.dir + path.sep)).sort((a, b) => b.dir.length - a.dir.length)[0];
    if (!origins.includes(from.cwd)) origins.push(from.cwd);
    return add(mine?.dir ?? from.cwd, from.file, from.explicit, mine?.branch);
  };
  const first = join({ cwd, file: options.file, explicit: options.explicit });
  discoverSync();

  const open = new Map<Worktree, { traces?: OpenTraceFile; generation: number }>();
  /** The worktree's trace file, with what was appended since it was last asked for. */
  const current = (worktree: Worktree): { traces?: OpenTraceFile; generation: number } => {
    let state = open.get(worktree);
    if (!state) open.set(worktree, (state = { generation: 0 }));
    if (state.traces && !state.traces.grow()) {
      state.traces.close();
      state.traces = undefined;
      // Tells the page its trace numbers no longer hold.
      state.generation++;
    }
    if (!state.traces) {
      try {
        state.traces = openTraces(worktree.file);
        state.generation++;
      } catch (error) {
        // No file is the state before the first trace and after "pinpoint clear".
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    return state;
  };

  const send = (res: ServerResponse, status: number, type: string, body: string): void => {
    res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
    res.end(body);
  };
  const json = (res: ServerResponse, status: number, body: unknown): void => send(res, status, "application/json", JSON.stringify(body));
  /** The apps that can be paused: those pinpoint.json names and any paused already. The page adds the ones its traces name. */
  const appsOf = (worktree: Worktree): { name: string; paused: boolean }[] => {
    const { paused } = readControl(worktree.file);
    let named: string[] = [];
    try {
      named = Object.keys((findProject(path.dirname(worktree.file)) ?? findProject(worktree.dir))?.apps ?? {});
    } catch {
      // A pinpoint.json that cannot be read names no apps.
    }
    return [...new Set([...named, ...paused])].map((name) => ({ name, paused: paused.includes(name) }));
  };
  const listed = (): { slug: string; dir: string; branch?: string }[] => worktrees.map(({ slug, dir, branch }) => ({ slug, dir, branch }));

  const server = createServer((req, res) => {
    // Traces hold whatever the app handled, so only this server's own page may read them: no
    // request that names another host (a domain pointed at 127.0.0.1), none made by another site's page.
    const site = req.headers["sec-fetch-site"];
    if (!/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(req.headers.host ?? "") || (site !== undefined && site !== "same-origin" && site !== "none")) return send(res, 403, "text/plain", "Pinpoint serves traces to its own page only.");
    let url: URL;
    let parts: string[];
    try {
      url = new URL(req.url ?? "/", "http://localhost");
      parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    } catch {
      // "//" is not a URL, and "%ff" is not text.
      return send(res, 400, "text/plain", "Bad request");
    }

    if (req.method === "POST" && url.pathname === "/api/worktrees") {
      // Another "pinpoint view" on this machine adding its trace file. Browsers send an Origin with a POST; a command does not.
      if (req.headers.origin !== undefined || !req.headers["content-type"]?.startsWith("application/json")) return send(res, 403, "text/plain", "Only the pinpoint command adds a worktree.");
      return void readJson(req).then(
        (body) => {
          const from = body as Partial<Joining>;
          if (typeof from.cwd !== "string" || typeof from.file !== "string" || !path.isAbsolute(from.cwd) || !path.isAbsolute(from.file)) return json(res, 400, { error: "cwd and file must be absolute paths" });
          json(res, 200, { pinpoint: true, slug: join({ cwd: from.cwd, file: from.file, explicit: from.explicit === true }).slug });
        },
        () => json(res, 400, { error: "not a JSON object" }),
      );
    }
    if (req.method === "POST" && parts[0] === "api" && (parts[2] === "apps" || parts[2] === "clear")) {
      // The page pausing or resuming an app, or clearing the traces. Only this server's own page may: it names itself as the origin.
      const worktree = worktrees.find((w) => w.slug === parts[1]);
      if (!worktree) return json(res, 404, { error: "no such worktree" });
      if (req.headers.origin !== `http://${req.headers.host}` || !req.headers["content-type"]?.startsWith("application/json")) return send(res, 403, "text/plain", "Only the Pinpoint page changes this.");
      if (parts[2] === "clear") {
        // What "pinpoint clear" does: the file goes, and the recorder starts a new one at its next trace.
        try {
          rmSync(worktree.file, { force: true });
          clearHumanStore(worktree.file);
        } catch (error) {
          return json(res, 500, { error: `cannot clear ${worktree.file}: ${(error as Error).message}` });
        }
        return json(res, 200, { cleared: true });
      }
      return void readJson(req).then(
        (body) => {
          const { app, paused } = body as { app?: unknown; paused?: unknown };
          if (typeof app !== "string" || !app || app.length > 200 || typeof paused !== "boolean") return json(res, 400, { error: "app and paused are needed" });
          try {
            setPaused(worktree.file, app, paused);
          } catch (error) {
            return json(res, 500, { error: `cannot pause or resume ${app}: ${(error as Error).message}` });
          }
          json(res, 200, { apps: appsOf(worktree) });
        },
        () => json(res, 400, { error: "not a JSON object" }),
      );
    }
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "text/plain", "GET only");

    if (parts[0] === "api") {
      discover();
      if (parts.length === 2 && parts[1] === "worktrees") return json(res, 200, { pinpoint: true, worktrees: listed() });
      const worktree = worktrees.find((w) => w.slug === parts[1]);
      if (!worktree) return json(res, 404, { error: `no worktree "${parts[1] ?? ""}" is being shown`, worktrees: listed() });
      try {
        const { traces, generation } = current(worktree);
        const count = traces?.count ?? 0;
        if (parts[2] === "traces") {
          // The page says what it already has; it gets the traces written since, or all of them when the file was replaced.
          const same = Number(url.searchParams.get("gen")) === generation;
          const from = same ? Math.min(Math.max(Number(url.searchParams.get("from")) || 0, 0), count) : 0;
          const headers = [];
          for (let i = from; i < count; i++) headers.push(traces!.header(i));
          const humanRev = readHumanMtime(worktree.file);
          const humanSpans: Record<number, number> = {};
          if (humanRev > 0 && traces) {
            const store = readHumanStore(worktree.file);
            if (Object.keys(store).length) {
              for (let i = 0; i < count; i++) {
                const view = store[traceKey(traces.header(i))];
                if (view) humanSpans[i] = view.spans.length;
              }
            }
          }
          return json(res, 200, { file: path.relative(worktree.dir, worktree.file), flag: worktree.explicit ? worktree.file : "", dir: worktree.dir, gen: generation, from, count, bytes: traces?.bytes ?? 0, traces: headers, worktrees: listed(), apps: appsOf(worktree), humanRev, humanSpans });
        }
        if (parts[2] === "trace") {
          const n = Number(url.searchParams.get("n"));
          if (Number(url.searchParams.get("gen")) !== generation) return json(res, 409, { error: "the trace file was cleared or replaced" });
          if (!traces || !Number.isInteger(n) || n < 1 || n > count) return json(res, 404, { error: `no trace ${n}` });
          return send(res, 200, "application/json", traces.raw(n - 1));
        }
        if (parts[2] === "human") {
          const n = Number(url.searchParams.get("n"));
          if (Number(url.searchParams.get("gen")) !== generation) return json(res, 409, { error: "the trace file was cleared or replaced" });
          if (!traces || !Number.isInteger(n) || n < 1 || n > count) return json(res, 404, { error: `no trace ${n}` });
          return json(res, 200, { human: getHumanView(worktree.file, traces.header(n - 1)) ?? null });
        }
      } catch (error) {
        return json(res, 500, { error: `cannot read ${worktree.file}: ${(error as Error).message}` });
      }
      return json(res, 404, { error: "not found" });
    }

    // The address without a worktree goes to the one this command was run in.
    if (!parts.length) {
      res.writeHead(302, { location: `/${encodeURIComponent(first.slug)}/${url.search}`, "cache-control": "no-store" });
      return void res.end();
    }
    // The page's own files. Any other path is the page itself, which reads the worktree from its address.
    const wanted = path.join(PAGE, path.normalize(url.pathname));
    const asset = parts[0] === "assets" && wanted.startsWith(PAGE) && existsSync(wanted) && statSync(wanted).isFile() ? wanted : path.join(PAGE, "index.html");
    res.writeHead(200, { "content-type": TYPES[path.extname(asset)] ?? "application/octet-stream", "cache-control": parts[0] === "assets" ? "max-age=31536000, immutable" : "no-store", "x-content-type-options": "nosniff" });
    if (req.method === "HEAD") res.end();
    // The page can be gone for a moment while it is being built again.
    else createReadStream(asset).on("error", () => res.destroy()).pipe(res);
  });

  let port = options.port;
  server.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EADDRINUSE" && !options.fixed && port < options.port + 20) return server.listen(++port, "127.0.0.1");
    console.error(`pinpoint: cannot serve the viewer on port ${port}: ${error.code === "EADDRINUSE" ? "another program is using the port" : error.message}`);
    process.exit(1);
  });
  server.on("listening", () => {
    const url = address(port, first.slug);
    const others = worktrees.filter((w) => w !== first);
    console.log(
      `Pinpoint viewer: ${url}\nShowing ${options.file}, and new traces as they are written.` +
        (others.length ? `\nOther worktrees:\n${others.map((w) => `  http://localhost:${port}/${encodeURIComponent(w.slug)}/${w.branch ? `  (${w.branch})` : ""}`).join("\n")}` : "") +
        "\nCtrl+C stops it.",
    );
    if (options.open) openBrowser(url);
  });
  server.listen(port, "127.0.0.1");
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, () => process.exit(0));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => {
      text += chunk;
      if (text.length > 64 * 1024) reject(new Error("too large"));
    });
    req.on("end", () => resolve(text));
    req.on("error", reject);
  });
}

async function readJson(req: IncomingMessage): Promise<object> {
  const body = JSON.parse(await readBody(req)) as unknown;
  if (typeof body !== "object" || body === null) throw new Error("not an object");
  return body;
}

function openBrowser(address: string): void {
  const [command, ...args] = process.platform === "darwin" ? ["open", address] : process.platform === "win32" ? ["cmd", "/c", "start", "", address] : ["xdg-open", address];
  // No browser to open (a remote shell, a container) is not an error: the address is printed.
  spawn(command!, args, { stdio: "ignore", detached: true })
    .on("error", () => {})
    .unref();
}
