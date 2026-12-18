import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openPlanCache } from "./cache.ts";
import { readConfig, type Config } from "./config.ts";
import { createRuleSource } from "./control.ts";
import { installEdges } from "./edges.ts";
import { createRuntime } from "./runtime.ts";
import { externalMapUrl, readInlineMap, type RawSourceMap } from "./sourcemap.ts";
import { apply, plan } from "./transform.ts";
import type { Site, TraceMeta, TraceStats } from "./types.ts";

const SOURCE_FILE = /\.[mc]?[tj]sx?$/;

/**
 * Starts recording in this process: rewrites app modules as they load, installs the global `__t`
 * they call, and subscribes to I/O channels. Meant to run from `node --import usepinpoint/register`.
 */
export function install(config: Config = readConfig()): void {
  const scope = globalThis as { __t?: unknown };
  if (scope.__t || !config.enabled) return;
  mkdirSync(path.dirname(config.out), { recursive: true });

  // Site 0 is the root of the startup trace; the functions of each file follow as it loads.
  // Site 1 is the root of a request whose calls the framework starts one by one (Next.js).
  // Site 2 is the root of what an Effect fiber runs outside any generator.
  const sites: Site[] = [
    { file: "", line: 0, name: "startup" },
    { file: "", line: 0, name: "request" },
    { file: "", line: 0, name: "fiber" },
  ];
  const stats: TraceStats = {
    files: 0,
    wrapped: 0,
    cacheHits: 0,
    skipped: Object.create(null) as Record<string, number>,
    unmapped: 0,
    transformMs: 0,
    roots: 0,
    late: 0,
    orphanEdges: 0,
    overwritten: 0,
    flushMsMax: 0,
    calls: 0,
  };

  const writeMeta = (): void => {
    clearTimeout(metaTimer);
    metaTimer = undefined;
    const meta: TraceMeta = { stats: { ...stats, transformMs: +stats.transformMs.toFixed(1), calls: runtime.callCount() }, sites };
    writeFileSync(`${config.out}.meta.json`, JSON.stringify(meta, null, 1));
  };
  // The meta file lists every instrumented function, so it is written shortly after a trace, not with each one.
  let metaTimer: NodeJS.Timeout | undefined;
  const runtime = createRuntime(
    config,
    sites,
    stats,
    (line) => {
      appendFileSync(config.out, `${line}\n`);
      metaTimer ??= setTimeout(writeMeta, 500).unref();
    },
    createRuleSource(config.out, config.app),
    0,
    1,
    2,
  );
  scope.__t = runtime.api;
  installEdges(runtime);

  const cache = openPlanCache(config.cacheDir, config.root);
  const rootPrefixes = config.roots.map((dir) => dir + path.sep);
  const bundlePrefixes = config.bundles.map((dir) => dir + path.sep);
  // How a bundle's map names a file under a root. Most chunks hold only packages; this tells
  // from the map's text, before any of it is parsed.
  const rootUrls = config.roots.map((dir) => `${pathToFileURL(dir).href}/`);
  /**
   * The map a built file points at, when that map is a file of its own. "foreign" when the map
   * names its sources by URL and none is the app's: the file holds only other people's code.
   */
  const builtMap = (src: string, file: string): { text: string; payload: RawSourceMap } | "foreign" | undefined => {
    const url = externalMapUrl(src);
    if (url === null) return undefined;
    try {
      const text = readFileSync(path.resolve(path.dirname(file), decodeURIComponent(url)), "utf8");
      if (text.includes("file://") && !rootUrls.some((root) => text.includes(root))) return "foreign";
      return { text, payload: JSON.parse(text) as RawSourceMap };
    } catch {
      // No map to read: the file is recorded as it is if it is in a root, and left alone if not.
      return undefined;
    }
  };
  registerHooks({
    load(url, context, nextLoad) {
      // Depending on registration order, another loader (tsx) has either already compiled this
      // module, or will compile whatever is returned here. plan() handles both inputs.
      const result = nextLoad(url, context);
      if (!url.startsWith("file://") || url.includes("/node_modules/") || result.source == null) return result;
      const file = fileURLToPath(url);
      const inRoot = rootPrefixes.some((prefix) => file.startsWith(prefix));
      if (!SOURCE_FILE.test(file) || !(inRoot || bundlePrefixes.some((prefix) => file.startsWith(prefix)))) return result;
      const src = typeof result.source === "string" ? result.source : new TextDecoder().decode(result.source);
      const start = performance.now();
      const built = builtMap(src, file);
      if (built === "foreign" || (!built && !inRoot)) return result;
      const map = built;
      const key = cache.key(map ? `${src}\0${map.text}` : src, file);
      let filePlan = cache.get(key);
      const inline = readInlineMap(src);
      if (filePlan) stats.cacheHits++;
      else cache.set(key, (filePlan = plan(src, file, config.root, map?.payload, inline)));
      const code = apply(src, filePlan, sites.length, inline);
      for (const site of filePlan.sites) sites.push(site);
      stats.files++;
      stats.wrapped += filePlan.sites.length;
      stats.unmapped += filePlan.unmapped;
      for (const [kind, n] of Object.entries(filePlan.skipped)) stats.skipped[kind] = (stats.skipped[kind] ?? 0) + n;
      stats.transformMs += performance.now() - start;
      if (config.dumpDir) {
        mkdirSync(config.dumpDir, { recursive: true });
        const dump = path.join(config.dumpDir, path.relative(config.root, file).replaceAll(path.sep, "__"));
        writeFileSync(`${dump}.in.js`, src);
        writeFileSync(`${dump}.out.js`, code);
      }
      return { ...result, source: code };
    },
  });

  const finish = (): void => {
    runtime.flushAll();
    writeMeta();
    cache.save();
  };
  process.on("exit", finish);
  // A signal nothing else handles kills the process without "exit", so what is in flight is
  // written here and the signal sent again. When the app has its own handler, that decides.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    const last = (): void => {
      if (process.listenerCount(signal) > 1) return;
      process.removeListener(signal, last);
      finish();
      process.kill(process.pid, signal);
    };
    process.on(signal, last);
  }
}

install();
