import { appendFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readConfig, type Config } from "./config.ts";
import { installEdges } from "./edges.ts";
import { createRuntime } from "./runtime.ts";
import { transform } from "./transform.ts";
import type { Site, TraceMeta, TraceStats } from "./types.ts";

const SOURCE_FILE = /\.[mc]?[tj]sx?$/;

/**
 * Starts recording in this process: rewrites app modules as they load, installs the global `__t`
 * they call, and subscribes to I/O channels. Meant to run from `node --import @human/traces/register`.
 */
export function install(config: Config = readConfig()): void {
  const scope = globalThis as { __t?: unknown };
  if (scope.__t) return;

  const sites: Site[] = [];
  const stats: TraceStats = {
    files: 0,
    wrapped: 0,
    skipped: {},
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
    const meta: TraceMeta = { stats: { ...stats, transformMs: +stats.transformMs.toFixed(1), calls: runtime.callCount() }, sites };
    writeFileSync(`${config.out}.meta.json`, JSON.stringify(meta, null, 1));
  };
  const runtime = createRuntime(config, sites, stats, (line) => {
    appendFileSync(config.out, `${line}\n`);
    writeMeta();
  });
  scope.__t = runtime.api;
  installEdges(runtime);

  const rootPrefix = config.root + path.sep;
  registerHooks({
    load(url, context, nextLoad) {
      // Depending on registration order, another loader (tsx) has either already compiled this
      // module, or will compile whatever is returned here. transform() handles both inputs.
      const result = nextLoad(url, context);
      if (!url.startsWith("file://") || url.includes("/node_modules/") || result.source == null) return result;
      const file = fileURLToPath(url);
      if (!file.startsWith(rootPrefix) || !SOURCE_FILE.test(file)) return result;
      const src = typeof result.source === "string" ? result.source : new TextDecoder().decode(result.source);
      const start = performance.now();
      const out = transform(src, file, { root: config.root, firstId: sites.length });
      for (const site of out.sites) sites.push(site);
      stats.files++;
      stats.wrapped += out.sites.length;
      stats.unmapped += out.unmapped;
      for (const [kind, n] of Object.entries(out.skipped)) stats.skipped[kind] = (stats.skipped[kind] ?? 0) + n;
      stats.transformMs += performance.now() - start;
      if (config.dumpDir) {
        const dump = path.join(config.dumpDir, path.relative(config.root, file).replaceAll(path.sep, "__"));
        writeFileSync(`${dump}.in.js`, src);
        writeFileSync(`${dump}.out.js`, out.code);
      }
      return { ...result, source: out.code };
    },
  });

  process.on("exit", () => {
    runtime.flushAll();
    writeMeta();
  });
}

install();
