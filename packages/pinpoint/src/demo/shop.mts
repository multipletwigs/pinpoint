import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";

// Two $100 carts, each with a different 10% coupon.
const carts: Record<string, string> = { "41": "WELCOME", "42": "SPRING10" };

function findRate(code: string): number {
  const rates = JSON.parse(readFileSync("coupons.json", "utf8"));
  return rates[code];
}

function applyDiscount(subtotal: number, rate: number) {
  return subtotal - subtotal * rate;
}

function totalOf(id: string) {
  const rate = findRate(carts[id]!);
  return applyDiscount(100, rate);
}

const server = createServer((req, res) => {
  const id = req.url!.split("/")[2]!;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify({ total: totalOf(id) }));
});

server.listen(0, "127.0.0.1");
await once(server, "listening");
try {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing shop address");
  for (const id of ["41", "42"]) {
    const path = `/cart/${id}/total`;
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`);
    console.log(JSON.stringify({ path, status: response.status, body: await response.json() }));
  }
} finally {
  server.close();
}
