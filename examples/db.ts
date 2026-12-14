// A stand-in database: every call takes a few milliseconds, like a real one.
import { setTimeout as sleep } from "node:timers/promises";

export interface Order { item: string; qty: number }
export interface Coupon { code: string; percent: number }

const ORDERS: Record<string, Order> = { "42": { item: "tea", qty: 2 } };

export async function findOrder(id: string): Promise<Order | null> {
  await sleep(6);
  return ORDERS[id] ?? null;
}

export async function loadCart(id: string) {
  await sleep(6);
  return { id, total: 5997, coupon: { code: "SPRING10", percent: 10 } };
}

export const db = {
  customers: { get: (id: string) => sleep(6, { id, name: "Ada" }) },
  orders: { list: () => sleep(6, Array.from({ length: 20 }, (_, i) => ({ id: i + 1, customerId: `c_${i + 1}`, customer: "" }))) },
};
