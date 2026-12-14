import { highlight } from "sugar-high";
import "./style.css";

/**
 * One tab of the example: a made-up source file, what `pinpoint show` prints for one run of it,
 * and the run a step at a time.
 */
interface Example {
  tab: string;
  /** What goes wrong in this run, in a sentence. */
  note: string;
  code: string[];
  /** Each line is what started and how it ended. */
  trace: [starts: string, ends: string][];
  /**
   * The source line the box moves to (0 for none), then the trace pieces that appear there, named
   * s<line> for a line's start and e<line> for its ending.
   */
  steps: [line: number, ...pieces: string[]][];
  /** Other commands the agent runs around `pinpoint show`, each with what it prints. */
  before?: Command[];
  after?: Command[];
}
type Command = [command: string, ...prints: string[]];

const lines = (code: string): string[] => code.split("\n");

/**
 * Each example is a different thing going wrong, on a different kind of app. The traces follow
 * what Pinpoint printed when each was run for real.
 */
const EXAMPLES: Example[] = [
  {
    tab: "Express",
    note: "An order that does not exist reaches priceOf as null.",
    code: lines(`const app = express();

app.get("/orders/:id", async (req, res) => {
  res.json(await getOrder(req.params.id));
});

async function getOrder(id: string) {
  const order = await findOrder(id);
  return { ...order, total: priceOf(order) };
}

function priceOf(order: Order) {
  return order.qty * PRICES[order.item];
}`),
    trace: [
      ["api  GET /orders/7", " → 500  4/4 calls"],
      ['  #1 get("/orders/:id")→ server.ts:3(…)', " ✗ from #4  7ms"],
      ['    #2 getOrder :7("7")', " ✗ from #4  7ms"],
      ['      #3 findOrder db.ts:4("7")', " → null  6ms"],
      ["      #4 priceOf server.ts:12(null)", " ✗ TypeError: Cannot read properties of null (reading 'qty')"],
    ],
    steps: [[3, "s0", "s1"], [4], [7, "s2"], [8, "s3", "e3"], [9], [12, "s4"], [13, "e4"], [9, "e2"], [4, "e1"], [0, "e0"]],
    after: [["pinpoint call 4", "#4 priceOf server.ts:12  0.03ms", "args: [null]", "threw: TypeError: Cannot read properties of null (reading 'qty')"]],
  },
  {
    tab: "Hono",
    note: "The payment provider declines the card, and its response says why.",
    code: lines(`app.post("/checkout", async (c) => {
  const cart = await c.req.json();
  return c.json(await checkout(cart));
});

async function checkout(cart: Cart) {
  const charge = await chargeCard(cart.customer, cart.total);
  return { paid: charge.id };
}

async function chargeCard(customer: string, amount: number) {
  const body = JSON.stringify({ customer, amount });
  const res = await fetch(PAY_URL, { method: "POST", body });
  if (!res.ok) throw new Error("card declined");
  return res.json();
}`),
    trace: [
      ["api  POST /checkout", " → 500  3/3 calls"],
      ['  #1 post("/checkout")→ server.ts:1(…)', " ✗ from #3  40ms"],
      ['    #2 checkout :6({customer:"cus_9", total:5997})', " ✗ from #3  39ms"],
      ['      #3 chargeCard :11("cus_9", 5997)', " ✗ Error: card declined  39ms"],
      ["        ⇢ POST https://pay.example.com/charges", " → 402  +3ms 36ms"],
      ["", '          req {"customer":"cus_9","amount":5997}'],
      ["", '          res {"error":"card_declined"}'],
    ],
    steps: [[1, "s0", "s1"], [3], [6, "s2"], [7], [11, "s3"], [13, "s4", "e5"], [13, "e4", "e6"], [14, "e3"], [7, "e2"], [3, "e1"], [0, "e0"]],
    after: [["pinpoint find cus_9", "trace 2  api  POST /checkout → 500", '  #2 checkout server.ts:6  args: [{customer:"cus_9", total:5997}]', '  #3 chargeCard server.ts:11  args: ["cus_9", 5997]', '  #3 chargeCard server.ts:11  ⇢ POST  req: {"customer":"cus_9","amount":5997}']],
  },
  {
    tab: "Fastify",
    note: "A slow list: one database lookup per order, twenty in a row.",
    code: lines(`const app = Fastify();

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
}`),
    trace: [
      ["api  GET /orders", " → 200  21/21 calls"],
      ["", "  slowest: #2 customerName 7ms, #5 customerName 7ms, #14 customerName 7ms"],
      ['  #1 get("/orders")→ server.ts:3()', " → {orders:[{…}, {…}, {…}, {…}, …+16]}  143ms"],
      ["    #2–#21 customerName :11 ×20", ' first("c_1") … last("c_20")'],
    ],
    steps: [[3, "s0", "s2"], [4], [5], [6], [11, "s3"], [12], [13], [6], [11], [12], [13], [6], [11], [12], [13, "e3"], [8, "e2"], [0, "e1", "e0"]],
    after: [["pinpoint top", "api  GET /orders → 200  21 calls  143.16ms", "  calls  under each  function", "     20         0.0  customerName server.ts:11", '      1          20  get("/orders")→ server.ts:3']],
  },
  {
    tab: "Koa",
    note: "A 200 with the wrong total: the coupon's percent is 10 where the code expects 0.1.",
    code: lines(`const router = new Router();

router.get("/cart/:id/total", async (ctx) => {
  const cart = await loadCart(ctx.params.id);
  ctx.body = { total: applyDiscount(cart.total, cart.coupon) };
});

function applyDiscount(total: number, coupon: Coupon) {
  return total - total * coupon.percent;
}`),
    trace: [
      ["api  GET /cart/42/total", " → 200  2/3 calls"],
      ['  #1 get("/cart/:id/total")→ server.ts:3(…)', "  7ms"],
      ['    #2 loadCart cart.ts:4("42")', ' → {id:"42", total:5997, coupon:{code:"SPRING10", percent:10}}  7ms'],
      ['    applyDiscount server.ts:8 ×1 (5997, {code:"SPRING10", percent:10})', " → -53973"],
    ],
    steps: [[3, "s0", "s1"], [4, "s2", "e2"], [5], [8, "s3"], [9, "e3"], [5], [6, "e1"], [0, "e0"]],
    after: [
      [
        "pinpoint find SPRING10",
        "trace 2  api  GET /cart/42/total → 200",
        '  under #1 get("/cart/:id/total")→ server.ts:3  applyDiscount ×1  args: [5997, {code:"SPRING10", percent:10}]',
        '  #2 loadCart cart.ts:4  returned: {id:"42", total:5997, coupon:{code:"SPRING10", percent:10}}',
      ],
    ],
  },
  {
    tab: "Next.js",
    note: "A slow route: nearly all of its 819 ms is one request to another service.",
    code: lines(`export async function GET() {
  const user = await getUser();
  const picks = await getPicks(user.id);
  return Response.json({ user, picks });
}

async function getUser() {
  return db.users.current();
}

async function getPicks(userId: string) {
  const res = await fetch(\`\${PICKS_URL}?user=\${userId}\`);
  return await res.json();
}`),
    trace: [
      ["web  GET /api/picks", " → 200  3/4 calls"],
      ["  #1–#2 request › GET", "  819ms  (+1 counted calls; --under 1 --all)"],
      ['    #3 getPicks app/api/picks/route.ts:11("u_1")', ' → ["tea", "mug"]  806ms'],
      ["      ⇢ GET https://picks.example.com/picks?user=u_1", " → 200  +8ms 804ms"],
      ["", '        res ["tea","mug"]'],
    ],
    steps: [[1, "s0", "s1"], [2], [7], [8], [3], [11, "s2"], [12, "s3"], [12, "e3", "e4"], [13, "e2"], [4], [0, "e1", "e0"]],
    before: [["pinpoint list", "  1  10:11:03  web  GET /api/picks → 200  3/4 calls  819.48ms", "", "1 traces, 0.9 KB."]],
    after: [["pinpoint call 3 --only io", "#3 getPicks app/api/picks/route.ts:11  806.17ms", "⇢ GET https://picks.example.com/picks?user=u_1 → 200  +8.17ms 803.53ms", '  res: ["tea","mug"]']],
  },
  {
    tab: "node:http",
    note: "A 401: the header says bearer in lower case, so the token is never found.",
    code: lines(`createServer((req, res) => {
  const user = authenticate(req.headers.authorization);
  if (!user) return res.writeHead(401).end();
  res.end(JSON.stringify(profile(user)));
}).listen(3000);

function authenticate(header?: string) {
  const token = header?.replace("Bearer ", "");
  return token ? verify(token) : null;
}

function verify(token: string) {
  return sessions.get(token) ?? null;
}`),
    trace: [
      ["api  GET /me", " → 401  1/3 calls"],
      ["  #1 createServer→ server.ts:1(…)", "  1ms"],
      ['    authenticate :7 ×1 ("bearer tok_9f2")', " → null"],
      ["", "    (+1 inside those)"],
    ],
    steps: [[1, "s0", "s1"], [2], [7, "s2"], [8], [9], [12], [13], [9, "e2", "e3"], [3, "e1"], [0, "e0"]],
    before: [["pinpoint list", "  1  10:10:22  api  [startup]  1/2 calls  0.02ms", "  2  10:10:22  api  GET /me → 401  1/3 calls  1.25ms", "", "2 traces, 8.5 KB."]],
  },
  {
    tab: "Effect",
    note: "A 200 with a guest's dashboard for a real user: the orders service answered 503 and the fallback hid it.",
    code: lines(`createServer((req, res) => {
  const page = dashboard(basename(req.url));
  const safe = page.pipe(Effect.orElseSucceed(() => GUEST));
  Effect.runPromise(safe).then((body) => send(res, body));
});

const dashboard = Effect.fn("dashboard")(function* (id: string) {
  const user = yield* loadUser(id);
  const orders = yield* loadOrders(id);
  return { name: user.name, orders: orders.length };
});

const loadUser = Effect.fn("loadUser")(function* (id: string) {
  return yield* getJson(\`\${API}/users/\${id}\`);
});

const loadOrders = Effect.fn("loadOrders")(function* (id: string) {
  return yield* getJson(\`\${API}/orders/\${id}\`);
});`),
    trace: [
      ["api  GET /dashboard/u_7", " → 200  6/11 calls"],
      ["  #1 createServer→ server.ts:1(…)", "  7ms"],
      ['    #2 dashboard :7("u_7")', "  18ms  [did not finish]"],
      ['      #3 loadUser :13("u_7")', ' → {id:"u_7", name:"Ada"}  15ms'],
      ["        #4 tryPromise→ http.ts:5()", "  15ms"],
      ["          ⇢ GET https://api.example.com/users/u_7", " → 200  +6ms 12ms"],
      ['      #5 loadOrders server.ts:17("u_7")', "  2ms  [did not finish]"],
      ["        #6 tryPromise→ http.ts:5()", " ✗ Error: 503 from /orders/u_7  2ms"],
      ["          ⇢ GET https://api.example.com/orders/u_7", " → 503  +19ms 1ms"],
      ["", '            res {"error":"orders database is restarting"}'],
      ["    orElseSucceed→ server.ts:3 ×1", ' () → {name:"guest", orders:0}'],
      ["    then→ :4 ×1", ' ({name:"guest", orders:0})'],
    ],
    steps: [[1, "s0", "s1"], [2], [7, "s2"], [8, "s3"], [14, "s4", "s5"], [14, "e5", "e4"], [8, "e3"], [9, "s6"], [18, "s7", "s8"], [18, "e8", "e9", "e7"], [9, "e6", "e2"], [3, "s10", "e10"], [4, "s11", "e11"], [0, "e1", "e0"]],
    after: [["pinpoint call 6", "#6 tryPromise→ http.ts:5  1.53ms", "args: []", "threw: Error: 503 from /orders/u_7", "⇢ GET https://api.example.com/orders/u_7 → 503  +18.97ms 1.10ms", '  res: {"error":"orders database is restarting"}']],
  },
  {
    tab: "Worker",
    note: "No request at all: a timer tick, recorded as a background trace.",
    code: lines(`setInterval(syncPrices, 60_000);

async function syncPrices() {
  const rates = await fetchRates();
  for (const item of ITEMS) reprice(item, rates.EUR);
}

async function fetchRates() {
  const res = await fetch(RATES_URL);
  return await res.json();
}

function reprice(item: Item, rate: number) {
  item.price = Math.round(item.usd * rate * 100);
}`),
    trace: [
      ["worker  [background] syncPrices", "  2/5 calls"],
      ["  #1 syncPrices worker.ts:3()", "  51ms"],
      ["    #2 fetchRates :8()", " → {EUR:0.92, GBP:0.79}  50ms"],
      ["      ⇢ GET https://rates.example.com/latest", " → 200  +18ms 30ms"],
      ["", '        res {"EUR":0.92,"GBP":0.79}'],
      ["    reprice :13 ×3", ' first({sku:"tea", usd:20, price:1840}, 0.92) … last({sku:"pot", usd:45, price:4140}, 0.92)'],
    ],
    steps: [[1], [3, "s0", "s1"], [4], [8, "s2"], [9, "s3"], [10, "e3", "e4", "e2"], [5], [13, "s5"], [14, "e5"], [5], [0, "e1", "e0"]],
    before: [["pinpoint list", "  1  10:04:53  worker  [background] syncPrices  2/5 calls  50.61ms", "", "1 traces, 0.9 KB."]],
    after: [["pinpoint call 2", "#2 fetchRates worker.ts:8  50.27ms", "args: []", "returned: {EUR:0.92, GBP:0.79}", "⇢ GET https://rates.example.com/latest → 200  +17.93ms 30.49ms", '  res: {"EUR":0.92,"GBP":0.79}']],
  },
];

/** Milliseconds per step, per printed line of another command, and per typed character. */
const STEP = 650;
const LINE = 110;
const KEY = 20;

const escape = (text: string): string => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const colour = (text: string): string =>
  escape(text)
    .replace(/⇢/g, '<span class="req">⇢</span>')
    .replace(/^threw: .*/, (thrown) => `<span class="err">${thrown}</span>`);
/** A thrown ending is typed: its text starts in the unseen half and moves to the seen half a character at a time. */
const piece = (key: string, text: string): string =>
  !text
    ? ""
    : text.includes("✗")
      ? `<span class="typed err" data-k="${key}"></span><span class="untyped">${escape(text)}</span>`
      : `<span class="piece" data-k="${key}">${colour(text)}</span>`;
/** A command line: the prompt appears, then the command is typed. `name` is the key of both. */
const prompt = (name: string, command: string): string =>
  `<span class="piece dim" data-k="p${name}">$ </span><span class="typed prompt" data-k="c${name}"></span><span class="untyped">${escape(command)}</span>`;
/** A command other than show, with what it prints. `name` tells the commands of one example apart. */
const session = ([command, ...prints]: Command, name: string): string => [prompt(name, command), ...prints.map((text, i) => piece(`o${name}.${i}`, text))].join("\n");

const tabs = document.querySelector<HTMLElement>("#tabs")!;
const code = document.querySelector<HTMLElement>("#code")!;
const log = document.querySelector<HTMLElement>("#log")!;
const note = document.querySelector<HTMLElement>("#note")!;
/** Counts the plays started. A play stops when it is no longer the newest one. */
let plays = 0;
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/**
 * The whole trace is in the page from the start, unseen, so the box never changes size. A
 * hatched box moves through the source in the order the lines run, and each trace line appears as
 * its call happens; an error is typed where it is thrown, and its callers point to it.
 */
async function play(example: Example): Promise<void> {
  const mine = ++plays;
  const stale = (): boolean => mine !== plays;
  code.innerHTML =
    `<div class="lines"><span class="at" hidden></span>` +
    // sugar-high returns one element per source line, separated by newlines.
    highlight(example.code.join("\n"))
      .split("\n")
      .map((line, i) => `<span class="ln"><span class="no">${i + 1}</span>${line}</span>`)
      .join("") +
    `</div>`;
  const before = example.before ?? [];
  const after = example.after ?? [];
  log.innerHTML = [
    ...before.map((command, i) => session(command, `b${i}`)),
    [prompt("show", "pinpoint show"), ...example.trace.map(([starts, ends], i) => piece(`s${i}`, starts) + piece(`e${i}`, ends))].join("\n"),
    ...after.map((command, i) => session(command, `a${i}`)),
  ].join("\n\n");
  note.textContent = example.note;
  code.scrollLeft = log.scrollLeft = log.scrollTop = 0;
  const at = code.querySelector<HTMLElement>(".at")!;
  const lines = [...code.querySelectorAll<HTMLElement>(".ln")];
  const show = async (key: string, typing: boolean): Promise<void> => {
    const el = log.querySelector<HTMLElement>(`[data-k="${key}"]`);
    // A line with nothing to show for this piece has no element.
    if (!el) return;
    const rest = el.nextElementSibling!;
    // The terminal is a fixed height: keep the line being printed in view, with what will be typed after it.
    const bottom = Math.max(el.offsetTop + el.offsetHeight, el.classList.contains("typed") ? (rest as HTMLElement).offsetTop + (rest as HTMLElement).offsetHeight : 0);
    if (bottom > log.scrollTop + log.clientHeight - 14) log.scrollTop = bottom - log.clientHeight + 14;
    if (!el.classList.contains("typed")) el.classList.add("in");
    else if (!typing) [el.textContent, rest.textContent] = [rest.textContent, ""];
    else {
      el.classList.add("typing");
      while (rest.textContent && !stale()) {
        el.textContent += rest.textContent[0]!;
        rest.textContent = rest.textContent.slice(1);
        await wait(KEY);
      }
      el.classList.remove("typing");
    }
  };
  /** Types a command, then prints its lines one after another. */
  const run = async ([, ...prints]: Command, name: string, typing: boolean): Promise<void> => {
    await show(`p${name}`, typing);
    await show(`c${name}`, typing);
    for (const i of prints.keys()) {
      if (stale()) return;
      if (typing) await wait(LINE);
      await show(`o${name}.${i}`, typing);
    }
    if (typing) await wait(STEP);
  };
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    for (const [i, command] of before.entries()) await run(command, `b${i}`, false);
    await run(["pinpoint show"], "show", false);
    for (const [, ...keys] of example.steps) for (const key of keys) await show(key, false);
    for (const [i, command] of after.entries()) await run(command, `a${i}`, false);
    return;
  }
  await wait(400);
  for (const [i, command] of before.entries()) {
    await run(command, `b${i}`, true);
    if (stale()) return;
  }
  await show("pshow", true);
  await show("cshow", true);
  for (const [line, ...keys] of example.steps) {
    if (stale()) return;
    at.hidden = line === 0;
    if (line) at.style.top = `${lines[line - 1]!.offsetTop}px`;
    for (const key of keys) {
      await show(key, true);
      if (stale()) return;
    }
    await wait(STEP);
  }
  for (const [i, command] of after.entries()) {
    if (stale()) return;
    await run(command, `a${i}`, true);
  }
}

tabs.innerHTML = EXAMPLES.map((example, i) => `<button type="button" role="tab" aria-selected="${i === 0}" aria-controls="demo">${escape(example.tab)}</button>`).join("");
const buttons = [...tabs.querySelectorAll("button")];
buttons.forEach((button, i) =>
  button.addEventListener("click", () => {
    for (const other of buttons) other.setAttribute("aria-selected", String(other === button));
    void play(EXAMPLES[i]!);
  }),
);
void play(EXAMPLES[0]!);

const copy = document.querySelector<HTMLButtonElement>("#copy")!;
copy.addEventListener("click", () => {
  void navigator.clipboard.writeText(document.querySelector("#cmd")!.textContent).then(() => {
    copy.classList.add("copied");
    setTimeout(() => copy.classList.remove("copied"), 1500);
  });
});
