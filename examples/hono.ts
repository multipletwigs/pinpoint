import { serve } from "@hono/node-server";
import { Hono } from "hono";
const PAY_URL = "http://localhost:4000/charges";
interface Cart { customer: string; total: number }
const app = new Hono();
app.post("/checkout", async (c) => {
  const cart = await c.req.json();
  return c.json(await checkout(cart));
});

async function checkout(cart: Cart) {
  const charge = await chargeCard(cart.customer, cart.total);
  return { paid: charge.id };
}

async function chargeCard(customer: string, amount: number) {
  const body = JSON.stringify({ customer, amount });
  const res = await fetch(PAY_URL, { method: "POST", body });
  if (!res.ok) throw new Error("card declined");
  return res.json();
}
serve({ fetch: app.fetch, port: 3000 }, () => console.log("listening on http://localhost:3000"));
