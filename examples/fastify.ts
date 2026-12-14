import Fastify from "fastify";
import { db } from "./db.ts";
const app = Fastify();
app.get("/orders", async () => {
  const orders = await db.orders.list();
  for (const order of orders) {
    order.customer = await customerName(order.customerId);
  }
  return { orders };
});

async function customerName(id: string) {
  const customer = await db.customers.get(id);
  return customer.name;
}
await app.listen({ port: 3000 });
console.log("listening on http://localhost:3000");
