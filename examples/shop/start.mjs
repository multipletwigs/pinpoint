// Only record the checkout, keeping asset requests and viewer traffic out of the demo.
import { resolve } from "node:path";
import { viewTraces } from "../../packages/pinpoint/dist/serve.js";

process.chdir(import.meta.dirname);
const file = resolve("traces.jsonl");
Object.assign(process.env, {
  PINPOINT_APP: "shop",
  PINPOINT_ROOT: resolve("checkout"),
  PINPOINT_OUT: file,
  PINPOINT_DETAIL: "full",
});
await import("../../packages/pinpoint/dist/register.js");
await import("./server.mjs");
await viewTraces({ file, explicit: true, port: 4747, fixed: false, open: false });
