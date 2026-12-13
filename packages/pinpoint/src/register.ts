import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openPlanCache } from "./cache.ts";
import { readConfig, type Config } from "./config.ts";
import { createRuleSource } from "./control.ts";
import { installEdges } from "./edges.ts";
import { createRuntime } from "./runtime.ts";
import { apply, plan } from "./transform.ts";
import type { Site, TraceMeta, TraceStats } from "./types.ts";

const SOURCE_FILE = /\.[mc]?[tj]sx?$/;

/**
 * Starts recording in this process: rewrites app modules as they load, installs the global `__t`
 * they call, and subscribes to I/O channels. Meant to run from `node --import pinpoint-cli/register`.
 */
export function install(config: Config = readConfig()): void {
  const scope = globalThis as { __t?: unknown };
  if (scope.__t || !config.enabled) return;
  mkdirSync(path.dirname(config.out), { recursive: true });

  // Site 0 is the root of the startup trace; the functions of each file follow as it loads.
  const sites: Site[] = [{ file: "", line: 0, name: "startup" }];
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
  );
  scope.__t = runtime.api;
  installEdges(runtime);

  const cache = openPlanCache(config.cacheDir, config.root);
  const rootPrefixes = config.roots.map((dir) => dir + path.sep);
  registerHooks({
    load(url, context, nextLoad) {
      // Depending on registration order, another loader (tsx) has either already compiled this
      // module, or will compile whatever is returned here. plan() handles both inputs.
      const result = nextLoad(url, context);
      if (!url.startsWith("file://") || url.includes("/node_modules/") || result.source == null) return result;
      const file = fileURLToPath(url);
      if (!SOURCE_FILE.test(file) || !rootPrefixes.some((prefix) => file.startsWith(prefix))) return result;
      const src = typeof result.source === "string" ? result.source : new TextDecoder().decode(result.source);
      const start = performance.now();
      const key = cache.key(src, file);
      let filePlan = cache.get(key);
      if (filePlan) stats.cacheHits++;
      else cache.set(key, (filePlan = plan(src, file, config.root)));
      const code = apply(src, filePlan, sites.length);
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

  process.on("exit", () => {
    runtime.flushAll();
    writeMeta();
    cache.save();
  });
}

install();
