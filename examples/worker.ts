interface Item { sku: string; usd: number; currency: string; price?: number }
type Rates = Record<string, number>;
const ITEMS: Item[] = [{ sku: "tea", usd: 20, currency: "EUR" }, { sku: "mug", usd: 12, currency: "GBP" }, { sku: "pot", usd: 45, currency: "EUR" }];

setInterval(syncPrices, 10_000);
console.log("repricing every 10 seconds");

async function syncPrices() {
  const rates = await fetchRates();
  for (const item of ITEMS) reprice(item, rates);
}

async function fetchRates(): Promise<Rates> {
  const res = await fetch("http://localhost:4000/latest");
  return (await res.json()) as Rates;
}

function reprice(item: Item, rates: Rates) {
  item.price = Math.round(item.usd * rates[item.currency]! * 100);
}
