import "./style.css";

/** The made-up source file the example runs. Line numbers in the trace point into it. */
const CODE = `export function checkout(cartId: string) {
  const cart = getCart(cartId);
  const coupon = findCoupon(cart.coupon);
  return applyDiscount(cart.total, coupon);
}

function findCoupon(code: string) {
  return coupons.get(code) ?? null;
}

function applyDiscount(total: number, coupon: Coupon) {
  return total - (total * coupon.percent) / 100;
}`.split("\n");

/** What `pinpoint show` prints for it. Each line is what started and how it ended. */
const TRACE: [starts: string, ends: string][] = [
  ["api  POST /checkout", " → 500  4/4 calls"],
  ['  #1 checkout checkout.ts:1("cart_42")', " ✗ from #4"],
  ['    #2 getCart cart.ts:8("cart_42")', ' → {total:5997, coupon:"spring25"}  4ms'],
  ['    #3 findCoupon checkout.ts:7("spring25")', " → null"],
  ["    #4 applyDiscount :11(5997, null)", " ✗ TypeError: Cannot read properties of null (reading 'percent')"],
];

/**
 * The run, a step at a time: the source line the border moves to (0 for none), then the trace
 * pieces that appear there, named s<line> for a line's start and e<line> for its ending.
 */
const STEPS: [line: number, ...pieces: string[]][] = [
  [1, "s0", "s1"],
  [2, "s2", "e2"],
  [3],
  [8, "s3", "e3"],
  [4],
  [11, "s4"],
  [12, "e4"],
  [4, "e1"],
  [0, "e0"],
];

/** Milliseconds per step, and per typed character. */
const STEP = 650;
const KEY = 20;

const escape = (text: string): string => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
/** A thrown ending is typed: its text starts in the unseen half and moves to the seen half a character at a time. */
const piece = (key: string, text: string): string =>
  text.includes("✗")
    ? `<span class="typed err" data-k="${key}"></span><span class="untyped">${escape(text)}</span>`
    : `<span class="piece" data-k="${key}">${escape(text)}</span>`;

const code = document.querySelector<HTMLElement>("#code")!;
const log = document.querySelector<HTMLElement>("#log")!;
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function type(typed: HTMLElement): Promise<void> {
  const rest = typed.nextElementSibling!;
  typed.classList.add("typing");
  while (rest.textContent) {
    typed.textContent += rest.textContent[0]!;
    rest.textContent = rest.textContent.slice(1);
    await wait(KEY);
  }
  typed.classList.remove("typing");
}

/**
 * The whole trace is in the page from the start, unseen, so the box never changes size. A border
 * moves through the source in the order the lines run, and each trace line appears as its call
 * happens; the error is typed where it is thrown, and its caller points to it.
 */
async function play(): Promise<void> {
  code.innerHTML =
    `<div class="lines"><span class="at" hidden></span>` +
    CODE.map((text, i) => `<span class="ln"><span class="no">${i + 1}</span>${escape(text)}</span>`).join("") +
    `</div>`;
  log.innerHTML =
    '<span class="prompt"><span class="dim">$</span> pinpoint show</span>\n' +
    TRACE.map(([starts, ends], i) => piece(`s${i}`, starts) + piece(`e${i}`, ends)).join("\n");
  const at = code.querySelector<HTMLElement>(".at")!;
  const lines = [...code.querySelectorAll<HTMLElement>(".ln")];
  const show = async (key: string, typing: boolean): Promise<void> => {
    const el = log.querySelector<HTMLElement>(`[data-k="${key}"]`)!;
    if (!el.classList.contains("typed")) el.classList.add("in");
    else if (typing) await type(el);
    else [el.textContent, el.nextElementSibling!.textContent] = [el.nextElementSibling!.textContent, ""];
  };
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) {
    for (const [, ...keys] of STEPS) for (const key of keys) await show(key, false);
    return;
  }
  await wait(500);
  for (const [line, ...keys] of STEPS) {
    at.hidden = line === 0;
    if (line) at.style.top = `${lines[line - 1]!.offsetTop}px`;
    for (const key of keys) await show(key, true);
    await wait(STEP);
  }
}
void play();

const copy = document.querySelector<HTMLButtonElement>("#copy")!;
copy.addEventListener("click", () => {
  void navigator.clipboard.writeText(document.querySelector("#cmd")!.textContent).then(() => {
    copy.classList.add("copied");
    setTimeout(() => copy.classList.remove("copied"), 1500);
  });
});
