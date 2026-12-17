const $ = selector => document.querySelector(selector);
const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const prints = document.querySelectorAll("[data-print]");
const coupons = document.querySelectorAll(".coupons button");
const modal = $("dialog");
let cart = { sierra: 1, coast: 1, coupon: "" };
let pending = false;

function render({ subtotal, total, discount, items }) {
  const count = cart.sierra + cart.coast;
  $("#count").textContent = count === 1 ? "1 item" : count + " items";
  for (const row of prints) {
    const qty = cart[row.dataset.print];
    row.querySelector("output").textContent = qty;
    row.querySelector("strong").textContent = money.format(items[row.dataset.print]);
    row.querySelector("button:first-child").disabled = qty === 0 || count === 1;
    row.querySelector("button:last-child").disabled = qty === 9;
  }
  for (const button of coupons) button.setAttribute("aria-pressed", button.textContent === cart.coupon);
  $("#code").value = cart.coupon;
  $("#subtotal").textContent = money.format(subtotal);
  $("#savings").hidden = !cart.coupon;
  $("#remove").textContent = cart.coupon;
  $("#discount").textContent = money.format(-discount);
  $("#total").textContent = money.format(total);
  $("#total").classList.toggle("negative", total < 0);
  $("#order").disabled = total < 0;
  if (total < 0) $("#error").textContent = "Your total is negative. Try a different discount code.";
}

async function checkout(params, order) {
  const url = (order ? "/api/orders?" : "/api/cart?") + new URLSearchParams(params);
  const response = await fetch(url, { method: order ? "POST" : "GET" });
  return { response, result: await response.json() };
}

async function update(changes, order = false) {
  if (pending) return;
  pending = true;
  const next = { ...cart, ...changes };
  $("#error").textContent = "";
  $("#result").textContent = "";
  try {
    const { response, result } = await checkout(next, order);
    if (!response.ok) {
      $("#error").textContent = result.error;
      return;
    }
    cart = next;
    render(result);
    if (order) {
      $("#receipt").textContent = `Your demo order totaled ${money.format(result.total)}. No payment was taken.`;
      modal.showModal();
    }
  } catch {
    $("#error").textContent = "Couldn’t reach the shop. Check the server and try again.";
  } finally {
    pending = false;
  }
}

// Send one independent request without changing the bag or its applied coupon.
for (const button of document.querySelectorAll("[data-scenario]")) {
  button.onclick = async () => {
    if (pending) return;
    pending = true;
    const output = $("#result");
    const { scenario } = button.dataset;
    const { sierra, coast } = cart;
    const order = scenario !== "coupon";
    output.classList.remove("failed");
    output.textContent = "Checking…";
    try {
      const params = order ? { sierra, coast, scenario } : { sierra, coast, coupon: "VIP20" };
      const { response, result } = await checkout(params, order);
      output.classList.toggle("failed", !response.ok);
      output.textContent = `HTTP ${response.status} · ${result.error ?? money.format(result.total)}`;
    } catch {
      output.textContent = "Couldn’t reach the shop. Check the server and try again.";
    } finally {
      pending = false;
    }
  };
}

for (const row of prints) {
  const key = row.dataset.print;
  row.querySelector("button:first-child").onclick = () => update({ [key]: cart[key] - 1 });
  row.querySelector("button:last-child").onclick = () => update({ [key]: cart[key] + 1 });
}
for (const button of coupons) button.onclick = () => update({ coupon: button.textContent });
$("form").onsubmit = event => {
  event.preventDefault();
  update({ coupon: $("#code").value.trim().toUpperCase() });
};
$("#remove").onclick = () => update({ coupon: "" });
$("#order").onclick = () => update({}, true);
modal.onclose = () => update({ sierra: 1, coast: 1, coupon: "" });
update({});
