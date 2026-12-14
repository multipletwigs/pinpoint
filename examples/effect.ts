import { createServer, type ServerResponse } from "node:http";
import { basename } from "node:path";
import { Effect } from "effect";
import { getJson } from "./http.ts";
const API = process.env.UPSTREAM ?? "http://localhost:4000";
const GUEST = { name: "guest", orders: 0 };
const send = (res: ServerResponse, body: unknown) => res.end(JSON.stringify(body));

createServer((req, res) => {
  const page = dashboard(basename(req.url ?? ""));
  const safe = page.pipe(Effect.orElseSucceed(() => GUEST));
  Effect.runPromise(safe).then((body) => send(res, body));
}).listen(Number(process.env.PORT ?? 3000), () => console.log("listening on http://localhost:3000"));

const dashboard = Effect.fn("dashboard")(function* (id: string) {
  const user = yield* loadUser(id);
  const orders = yield* loadOrders(id);
  return { name: user.name, orders: orders.length };
});

const loadUser = Effect.fn("loadUser")(function* (id: string) {
  return yield* getJson(`${API}/users/${id}`);
});

const loadOrders = Effect.fn("loadOrders")(function* (id: string) {
  return yield* getJson(`${API}/orders/${id}`);
});
