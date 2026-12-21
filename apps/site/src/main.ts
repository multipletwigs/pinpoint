import { highlight } from "sugar-high";
import { escape, reducedMotion, wait, whenSeen } from "./dom";
import { HARNESSES, type Harness } from "./harnesses";
import "./style.css";
import "./view";
import "./factory";

/**
 * One tab of the example: a source file, what one Pinpoint command prints for a run of it, and
 * the run a step at a time.
 */
interface Example {
  tab: string;
  code: string[];
  /** The file shown, when it is not server.ts. */
  file?: string;
  /** What the agent is asked, and what it answers after reading the traces. */
  ask: string;
  answer: string;
  /** Each line is what started and how it ended. */
  trace: [starts: string, ends: string][];
  /**
   * The source line the box moves to (0 for none), then the trace pieces that appear there, named
   * s<line> for a line's start and e<line> for its ending.
   */
  steps: [line: number, ...pieces: string[]][];
  /** Other commands the agent runs around that one, each with what it prints. */
  before?: Command[];
  after?: Command[];
}
type Command = [command: string, ...prints: string[]];

const lines = (code: string): string[] => code.split("\n");

/**
 * Each example is a different thing going wrong, on a different kind of app, next to a run where
 * it went right: the agent lists the traces, reads the bad one, then compares the two. The
 * terminal text is what Pinpoint printed when each was run for real, with the file shown as
 * server.ts and the other services given example.com names.
 */
const EXAMPLES: Example[] = [
  {
    tab: "Go",
    file: "main.go",
    ask: "GET /transfer?org=acme&amount=5000 returned 400, but amount=250 works. Why?",
    answer: "Both goroutines ran inside createTransfer: fetchQuote returned price 42, while checkLimits returned false because 5000 exceeds MaxLimit 1000 (main.go:12). Amount 250 passed checkLimits and committed tx_go_9001. Raise acme's limit or return a clearer error code.",
    code: lines(`func handleTransfer(w http.ResponseWriter, r *http.Request) {
  res, err := createTransfer(q(r, "org"), num(r, "amount"))
  writeJSON(w, res, err)
}

func createTransfer(org string, amount int) (*Tx, error) {
  var wg sync.WaitGroup
  var price int
  var ok bool
  wg.Add(2)
  go func() { price = fetchQuote(org); wg.Done() }()
  go func() { ok = checkLimits(org, amount); wg.Done() }()
  wg.Wait()
  if !ok {
    return nil, fmt.Errorf(errLimit, org, amount)
  }
  return commitLedger(org, price)
}`),
    trace: [
      ["api  GET /transfer?org=acme&amount=5000", " → 400  6/7 calls"],
      ["  #1 handleTransfer main.go:1(…)", "  8ms"],
      ["    #2 createTransfer :6(\"acme\", 5000)", " ✗ org acme amount 5000 over limit 1000  8ms"],
      ["      #3 createTransfer.go→ :11()", "  8ms"],
      ["        #4 fetchQuote price.go:18(\"acme\")", " → 42  8ms"],
      ["          ⇢ GET https://price.example.com/price?org=acme", " → 200  +0.12ms 8ms"],
      ["", "            res {\"price\":42,\"currency\":\"USD\"}"],
      ["      #5 createTransfer.go→ :12()", "  7ms"],
      ["        #6 checkLimits limits.go:9(\"acme\", 5000)", " → false  7ms"],
    ],
    steps: [[1, "s0", "s1"], [2], [6, "s2"], [10], [11, "s3", "s4", "s5"], [12, "s7", "s8"], [11, "e5", "e6", "e4", "e3"], [12, "e8", "e7"], [13], [14], [15, "e2"], [3, "e1"], [0, "e0"]],
    before: [["pinpoint list", "  1  14:39:04  api  GET /transfer?org=acme&amount=250 → 200  8/15 calls  15.44ms", "  2  14:39:04  api  GET /transfer?org=acme&amount=5000 → 400  6/7 calls  8.42ms", "", "2 traces, 4.8 KB."]],
    after: [["pinpoint diff 1 2", "A 1  api  GET /transfer?org=acme&amount=250 → 200  15 calls  15.44ms", "B 2  api  GET /transfer?org=acme&amount=5000 → 400  7 calls  8.42ms", "! A is GET /transfer → 200  |  B is GET /transfer → 400", "3 differences, 6 calls compared:", "  ! createTransfer main.go:6  A#2 returned Tx{…}  |  B#2 threw org acme amount 5000 over limit 1000", "  - A#7 commitLedger ledger.go:24(\"acme\", 42)  (A only)  in createTransfer", "  - hashLeg main.go:22 ×5  (A only, counted)  in createTransfer", "Arguments and returned values are not compared; --values adds them."]],
  },
  {
    tab: "Express",
    ask: "GET /orders/7 returns a 500, but /orders/42 works. Why?",
    answer: "findOrder returns null for order 7, and getOrder passes it on to priceOf, which reads order.qty (server.ts:19). Order 42 exists, so the same code works. Return a 404 when the order is missing.",
    code: lines(`const app = express();
const PRICES: Record<string, number> = { tea: 1999 };

app.get("/orders/:id", async (req, res) => {
  res.json(await getOrder(req.params.id));
});

async function getOrder(id: string) {
  const order = await findOrder(id);
  const customer = await customerOf(order);
  return { ...order, customer, total: priceOf(order) };
}

async function customerOf(order: Order | null) {
  const customer = await getCustomer(order?.customerId);
  return customer?.name ?? "guest";
}

const priceOf = (o: Order) => o.qty * PRICES[o.item];`),
    trace: [
      ["api  GET /orders/7", " → 500  6/6 calls"],
      ["  #1 get(\"/orders/:id\")→ server.ts:4(…)", " ✗ from #6  13ms"],
      ["    #2 getOrder :8(\"7\")", " ✗ from #6  13ms"],
      ["      #3 findOrder db.ts:18(\"7\")", " → null  6ms"],
      ["      #4 customerOf server.ts:14(null)", " → \"guest\"  7ms"],
      ["        #5 getCustomer db.ts:30(undefined)", " → null  7ms"],
      ["      #6 priceOf server.ts:19(null)", " ✗ TypeError: Cannot read properties of null (reading 'qty')"],
    ],
    steps: [[4, "s0", "s1"], [5], [8, "s2"], [9, "s3", "e3"], [10], [14, "s4"], [15, "s5", "e5"], [16, "e4"], [11], [19, "s6", "e6"], [11, "e2"], [5, "e1"], [0, "e0"]],
    before: [["pinpoint list", "  1  14:38:57  api  [startup]  1/2 calls  1.58ms", "  2  14:38:57  api  GET /orders/42 → 200  5/6 calls  19.34ms", "  3  14:38:57  api  GET /orders/7 → 500  6/6 calls  13.38ms", "", "3 traces, 9.6 KB."]],
    after: [["pinpoint diff 2 3 --values", "A 2  api  GET /orders/42 → 200  6 calls  19.34ms", "B 3  api  GET /orders/7 → 500  6 calls  13.38ms", "! A is GET /orders/42 → 200  |  B is GET /orders/7 → 500", "10 differences, 5 calls compared:", "  ~ getOrder server.ts:8 args  A#2 (\"42\")  |  B#2 (\"7\")", "  ~ findOrder db.ts:18 args  A#3 (\"42\")  |  B#3 (\"7\")", "  ~ findOrder db.ts:18 returned  A#3 {id:\"42\", customerId:\"c_1\", total:3998, item:\"tea\", qty:2}  |  B#3 null", "  ~ customerOf server.ts:14 args  A#4 ({id:\"42\", customerId:\"c_1\", total:3998, item:\"tea\", qty:2})  |  B#4 (null)", "  ~ getCustomer db.ts:30 args  A#5 (\"c_1\")  |  B#5 (undefined)", "  ~ getCustomer db.ts:30 returned  A#5 {id:\"c_1\", name:\"Ada\"}  |  B#5 null", "  ~ customerOf server.ts:14 returned  A#4 \"Ada\"  |  B#4 \"guest\"", "  ! priceOf server.ts:19  A ({id:\"42\", customerId:\"c_1\", total:3998, item:\"tea\", qty:2}) returned 3998  |  B#6 (null) threw TypeError: Cannot read properties of null (reading 'qty')", "  ! getOrder server.ts:8  A#2 returned {id:\"42\", customerId:\"c_1\", total:3998, item:\"tea\", qty:2, customer:\"Ada\"}  |  B#2 threw from B#6", "  ! get(\"/orders/:id\")→ server.ts:4  A#1 returned  |  B#1 threw from B#6"]],
  },
  {
    tab: "Hono",
    ask: "Checkout fails for cart 42 but works for cart 41. What's different?",
    answer: "The payment provider answered 402 card_declined for cart 42's charge of 5997, and chargeCard turns any failed charge into a 500. Cart 41's charge went through, so the code path is fine. Pass the decline on to the client as a 402.",
    code: lines(`const app = new Hono();

app.post("/checkout/:cart", async (c) => {
  return c.json(await checkout(c.req.param("cart")));
});

async function checkout(cartId: string) {
  const cart = await loadCart(cartId);
  const charge = await chargeCard(cart.customer, cart.total);
  await markPaid(cartId, charge.id);
  return { paid: charge.id };
}

async function chargeCard(customer: string, amount: number) {
  const body = JSON.stringify({ customer, amount });
  const res = await fetch(PAY_URL, { method: "POST", body });
  if (!res.ok) throw new Error("card declined");
  return res.json();
}`),
    trace: [
      ["api  POST /checkout/42", " → 500  4/4 calls"],
      ["  #1 post(\"/checkout/:cart\")→ server.ts:3(…)", " ✗ from #4  47ms"],
      ["    #2 checkout :7(\"42\")", " ✗ from #4  47ms"],
      ["      #3 loadCart db.ts:34(\"42\")", " → {id:\"42\", customer:\"cus_9\", total:5997, coupon:\"SPRING10\"}  7ms"],
      ["      #4 chargeCard server.ts:14(\"cus_9\", 5997)", " ✗ Error: card declined  40ms"],
      ["        ⇢ POST https://pay.example.com/charges", " → 402  +8.54ms 38ms"],
      ["", "          req {\"customer\":\"cus_9\",\"amount\":5997}"],
      ["", "          res {\"error\":\"card_declined\"}"],
    ],
    steps: [[3, "s0", "s1"], [4], [7, "s2"], [8, "s3", "e3"], [9], [14, "s4"], [15], [16, "s5", "e6"], [16, "e5", "e7"], [17, "e4"], [9, "e2"], [4, "e1"], [0, "e0"]],
    before: [["pinpoint list", "  1  14:38:58  api  [startup]  1/2 calls  1.34ms", "  2  14:38:58  api  POST /checkout/41 → 200  5/5 calls  67.4ms", "  3  14:38:59  api  POST /checkout/42 → 500  4/4 calls  47.26ms", "", "3 traces, 8.7 KB."]],
    after: [["pinpoint diff 2 3", "A 2  api  POST /checkout/41 → 200  5 calls  67.4ms", "B 3  api  POST /checkout/42 → 500  4 calls  47.26ms", "! A is POST /checkout/41 → 200  |  B is POST /checkout/42 → 500", "6 differences, 4 calls compared:", "  - ⇢ POST https://pay.example.com/charges → 200  (A only, from A#4)  in chargeCard", "  + ⇢ POST https://pay.example.com/charges → 402  (B only, from B#4)  in chargeCard", "  ! chargeCard server.ts:14  A#4 returned Promise  |  B#4 threw Error: card declined", "  ! checkout server.ts:7  A#2 returned {paid:\"ch_1\"}  |  B#2 threw from B#4", "  ! post(\"/checkout/:cart\")→ server.ts:3  A#1 returned Response$1{…}  |  B#1 threw from B#4", "  - A#5 markPaid db.ts:38(\"41\", \"ch_1\")  (A only)  in checkout", "Arguments and returned values are not compared; --values adds them."]],
  },
  {
    tab: "Fastify",
    ask: "Why is GET /orders?status=open so slow?",
    answer: "customerName runs once per order, one after another: 20 lookups at 7 ms each for open orders, against 2 for closed ones. Load the customers in a single query.",
    code: lines(`const app = Fastify();

app.get("/orders", async (req) => {
  const status = req.query.status ?? "open";
  const orders = await listOrders(status);
  for (const order of orders) {
    order.customer = await customerName(order.customerId);
  }
  return { orders, total: totalOf(orders) };
});

async function customerName(id: string) {
  const customer = await getCustomer(id);
  return customer.name;
}

function totalOf(orders: Order[]) {
  return orders.reduce((sum, order) => sum + order.total, 0);
}`),
    trace: [
      ["api  GET /orders?status=open", " → 200  42/63 calls"],
      ["", "  slowest: #12 getCustomer 7ms, #4 getCustomer 7ms, #18 getCustomer 7ms"],
      ["  #1 get(\"/orders\")→ server.ts:3(…)", " → {orders:[{…}, {…}, {…}, {…}, …+16], total:79960}  144ms"],
      ["    #2 listOrders db.ts:22(\"open\")", " → [{id:\"1\", customerId:\"c_1\", total:3998, customer:\"Ada\"}, {id:\"2\", customerId:\"c_2\", total:3998, customer:\"Ada\"}, {id:\"3\", customerId:\"c_3\", total:3998, customer:\"Ada\"}, {id:\"4\", customerId:\"c_4\", total:3998, customer:\"Ada\"}, …+16]  7ms"],
      ["    #3–#42 customerName server.ts:12 › getCustomer ×20", " first(\"c_1\") … last(\"c_20\")  7ms each"],
      ["    totalOf :17 ×1 ([{…}, {…}, {…}, {…}, …+16])", " → 79960"],
      ["", "    (+20 inside those)"],
    ],
    steps: [[3, "s0", "s2"], [4], [5, "s3", "e3"], [6], [7], [12, "s4"], [13], [14], [7], [12], [13], [14], [7], [12], [13], [14, "e4"], [9], [17, "s5"], [18, "e5", "e6"], [9, "e2"], [0, "e1", "e0"]],
    before: [["pinpoint list", "  1  14:39:00  api  GET /orders?status=closed → 200  6/9 calls  26.84ms", "  2  14:39:00  api  GET /orders?status=open → 200  42/63 calls  144.33ms", "", "2 traces, 15.0 KB."]],
    after: [["pinpoint diff 1 2", "A 1  api  GET /orders?status=closed → 200  9 calls  26.84ms", "B 2  api  GET /orders?status=open → 200  63 calls  144.33ms", "2 differences, 6 calls compared:", "  × customerName server.ts:12  A ×2  |  B ×20  in get(\"/orders\")→", "  ⏱ get(\"/orders\")→ server.ts:3  A#1 27ms  |  B#1 144ms", "Arguments and returned values are not compared; --values adds them."]],
  },
  {
    tab: "Koa",
    ask: "Cart 42's total comes back negative. Why?",
    answer: "Cart 42's coupon, SPRING10, is stored with percent 10, where cart 41's WELCOME has 0.1. applyDiscount multiplies by percent, so 5997 - 5997 × 10 = -53973. Store SPRING10 as 0.1.",
    code: lines(`const router = new Router();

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
app.listen(3000);`),
    trace: [
      ["api  GET /cart/42/total", " → 200  4/5 calls"],
      ["  #1 get(\"/cart/:id/total\")→ server.ts:3(…)", "  14ms"],
      ["    #2 totalOf :7(\"42\")", " → -53973  14ms"],
      ["      #3 loadCart db.ts:34(\"42\")", " → {id:\"42\", customer:\"cus_9\", total:5997, coupon:\"SPRING10\"}  7ms"],
      ["      #4 findCoupon :41(\"SPRING10\")", " → {code:\"SPRING10\", percent:10}  7ms"],
      ["      applyDiscount server.ts:13 ×1 (5997, {code:\"SPRING10\", percent:10})", " → -53973"],
    ],
    steps: [[3, "s0", "s1"], [4], [7, "s2"], [8, "s3", "e3"], [9, "s4", "e4"], [10], [13, "s5"], [14], [15, "e5"], [10, "e2"], [4], [5, "e1"], [0, "e0"]],
    before: [["pinpoint list", "  1  14:39:00  api  [startup]  1/2 calls  2.02ms", "  2  14:39:01  api  GET /cart/41/total → 200  4/5 calls  21.56ms", "  3  14:39:01  api  GET /cart/42/total → 200  4/5 calls  14.32ms", "", "3 traces, 10.7 KB."]],
    after: [["pinpoint diff 2 3 --values", "A 2  api  GET /cart/41/total → 200  5 calls  21.56ms", "B 3  api  GET /cart/42/total → 200  5 calls  14.32ms", "! A is GET /cart/41/total → 200  |  B is GET /cart/42/total → 200", "6 differences, 4 calls compared:", "  ~ totalOf server.ts:7 args  A#2 (\"41\")  |  B#2 (\"42\")", "  ~ loadCart db.ts:34 args  A#3 (\"41\")  |  B#3 (\"42\")", "  ~ loadCart db.ts:34 returned  A#3 {id:\"41\", customer:\"cus_4\", total:2000, coupon:\"WELCOME\"}  |  B#3 {id:\"42\", customer:\"cus_9\", total:5997, coupon:\"SPRING10\"}", "  ~ findCoupon db.ts:41 args  A#4 (\"WELCOME\")  |  B#4 (\"SPRING10\")", "  ~ findCoupon db.ts:41 returned  A#4 {code:\"WELCOME\", percent:0.1}  |  B#4 {code:\"SPRING10\", percent:10}", "  ~ totalOf server.ts:7 returned  A#2 1800  |  B#2 -53973"]],
  },
  {
    tab: "Next.js",
    file: "app/api/picks/route.ts",
    ask: "/api/picks is sometimes slow. Where does the time go?",
    answer: "The same calls ran both times. The slow request spent 804 of its 817 ms inside getPicks, waiting on the picks service. Nothing in this route is slow.",
    code: lines(`export async function GET() {
  const user = await getUser();
  const picks = await getPicks(user.id);
  return Response.json({ user, picks });
}

async function getUser() {
  const session = await currentSession();
  return findUser(session.userId);
}

async function getPicks(userId: string) {
  const res = await fetch(\`\${PICKS_URL}?user=\${userId}\`);
  return rank(await res.json());
}

function rank(picks: Pick[]) {
  return picks.sort((a, b) => b.score - a.score);
}`),
    trace: [
      ["web  GET /api/picks", " → 200  6/8 calls"],
      ["  #1 request()", "  819ms"],
      ["    #2 GET app/api/picks/route.ts:1(Proxy, {params:undefined})", "  817ms"],
      ["      #3 getUser :7()", "  7ms"],
      ["        #4 currentSession lib/db.ts:8()", " → {userId:\"u_1\"}  7ms"],
      ["        #5 findUser :12(\"u_1\")", " → {id:\"u_1\", name:\"Ada\"}  7ms"],
      ["      #6 getPicks app/api/picks/route.ts:12(\"u_1\")", " → [{sku:\"mug\", score:9}, {sku:\"tea\", score:3}]  804ms"],
      ["        ⇢ GET https://picks.example.com/picks?user=u_1", " → 200  +14.09ms 802ms"],
      ["", "          res [{\"sku\":\"tea\",\"score\":3},{\"sku\":\"mug\",\"score\":9}]"],
      ["        rank :17 ×1 ([{…}, {…}])", " → [{sku:\"mug\", score:9}, {sku:\"tea\", score:3}]"],
      ["", "        (+1 inside those)"],
    ],
    steps: [[1, "s0", "s1", "s2"], [2], [7, "s3"], [8, "s4", "e4"], [9, "s5", "e5"], [10, "e3"], [3], [12, "s6"], [13, "s7"], [13, "e7", "e8"], [14], [17, "s9"], [18, "e9", "e10"], [14, "e6"], [4], [5, "e2", "e1", "e0"], [0]],
    before: [["pinpoint list", "  1  14:39:10  web  GET /api/picks → 200  6/8 calls  31.45ms", "  2  14:39:11  web  GET /api/picks → 200  6/8 calls  27.02ms", "  3  14:39:11  web  GET /api/picks → 200  6/8 calls  818.57ms", "", "3 traces, 4.5 KB."]],
    after: [["pinpoint diff 2 3", "A 2  web  GET /api/picks → 200  8 calls  27.02ms", "B 3  web  GET /api/picks → 200  8 calls  818.57ms", "3 differences, 6 calls compared:", "  ⏱ getPicks app/api/picks/route.ts:12  A#6 12ms  |  B#6 804ms", "  ⏱ GET app/api/picks/route.ts:1  A#2 25ms  |  B#2 817ms", "  ⏱ request  A#1 27ms  |  B#1 819ms", "Arguments and returned values are not compared; --values adds them."]],
  },
  {
    tab: "node:http",
    ask: "GET /me returns 401 even with a valid token. Why?",
    answer: "The failing request sent \"bearer tok_9f2\" in lower case. authenticate only strips \"Bearer \", so findSession looked up the whole header and found nothing. Match the scheme without regard to case.",
    code: lines(`createServer(async (req, res) => {
  const user = await authenticate(req.headers.authorization);
  if (!user) return res.writeHead(401).end();
  res.end(JSON.stringify(await profile(user)));
}).listen(3000);

async function authenticate(header?: string) {
  const token = header?.replace("Bearer ", "");
  return token ? verify(token) : null;
}

async function verify(token: string) {
  const session = await findSession(token);
  return session ? getUser(session.userId) : null;
}

async function profile(user: User) {
  return { ...user, orders: await countOrders(user.id) };
}`),
    trace: [
      ["api  GET /me", " → 401  4/4 calls"],
      ["  #1–#3 createServer→ › authenticate › verify", "  7ms"],
      ["    #4 findSession db.ts:45(\"bearer tok_9f2\")", " → null  7ms"],
    ],
    steps: [[1, "s0", "s1"], [2], [7], [8], [9], [12], [13, "s2", "e2"], [14], [3, "e1"], [0, "e0"]],
    before: [["pinpoint list", "  1  14:39:01  api  [startup]  1/2 calls  1.34ms", "  2  14:39:02  api  GET /me → 200  7/7 calls  22.65ms", "  3  14:39:02  api  GET /me → 401  4/4 calls  7.37ms", "", "3 traces, 10.0 KB."]],
    after: [["pinpoint diff 2 3 --values", "A 2  api  GET /me → 200  7 calls  22.65ms", "B 3  api  GET /me → 401  4 calls  7.37ms", "! A is GET /me → 200  |  B is GET /me → 401", "9 differences, 4 calls compared:", "  ~ authenticate server.ts:7 args  A#2 (\"Bearer tok_9f2\")  |  B#2 (\"bearer tok_9f2\")", "  ~ verify server.ts:12 args  A#3 (\"tok_9f2\")  |  B#3 (\"bearer tok_9f2\")", "  ~ findSession db.ts:45 args  A#4 (\"tok_9f2\")  |  B#4 (\"bearer tok_9f2\")", "  ~ findSession db.ts:45 returned  A#4 {userId:\"u_1\"}  |  B#4 null", "  ~ verify server.ts:12 returned  A#3 Promise  |  B#3 null", "  ~ createServer→ server.ts:1 returned  A#1 undefined  |  B#1 ServerResponse{…}", "  ⏱ createServer→ server.ts:1  A#1 23ms  |  B#1 7ms", "  - A#5 getUser db.ts:49(\"u_1\")  (A only)  in verify", "  - A#6 profile server.ts:17({id:\"u_1\", name:\"Ada\"})  (A only, 1 call under it)  in createServer→"]],
  },
  {
    tab: "Effect",
    ask: "u_7's dashboard shows a guest with no orders. Why?",
    answer: "The orders service answered 503 for u_7, so loadOrders failed and orElseSucceed swapped in the guest dashboard: the route still returned 200. For u_3 both requests succeeded. Fall back only for the orders, or let the failure through.",
    code: lines(`createServer((req, res) => {
  const page = dashboard(basename(req.url));
  const safe = page.pipe(Effect.orElseSucceed(() => GUEST));
  Effect.runPromise(safe).then((body) => send(res, body));
});

const dashboard = Effect.fn("dashboard")(function* (id: Id) {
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
      ["  #1 createServer→ server.ts:1(…)", ""],
      ["    #2 dashboard :7(\"u_7\")", "  22ms  [did not finish]"],
      ["      #3 loadUser :13(\"u_7\")", " → {id:\"u_7\", name:\"Ada\"}  15ms"],
      ["        #4 tryPromise→ http.ts:5()", "  15ms"],
      ["          ⇢ GET https://api.example.com/users/u_7", " → 200  +0.76ms 14ms"],
      ["", "            res {\"id\":\"u_7\",\"name\":\"Ada\"}"],
      ["        getJson :4 ×1 (\"https://api.example.com/users/u_7\")", ""],
      ["      #5 loadOrders server.ts:17(\"u_7\")", "  7ms  [did not finish]"],
      ["        #6 tryPromise→ http.ts:5()", " ✗ Error: 503 from /orders/u_7  6ms"],
      ["          ⇢ GET https://api.example.com/orders/u_7", " → 503  +16.09ms 6ms"],
      ["", "            res {\"error\":\"orders database is restarting\"}"],
      ["        getJson :4 ×1 (\"https://api.example.com/orders/u_7\")", ""],
      ["    orElseSucceed→ server.ts:3 ×1 ()", " → {name:\"guest\", orders:0}"],
      ["    then→ :4 ×1 ({name:\"guest\", orders:0})", ""],
      ["", "    (+1 inside those)"],
    ],
    steps: [[1, "s0", "s1"], [2], [7, "s2"], [8, "s3"], [14, "s7", "s4", "s5"], [14, "e5", "e6", "e4"], [8, "e3"], [9, "s8"], [18, "s12", "s9", "s10"], [18, "e10", "e11", "e9"], [9, "e8", "e2"], [3, "s13", "e13"], [4, "s14", "e15"], [0, "e0"]],
    before: [["pinpoint list", "  1  14:39:03  api  [startup]  1/2 calls  1.35ms", "  2  14:39:03  api  GET /dashboard/u_3 → 200  6/10 calls  49.1ms", "  3  14:39:03  api  GET /dashboard/u_7 → 200  6/11 calls  22.63ms", "", "3 traces, 10.1 KB."]],
    after: [["pinpoint diff 2 3", "A 2  api  GET /dashboard/u_3 → 200  10 calls  49.1ms", "B 3  api  GET /dashboard/u_7 → 200  11 calls  22.63ms", "! A is GET /dashboard/u_3 → 200  |  B is GET /dashboard/u_7 → 200", "10 differences, 6 calls compared:", "  + orElseSucceed→ server.ts:3 ×1  (B only, counted)  in createServer→", "  - ⇢ GET https://api.example.com/users/u_3 → 200  (A only, from A#4)  in tryPromise→", "  + ⇢ GET https://api.example.com/users/u_7 → 200  (B only, from B#4)  in tryPromise→", "  ⏱ createServer→ server.ts:1  A#1 12ms  |  B#1 1ms", "  - ⇢ GET https://api.example.com/orders/u_3 → 200  (A only, from A#6)  in tryPromise→", "  + ⇢ GET https://api.example.com/orders/u_7 → 503  (B only, from B#6)  in tryPromise→", "  ! tryPromise→ http.ts:5  A#6 returned Promise  |  B#6 threw Error: 503 from /orders/u_7", "  ⏱ tryPromise→ http.ts:5  A#6 17ms  |  B#6 6ms", "  ⏱ loadOrders server.ts:17  A#5 17ms  |  B#5 7ms", "  ⏱ dashboard server.ts:7  A#2 48ms  |  B#2 22ms", "Arguments and returned values are not compared; --values adds them."]],
  },
  {
    tab: "Worker",
    file: "worker.ts",
    ask: "Some prices were saved as NaN. What happened?",
    answer: "On that tick the rates feed returned only GBP. rates.EUR was undefined, so reprice wrote NaN and savePrices stored it. Skip the tick when a rate is missing.",
    code: lines(`setInterval(syncPrices, 60_000);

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

const RATES_URL = "https://rates.example.com/latest";`),
    trace: [
      ["worker  [background] syncPrices", "  4/7 calls"],
      ["  #1 syncPrices worker.ts:3()", "  48ms"],
      ["    #2 fetchRates :10()", " → {GBP:0.79}  34ms"],
      ["      ⇢ GET https://rates.example.com/latest", " → 200  +0.67ms 32ms"],
      ["", "        res {\"GBP\":0.79}"],
      ["    #3 listItems db.ts:57()", " → [{sku:\"tea\", usd:20, price:NaN}, {sku:\"mug\", usd:12, price:NaN}, {sku:\"pot\", usd:45, price:NaN}]  7ms"],
      ["    #4 savePrices :61([{…}, {…}, {…}])", " → 3  7ms"],
      ["    reprice worker.ts:15 ×3", " first({sku:\"tea\", usd:20, price:NaN}, undefined) … last({sku:\"pot\", usd:45, price:NaN}, undefined)"],
    ],
    steps: [[1], [3, "s0", "s1"], [4], [10, "s2"], [11, "s3"], [12, "e3", "e4", "e2"], [5, "s5", "e5"], [6], [15, "s7"], [16, "e7"], [6], [7, "s6", "e6"], [8, "e1", "e0"], [0]],
    before: [["pinpoint list", "  1  14:39:05  worker  [startup]  5/8 calls  79.01ms", "  2  14:39:07  worker  [background] syncPrices  4/7 calls  48.09ms", "  3  14:39:08  worker  [background] syncPrices  4/7 calls  47.75ms", "", "3 traces, 4.0 KB."]],
    after: [["pinpoint diff 2 3 --values", "A 2  worker  [background] syncPrices  7 calls  48.09ms", "B 3  worker  [background] syncPrices  7 calls  47.75ms", "2 differences, 4 calls compared:", "  ~ fetchRates worker.ts:10 returned  A#2 {EUR:0.92, GBP:0.79}  |  B#2 {GBP:0.79}", "  ~ listItems db.ts:57 returned  A#3 [{sku:\"tea\", usd:20, price:1840}, {sku:\"mug\", usd:12, price:1104}, {sku:\"pot\", usd:45, price:4140}]  |  B#3 [{sku:\"tea\", usd:20, price:NaN}, {sku:\"mug\", usd:12, price:NaN}, {sku:\"pot\", usd:45, price:NaN}]"]],
  },
];

/** Milliseconds per step, per printed line of another command, and per typed character. */
const STEP = 650;
const LINE = 110;
const KEY = 20;

const colour = (text: string): string =>
  escape(text)
    .replace(/⇢/g, '<span class="req">⇢</span>')
    // A phone draws the stopwatch as an emoji unless it is asked for the plain text form.
    .replace(/⏱/g, "⏱\uFE0E")
    // In a diff, the side that threw.
    .replace(/threw .*?(?= {2}\| {2}|$)/, (thrown) => `<span class="err">${thrown}</span>`)
    .replace(/^threw: .*/, (thrown) => `<span class="err">${thrown}</span>`);
/** A thrown ending is typed: its text starts in the unseen half and moves to the seen half a character at a time. */
const piece = (key: string, text: string): string =>
  !text
    ? ""
    : text.includes("✗")
      ? `<span class="typed err" data-k="${key}"></span><span class="untyped">${escape(text)}</span>`
      : `<span class="piece" data-k="${key}">${colour(text)}</span>`;
/** A command as Claude Code shows one it runs: a bullet, then the call, typed. `name` is the key of both. */
const prompt = (name: string, command: string): string =>
  `<span class="piece glyph bullet" data-k="p${name}">●</span><span class="typed prompt" data-k="c${name}"></span><span class="untyped">${escape(`Bash(${command})`)}</span>`;
/** A line of the conversation: its mark appears, then the words are typed. */
const said = (name: string, mark: string, kind: string, words: string): string =>
  `<span class="piece glyph ${kind}" data-k="p${name}">${mark}</span><span class="typed ${kind === "you" ? "ask" : ""}" data-k="c${name}"></span><span class="untyped">${escape(words)}</span>`;
/** One line of the pane. A line too long for it wraps under its own text, not under its mark. */
const row = (kind: string, html: string): string => `<span class="row ${kind}">${html || "&nbsp;"}</span>`;
/**
 * How a line of a diff is tinted, by the mark it starts with: red where B broke or lost something
 * (! and -), green for what only B did (+), amber for what changed (~ ⏱ ×).
 */
const tint = (text: string): string => {
  const mark = /^ {2}([!~⏱×+-]) /.exec(text)?.[1];
  return !mark ? "" : mark === "!" || mark === "-" ? " lost" : mark === "+" ? " gained" : " changed";
};
/** A command other than the main one, with what it prints. `name` tells the commands of one example apart. */
const session = ([command, ...prints]: Command, name: string): string => [row("head", prompt(name, command)), ...prints.map((text, i) => row(`out${tint(text)}`, piece(`o${name}.${i}`, text)))].join("");

const tabs = document.querySelector<HTMLElement>("#tabs")!;
const code = document.querySelector<HTMLElement>("#code")!;
const log = document.querySelector<HTMLElement>("#log")!;
const file = document.querySelector<HTMLElement>("#file")!;
const status = document.querySelector<HTMLElement>("#status")!;
const spin = document.querySelector<HTMLElement>("#spin")!;
const meter = document.querySelector<HTMLElement>("#meter")!;
const input = document.querySelector<HTMLElement>("#input")!;
/** The agent in the pane could be any of several: the name, mark and colour on its box change every few seconds. */
let harness = 0;
const legend = ({ name, mark }: Harness): string => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${mark}"/></svg>${escape(name)}`;
/** Gives the pane a harness's colour, and returns the harness. */
const wear = (worn: Harness): Harness => {
  log.parentElement!.style.setProperty("--brand", worn.colour);
  return worn;
};
const named = document.querySelector<HTMLElement>("#legend")!;
named.innerHTML = legend(wear(HARNESSES[0]!));
if (!reducedMotion()) setInterval(() => (named.innerHTML = legend(wear(HARNESSES[++harness % HARNESSES.length]!))), 2500);
/** The mark that turns while the agent works. */
// Each is followed by the selector that asks for the plain text form, so none is drawn as an emoji.
const SPIN = ["·", "✢", "✻", "✽", "✻", "✢"].map((mark) => `${mark}\uFE0E`);
/** Settles the first time a good part of the example is in the window. */
const seen = whenSeen(document.querySelector<HTMLElement>("#demo")!);
/** Counts the plays started. A play stops when it is no longer the newest one. */
let plays = 0;

/**
 * The pane is a fixed height and scrolls to follow what is printed; a line takes room only once
 * the conversation has reached it. A hatched box moves through the source in the order the lines
 * run, and each trace line appears as its call happens; an error is typed where it is thrown, and
 * its callers point to it.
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
    row("head", said("ask", "&gt;", "you", example.ask)),
    ...before.map((command, i) => session(command, `b${i}`)),
    row("head", prompt("show", "pinpoint show")),
    ...example.trace.map(([starts, ends], i) => row("out", piece(`s${i}`, starts) + piece(`e${i}`, ends))),
    ...after.map((command, i) => session(command, `a${i}`)),
    row("head", said("answer", "●", "say", example.answer)),
    row("head", `<span class="piece dim" data-k="cooked"><span class="glyph">✻</span>Cooked for 20s</span>`),
  ].join("");
  file.textContent = example.file ?? "server.ts";
  code.scrollLeft = log.scrollLeft = log.scrollTop = 0;
  status.classList.remove("on");
  input.textContent = "";
  const rows = [...log.querySelectorAll<HTMLElement>(".row")];
  for (const later of rows) later.classList.add("later");
  /** How many lines, from the top, have room in the pane. */
  let reach = 0;
  /** Roughly the tokens the agent has read so far: a quarter of the characters printed. */
  let tokens = 0;
  const at = code.querySelector<HTMLElement>(".at")!;
  const lines = [...code.querySelectorAll<HTMLElement>(".ln")];
  const show = async (key: string, typing: boolean): Promise<void> => {
    const el = log.querySelector<HTMLElement>(`[data-k="${key}"]`);
    // A line with nothing to show for this piece has no element.
    if (!el) return;
    const rest = el.nextElementSibling!;
    // Lines past the newest one printed take no room yet, so there is nothing below it to scroll to.
    for (const upTo = rows.indexOf(el.closest<HTMLElement>(".row")!); reach <= upTo; reach++) rows[reach]!.classList.remove("later");
    if (/^(o|[se]\d)/.test(key)) tokens += Math.ceil((el.textContent || rest.textContent).length / 4);
    // The terminal is a fixed height: keep the line being printed in view, with what will be typed after it.
    const bottom = Math.max(el.offsetTop + el.offsetHeight, el.classList.contains("typed") ? (rest as HTMLElement).offsetTop + (rest as HTMLElement).offsetHeight : 0);
    if (bottom > log.scrollTop + log.clientHeight - 14) log.scrollTop = bottom - log.clientHeight + 14;
    // A line's wash comes in with its text.
    el.closest(".row")!.classList.add("shown");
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
  if (reducedMotion()) {
    await run([""], "ask", false);
    for (const [i, command] of before.entries()) await run(command, `b${i}`, false);
    await run(["pinpoint show"], "show", false);
    for (const [, ...keys] of example.steps) for (const key of keys) await show(key, false);
    for (const [i, command] of after.entries()) await run(command, `a${i}`, false);
    await run([""], "answer", false);
    await show("cooked", false);
    return;
  }
  // Nothing moves until the example is on screen.
  await seen;
  if (stale()) return;
  await wait(400);
  // The question is typed into the box, then sent: it moves up into the conversation.
  for (const key of example.ask) {
    if (stale()) return;
    input.textContent += key;
    await wait(KEY);
  }
  await wait(STEP / 2);
  if (stale()) return;
  input.textContent = "";
  await run([""], "ask", false);
  // While it works, the line under the conversation counts the seconds and the tokens read.
  const began = performance.now();
  const seconds = (): number => Math.round((performance.now() - began) / 1000);
  let turn = 0;
  status.classList.add("on");
  const working = setInterval(() => {
    if (stale()) return clearInterval(working);
    spin.textContent = SPIN[turn++ % SPIN.length]!;
    meter.textContent = `(${seconds()}s · ↓ ${tokens < 1000 ? tokens : `${(tokens / 1000).toFixed(1)}k`} tokens · esc to interrupt)`;
  }, 120);
  await wait(STEP);
  for (const [i, command] of before.entries()) {
    await run(command, `b${i}`, true);
    if (stale()) return;
  }
  await show("pshow", true);
  await show("cshow", true);
  for (const [line, ...keys] of example.steps) {
    if (stale()) return;
    at.hidden = line === 0;
    if (line) {
      // The box takes the line's own measured place, so it covers the line exactly at any zoom.
      // Measured in fractions of a pixel: whole-pixel offsets drift by up to half a pixel a line.
      const row = lines[line - 1]!.getBoundingClientRect();
      at.style.top = `${row.top - at.parentElement!.getBoundingClientRect().top}px`;
      at.style.height = `${row.height}px`;
    }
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
  if (stale()) return;
  await run([""], "answer", true);
  clearInterval(working);
  if (stale()) return;
  status.classList.remove("on");
  log.querySelector('[data-k="cooked"]')!.lastChild!.textContent = `Cooked for ${seconds()}s`;
  await show("cooked", true);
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

const install = document.getElementById("install")!;
const managers = document.querySelectorAll<HTMLInputElement>(".managers input");
for (const manager of managers) {
  const select = () => {
    install.textContent = `${manager.value} -D usepinpoint`;
    install.dispatchEvent(new Event("change"));
  };
  if (manager.checked) select();
  manager.addEventListener("change", select);
}

for (const button of document.querySelectorAll<HTMLButtonElement>("[data-copy]")) {
  const target = document.getElementById(button.dataset.copy!)!;
  const label = button.querySelector("span");
  const original = label?.textContent ?? button.getAttribute("aria-label")!;
  let reset: number;
  const restore = () => {
    clearTimeout(reset);
    button.classList.remove("copied");
    if (label) label.textContent = original;
    else button.setAttribute("aria-label", original);
  };
  target.addEventListener("change", restore);
  button.addEventListener("click", async () => {
    const text = target.textContent;
    try {
      await navigator.clipboard.writeText(text);
      if (target.textContent !== text) return;
      if (label) label.textContent = "Copied!";
      else button.setAttribute("aria-label", "Copied!");
      button.classList.add("copied");
      clearTimeout(reset);
      reset = window.setTimeout(restore, 1600);
    } catch {
      target.scrollIntoView({ block: "center" });
      window.getSelection()?.selectAllChildren(target);
    }
  });
}

// The sheet scrolls up over the hero; cut off what it has covered, so nothing of the hero (a button's shadow) shows past its edges.
const heroEl = document.querySelector<HTMLElement>(".hero")!;
const coverHero = (): void => {
  const covered = getComputedStyle(heroEl).position === "sticky" ? Math.min(scrollY, heroEl.offsetHeight) : 0;
  heroEl.style.clipPath = covered > 0 ? `inset(0 0 ${covered}px 0)` : "";
};
addEventListener("scroll", coverHero, { passive: true });
addEventListener("resize", coverHero);
coverHero();

// The hero stays where it is under the sheet. When focus moves back into it, the page returns to the top so it is not hidden.
document.querySelector(".hero")!.addEventListener("focusin", () => scrollTo({ top: 0, behavior: reducedMotion() ? "auto" : "smooth" }));

