import Fastify from "fastify";
import { getCustomer, listOrders, type Order } from "./db.ts";
const app = Fastify();

app.get("/orders", async (req) => {
  const status = req.query.status ?? "open";
  const orders = await listOrders(status);
  for (const order of orders) {
    order.customer = await customerName(order.customerId);
  }
  return { orders, total: totalOf(orders) };
});

async function customerName(id: string) {
  const customer = await getCustomer(id);
  return customer.name;
}

function totalOf(orders: Order[]) {
  return orders.reduce((sum, order) => sum + order.total, 0);
}
await app.listen({ port: Number(process.env.PORT ?? 3000) });
console.log("listening on http://localhost:3000");
