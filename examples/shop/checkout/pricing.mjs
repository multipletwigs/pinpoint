import { readFileSync } from "node:fs";

function findRate(code) {
  const rates = JSON.parse(readFileSync(new URL("coupons.json", import.meta.url), "utf8"));
  if (!Object.hasOwn(rates, code)) return null;
  if (!Number.isFinite(rates[code])) throw new Error(`Missing discount rate for ${code}`);
  return rates[code];
}

function applyDiscount(subtotal, rate) {
  return subtotal - Math.round(subtotal * rate * 100) / 100;
}

export function priceCart(sierra, coast, coupon) {
  const items = { sierra: sierra * 60, coast: coast * 40 };
  const subtotal = items.sierra + items.coast;
  const rate = coupon ? findRate(coupon) : 0;
  if (rate === null) return { error: "That code isn’t valid. Try WELCOME or SPRING10." };
  const total = applyDiscount(subtotal, rate);
  return { subtotal, coupon, discount: subtotal - total, total, items };
}
