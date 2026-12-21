// pinpoint.json here records only the checkout, keeping asset requests and viewer traffic out.
import { resolve } from "node:path";
import { viewTraces } from "../../packages/pinpoint/dist/serve.js";

process.chdir(import.meta.dirname);
const file = resolve("traces.jsonl");
await import("../../packages/pinpoint/dist/register.js");
await import("./server.mjs");
await viewTraces({ file, explicit: true, port: 4747, fixed: false, open: false });
