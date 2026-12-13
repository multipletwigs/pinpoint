import "./style.css";

/**
 * A made-up request in the notation `pinpoint show` prints. Each line is what started, how it
 * ended, and when each of the two happened, in milliseconds of the request.
 */
const EXAMPLE: [starts: string, ends: string, from: number, to: number][] = [
  ["api  POST /checkout", " → 500  4/4 calls", 0, 214],
  ['  #1 checkout checkout.ts:12("cart_42")', " ✗ Error: card declined  212ms", 1, 213],
  ['    #2 getCart :31("cart_42")', " → {items:3, total:59.97}  4ms", 2, 6],
  ['    #3 chargeCard pay.ts:8("cus_9", 5997)', " ✗ Error: card declined  205ms", 7, 212],
  ["      ⇢ POST https://pay.example.com/charges", " → 402  +9ms 201ms", 9, 210],
  ["", '        res {"error":"card_declined"}', 210, 210],
];

/** How long the request takes on the page: its 214 ms, slowed down. */
const SLOW = 3200;
const START = 500;

const escape = (text: string): string => text.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const colour = (text: string): string =>
  escape(text)
    .replace(/✗ .*?(?=  |$)/g, (m) => `<span class="err">${m}</span>`)
    .replace(/⇢/g, '<span class="req">⇢</span>');
const piece = (html: string, at: number): string => `<span class="piece" data-at="${Math.round(at)}">${html}</span>`;
const when = (t: number): number => START + (t / EXAMPLE[0]![3]) * SLOW;

const log = document.querySelector<HTMLElement>("#log")!;
const replay = document.querySelector<HTMLButtonElement>("#replay")!;
const still = matchMedia("(prefers-reduced-motion: reduce)");
let timers: number[] = [];

/** Every piece is in the page from the start, so the box never changes size; each one fades in at its time. */
function play(): void {
  timers.forEach(clearTimeout);
  log.innerHTML =
    piece('<span class="prompt"><span class="dim">$</span> pinpoint show</span>\n', 0) +
    EXAMPLE.map(([starts, ends, from, to], i) => (starts ? piece(colour(starts), when(from)) : "") + piece(colour(ends) + (i < EXAMPLE.length - 1 ? "\n" : ""), when(to))).join("");
  const pieces = [...log.querySelectorAll<HTMLElement>(".piece")];
  if (still.matches) {
    for (const p of pieces) p.classList.add("in");
    return;
  }
  replay.disabled = true;
  timers = pieces.map((p) => window.setTimeout(() => p.classList.add("in"), Number(p.dataset.at)));
  timers.push(window.setTimeout(() => (replay.disabled = false), when(EXAMPLE[0]![3]) + 300));
}
replay.addEventListener("click", play);
play();

const copy = document.querySelector<HTMLButtonElement>("#copy")!;
copy.addEventListener("click", () => {
  void navigator.clipboard.writeText(document.querySelector("#cmd")!.textContent).then(() => {
    copy.classList.add("copied");
    setTimeout(() => copy.classList.remove("copied"), 1500);
  });
});
