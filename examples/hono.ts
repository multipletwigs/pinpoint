import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { loadCart, markPaid } from "./db.ts";
const PAY_URL = `${process.env.UPSTREAM ?? "http://localhost:4000"}/charges`;
const app = new Hono();

app.post("/checkout/:cart", async (c) => {
  return c.json(await checkout(c.req.param("cart")));
});

async function checkout(cartId: string) {
  const cart = await loadCart(cartId);
  const charge = await chargeCard(cart.customer, cart.total);
  await markPaid(cartId, charge.id);
  return { paid: charge.id };
}

async function chargeCard(customer: string, amount: number) {
  const body = JSON.stringify({ customer, amount });
  const res = await fetch(PAY_URL, { method: "POST", body });
  if (!res.ok) throw new Error("card declined");
  return res.json();
}
serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) }, () => console.log("listening on http://localhost:3000"));
