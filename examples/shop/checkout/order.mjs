import { priceCart } from "./pricing.mjs";

export class StockError extends Error {}
export class PaymentError extends Error {}

function reservePrint(name, quantity, available) {
  if (quantity > available) {
    throw new StockError(`${name}: requested ${quantity}, only ${available} left`);
  }
}

async function chargeCard(total, gateway) {
  const response = await fetch(gateway, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ amount: Math.round(total * 100), currency: "USD" }),
    signal: AbortSignal.timeout(3000),
  });
  const payment = await response.json();
  if (!response.ok) throw new PaymentError(`Payment failed (${response.status}): ${payment.error}`);
  return payment.id;
}

export async function placeOrder(sierra, coast, coupon, scenario, port) {
  const cart = priceCart(sierra, coast, coupon);
  if (cart.error) return cart;
  if (cart.total < 0) return { error: "Can’t place an order with a negative total." };

  const available = scenario === "sold-out" ? 0 : 9;
  reservePrint("High Sierra", sierra, available);
  reservePrint("Big Sur", coast, available);
  const gateway = `http://127.0.0.1:${port}/payments`;
  await chargeCard(cart.total, scenario === "outage" ? gateway + "/offline" : gateway);
  return cart;
}
