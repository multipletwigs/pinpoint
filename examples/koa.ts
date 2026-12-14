import Koa from "koa";
import Router from "@koa/router";
import { loadCart, type Coupon } from "./db.ts";
const router = new Router();
router.get("/cart/:id/total", async (ctx) => {
  const cart = await loadCart(ctx.params.id);
  ctx.body = { total: applyDiscount(cart.total, cart.coupon) };
});

function applyDiscount(total: number, coupon: Coupon) {
  return total - total * coupon.percent;
}
new Koa().use(router.routes()).listen(3000, () => console.log("listening on http://localhost:3000"));
