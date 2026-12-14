import express from "express";
import { findOrder, type Order } from "./db.ts";
const app = express();
app.get("/orders/:id", async (req, res) => {
  res.json(await getOrder(req.params.id));
});
app.listen(3000, () => console.log("listening on http://localhost:3000"));

async function getOrder(id: string) {
  const order = await findOrder(id);
  return { ...order, total: priceOf(order!) };
}

function priceOf(order: Order) {
  return order.qty * PRICES[order.item]!;
}
const PRICES: Record<string, number> = { tea: 1999 };

