// A stand-in database: every query takes a few milliseconds, like a real one.
import { setTimeout as sleep } from "node:timers/promises";

export interface Order { id: string; customerId: string; total: number; item?: string; qty?: number; customer?: string }
export interface Customer { id: string; name: string }
export interface Coupon { code: string; percent: number }
export interface Cart { id: string; customer: string; total: number; coupon: string }
export interface User { id: string; name: string }
export interface Item { sku: string; usd: number; price?: number }

const MS = 6;
const ORDERS: Order[] = [];
for (let i = 1; i <= 20; i++) ORDERS.push({ id: String(i), customerId: `c_${i}`, total: 3998 });
const ITEMS: Item[] = [{ sku: "tea", usd: 20 }, { sku: "mug", usd: 12 }, { sku: "pot", usd: 45 }];
const RATES: Record<string, number> = { EUR: 0.92, GBP: 0.79 };
const SESSIONS: Record<string, string> = { tok_9f2: "u_1" };

export async function findOrder(id: string): Promise<Order | null> {
  await sleep(MS);
  return id === "42" ? { id, customerId: "c_1", total: 3998, item: "tea", qty: 2 } : null;
}
export async function listOrders(status: string): Promise<Order[]> {
  await sleep(MS);
  return structuredClone(status === "open" ? ORDERS : ORDERS.slice(0, 2));
}
export async function countOrders(userId: string): Promise<number> {
  await sleep(MS);
  return userId === "u_1" ? 3 : 0;
}
export async function getCustomer(id?: string): Promise<Customer | null> {
  await sleep(MS);
  return id ? { id, name: "Ada" } : null;
}
export async function loadCart(id: string): Promise<Cart> {
  await sleep(MS);
  return id === "42" ? { id, customer: "cus_9", total: 5997, coupon: "SPRING10" } : { id, customer: "cus_4", total: 2000, coupon: "WELCOME" };
}
export async function markPaid(cartId: string, chargeId: string): Promise<void> {
  await sleep(MS);
}
export async function findCoupon(code: string): Promise<Coupon | null> {
  await sleep(MS);
  return code === "SPRING10" ? { code, percent: 10 } : code === "WELCOME" ? { code, percent: 0.1 } : null;
}
export async function findSession(token: string): Promise<{ userId: string } | null> {
  await sleep(MS);
  return SESSIONS[token] ? { userId: SESSIONS[token] } : null;
}
export async function getUser(id: string): Promise<User> {
  await sleep(MS);
  return { id, name: "Ada" };
}
export async function findItem(sku: string): Promise<Item | null> {
  await sleep(MS);
  return ITEMS.find((item) => item.sku === sku) ?? null;
}
export async function listItems(): Promise<Item[]> {
  await sleep(MS);
  return structuredClone(ITEMS);
}
export async function savePrices(items: Item[]): Promise<number> {
  await sleep(MS);
  return items.length;
}
export async function findRate(currency: string): Promise<{ currency: string; rate: number } | null> {
  await sleep(MS);
  return RATES[currency] ? { currency, rate: RATES[currency] } : null;
}
