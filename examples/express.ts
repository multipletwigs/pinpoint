import express from "express";
import { findOrder, getCustomer, type Order } from "./db.ts";
const app = express();
const PRICES: Record<string, number> = { tea: 1999 };

app.get("/orders/:id", async (req, res) => {
  res.json(await getOrder(req.params.id));
});

async function getOrder(id: string) {
  const order = await findOrder(id);
  const customer = await customerOf(order);
  return { ...order, customer, total: priceOf(order) };
}

async function customerOf(order: Order | null) {
  const customer = await getCustomer(order?.customerId);
  return customer?.name ?? "guest";
}

const priceOf = (order: Order) => order.qty * PRICES[order.item];
app.listen(Number(process.env.PORT ?? 3000), () => console.log("listening on http://localhost:3000"));
