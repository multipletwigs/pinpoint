import { rmSync } from "node:fs";
import { clearHumanStore } from "./human.ts";
import { clearMeta } from "./meta.ts";

/** Deletes a trace file and what was recorded beside it. Rules and paused apps stay: they are for the traces to come. */
export function clearTraces(out: string): void {
  rmSync(out, { force: true });
  clearHumanStore(out);
  clearMeta(out);
}
