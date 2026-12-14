import Koa from "koa";
import Router from "@koa/router";
import { findCoupon, loadCart, type Coupon } from "./db.ts";
const router = new Router();

router.get("/cart/:id/total", async (ctx) => {
  ctx.body = { total: await totalOf(ctx.params.id) };
});

async function totalOf(cartId: string) {
  const cart = await loadCart(cartId);
  const coupon = await findCoupon(cart.coupon);
  return applyDiscount(cart.total, coupon);
}

function applyDiscount(total: number, coupon: Coupon | null) {
  if (!coupon) return total;
  return total - total * coupon.percent;
}

const app = new Koa().use(router.routes());
app.listen(Number(process.env.PORT ?? 3000), () => console.log("listening on http://localhost:3000"));
