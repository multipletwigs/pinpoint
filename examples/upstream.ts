// The other services the examples call: a payment provider that declines large charges, an
// exchange-rate feed that leaves out EUR every third time, and a users and orders service whose
// orders are down for one user. Each takes a little while, like a real one.
import { createServer } from "node:http";

type Reply = [status: number, body: string, ms: number];
let feeds = 0;

const ROUTES: Record<string, (body: string) => Reply> = {
  "/charges": (body) => (JSON.parse(body).amount > 5000 ? [402, '{"error":"card_declined"}', 35] : [200, '{"id":"ch_1"}', 35]),
  "/latest": () => [200, ++feeds % 3 ? '{"EUR":0.92,"GBP":0.79}' : '{"GBP":0.79}', 30],
  "/users/u_3": () => [200, '{"id":"u_3","name":"Grace"}', 12],
  "/orders/u_3": () => [200, '[{"id":"o_1"},{"id":"o_2"}]', 12],
  "/users/u_7": () => [200, '{"id":"u_7","name":"Ada"}', 12],
  "/orders/u_7": () => [503, '{"error":"orders database is restarting"}', 4],
};

createServer(async (req, res) => {
  let sent = "";
  for await (const chunk of req) sent += chunk;
  const [status, body, ms] = ROUTES[req.url ?? ""]?.(sent) ?? [404, "{}", 0];
  res.setHeader("content-type", "application/json");
  setTimeout(() => res.writeHead(status).end(body), ms);
}).listen(Number(process.env.PORT ?? 4000), () => console.log("upstream on http://localhost:4000"));
