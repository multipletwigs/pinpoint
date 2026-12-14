import { listItems, savePrices, type Item } from "./db.ts";
setInterval(syncPrices, Number(process.env.EVERY_MS ?? 10_000));
console.log("repricing every 10 seconds");

async function syncPrices() {
  const rates = await fetchRates();
  const items = await listItems();
  for (const item of items) reprice(item, rates.EUR);
  await savePrices(items);
}

async function fetchRates(): Promise<Record<string, number>> {
  const res = await fetch(RATES_URL);
  return await res.json();
}

function reprice(item: Item, rate: number) {
  item.price = Math.round(item.usd * rate * 100);
}

const RATES_URL = `${process.env.UPSTREAM ?? "http://localhost:4000"}/latest`;
