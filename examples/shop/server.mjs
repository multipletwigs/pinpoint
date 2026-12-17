import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { priceCart } from "./checkout/pricing.mjs";
import { PaymentError, placeOrder, StockError } from "./checkout/order.mjs";

const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/shop.css", ["shop.css", "text/css"]],
  ["/shop.js", ["shop.js", "text/javascript"]],
  ["/sierra.svg", ["sierra.svg", "image/svg+xml"]],
  ["/coast.svg", ["coast.svg", "image/svg+xml"]],
]);

const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, "http://localhost");
  res.setHeader("Cache-Control", "no-store");
  const asset = assets.get(pathname);
  if (asset && req.method === "GET") {
    const [name, type] = asset;
    res.setHeader("Content-Type", type + "; charset=utf-8");
    return res.end(readFileSync(new URL(name, import.meta.url)));
  }

  // The mock gateway runs on the same port. Only checkout calls are instrumented.
  if (req.method === "POST" && (pathname === "/payments" || pathname === "/payments/offline")) {
    req.resume();
    res.setHeader("Content-Type", "application/json");
    if (pathname === "/payments/offline") {
      return res.writeHead(503).end(JSON.stringify({ error: "processor_unavailable", retryAfter: 30 }));
    }
    return res.end(JSON.stringify({ id: "demo_payment" }));
  }

  const order = pathname === "/api/orders" && req.method === "POST";
  if (!order && !(pathname === "/api/cart" && req.method === "GET")) return res.writeHead(404).end();
  const sierra = Number(searchParams.get("sierra"));
  const coast = Number(searchParams.get("coast"));
  const coupon = (searchParams.get("coupon") ?? "").trim().toUpperCase();
  res.setHeader("Content-Type", "application/json");
  if (![sierra, coast].every(n => Number.isInteger(n) && n >= 0 && n <= 9) || sierra + coast === 0) {
    return res.writeHead(400).end(JSON.stringify({ error: "Choose at least one print and up to nine of each." }));
  }
  try {
    const cart = order
      ? await placeOrder(sierra, coast, coupon, searchParams.get("scenario"), server.address().port)
      : priceCart(sierra, coast, coupon);
    res.writeHead(cart.error ? 422 : order ? 201 : 200).end(JSON.stringify(cart));
  } catch (error) {
    if (error instanceof StockError) return res.writeHead(409).end(JSON.stringify({ error: "A print in your bag just sold out." }));
    if (error instanceof PaymentError) return res.writeHead(502).end(JSON.stringify({ error: "Payment failed. Please try again later." }));
    console.error(error);
    res.writeHead(500).end(JSON.stringify({ error: "Couldn’t calculate your total. Please try again." }));
  }
});

server.listen(Number(process.env.PORT ?? 3000), "127.0.0.1");
await once(server, "listening");
console.log(`Fieldwork shop: http://localhost:${server.address().port}/`);
