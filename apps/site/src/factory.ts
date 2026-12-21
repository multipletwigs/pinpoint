import { reducedMotion } from "./dom";

/*
 * The backdrop: a small isometric factory that handles one checkout request.
 * Each machine is a function, each crate an order riding the belt through them, and the pink pin marks
 * the call that explains what happened, with its arguments and result. Hovering a machine shows its call;
 * clicking one moves the pin there.
 */

type Pt = [number, number];
type Box = { x: number; y: number; z: number; w: number; d: number; h: number };
type Faces = { top: string; left: string; right: string };
type Station = Box & { kind: "gate" | "machine" | "silo" | "tower" | "dock"; name: string; call: string; along?: "x" | "y" };

const C = Math.cos(Math.PI / 6);
const BELT = 0.18; // the belt's height
const SPEED = 1.35; // grid units a second
const EVERY = 1.05; // seconds between crates: close enough to read as a stream, with belt showing between them
const TURN = 15; // how far along the belt it turns the corner, from x = -1 to x = 14
const LENGTH = TURN + 6.6;
const HALF = 0.24; // half a crate
// Crates start this far inside the gate and end this far inside the dock, so they slide out and in.
const TUCK = 0.7;
const MAX_SCALE = 36;
// The factory keeps this much clear of the column's right edge, and is drawn at this share of the room it has,
// so nothing of it shows beside the sheet once the sheet scrolls over it.
const MARGIN = 72;
const SHARE = 0.82;

// Two palettes, light and dark, after the page's greys; the device's setting picks one. `ink` is the colour
// that stands out from the floor, used faintly for lines and labels.
type Theme = {
  pink: string; ink: string; tunnel: string; green: string; pill: string; shade: string; hoop: string;
  machine: Faces; house: Faces; tower: Faces; belts: Faces; crate: Faces; pipe: Faces;
  silo: [string, string, string, string]; ring: string; dish: string; grid: number; label: number;
};
const LIGHT: Theme = {
  pink: "225 20 130", ink: "0 0 0", tunnel: "#2e2e2e", green: "#0f8a5f", pill: "rgb(255 255 255 / 0.94)", shade: "rgb(0 0 0 / 0.07)", hoop: "rgb(0 0 0 / 0.1)",
  machine: { top: "#ffffff", left: "#ededed", right: "#dbdbdb" },
  house: { top: "#f8f8f8", left: "#e2e2e2", right: "#d0d0d0" },
  tower: { top: "#e3eefd", left: "#c3d8f5", right: "#a7c3ea" },
  belts: { top: "#e8e8e8", left: "#c7c7c7", right: "#b4b4b4" },
  crate: { top: "#3a3a3a", left: "#262626", right: "#171717" },
  pipe: { top: "#f3f3f3", left: "#d6d6d6", right: "#c2c2c2" },
  silo: ["#ffffff", "#cfcfcf", "#ffffff", "#e8e8e8"], ring: "30 144 255", dish: "#1e90ff", grid: 0.07, label: 0.5,
};
const DARK: Theme = {
  pink: "240 76 166", ink: "255 255 255", tunnel: "#0b0b0b", green: "#3ccf91", pill: "rgb(28 28 28 / 0.94)", shade: "rgb(0 0 0 / 0.3)", hoop: "rgb(0 0 0 / 0.3)",
  machine: { top: "#3e3e3e", left: "#2e2e2e", right: "#232323" },
  house: { top: "#343434", left: "#282828", right: "#1f1f1f" },
  tower: { top: "#36557f", left: "#284366", right: "#1d324e" },
  belts: { top: "#262626", left: "#1c1c1c", right: "#121212" },
  crate: { top: "#ededed", left: "#c7c7c7", right: "#a0a0a0" },
  pipe: { top: "#4a4a4a", left: "#363636", right: "#2a2a2a" },
  silo: ["#4a4a4a", "#1f1f1f", "#555555", "#363636"], ring: "120 170 240", dish: "#8db6f0", grid: 0.06, label: 0.5,
};
const darkScheme = matchMedia("(prefers-color-scheme: dark)");
let T = darkScheme.matches ? DARK : LIGHT;
const edge = (): string => `rgb(${T.ink} / 0.08)`;
const MARK: [number, number, number, number][] = [[3, 1, 8, 2], [3, 3, 2, 4], [11, 3, 2, 4], [3, 7, 8, 2], [3, 9, 2, 6]];

const STATIONS: Station[] = [
  { kind: "gate", name: "POST /checkout", call: "#1 POST /checkout → 200 · 248ms", x: -2.6, y: 3, z: 0, w: 1.4, d: 2, h: 2.2 },
  { kind: "machine", along: "x", name: "authenticate", call: "#3 authenticate(req) → user_42 · 12ms", x: 0.7, y: 3.1, z: 0, w: 1.6, d: 1.8, h: 1.3 },
  { kind: "silo", name: "users", call: "#6 SELECT * FROM users WHERE id = $1 · 22ms", x: 3.75, y: 0.15, z: 0, w: 1.5, d: 1.5, h: 2.4 },
  { kind: "machine", along: "x", name: "loadUser", call: '#5 loadUser("user_42") → {…} · 31ms', x: 3.7, y: 3.1, z: 0, w: 1.6, d: 1.8, h: 1.7 },
  { kind: "silo", name: "orders", call: "#9 SELECT * FROM orders WHERE user_id = $1 · 39ms", x: 6.75, y: 0.15, z: 0, w: 1.5, d: 1.5, h: 2.4 },
  { kind: "machine", along: "x", name: "loadOrders", call: '#8 loadOrders("user_42") → [3 orders] · 48ms', x: 6.7, y: 3.1, z: 0, w: 1.6, d: 1.8, h: 1.5 },
  { kind: "tower", name: "rates.example.com", call: "#11 GET rates.example.com/latest → 200 · 41ms", x: 10.2, y: 0.7, z: 0, w: 0.6, d: 0.6, h: 3 },
  { kind: "machine", along: "x", name: "totalOf", call: "#13 totalOf([3 orders]) → 1999 · 3.2ms", x: 9.6, y: 3.1, z: 0, w: 1.8, d: 1.8, h: 2.1 },
  { kind: "machine", along: "y", name: "applyDiscount", call: "#14 applyDiscount(1999, null) → 1999 · 0.4ms", x: 13.1, y: 6.2, z: 0, w: 1.8, d: 1.6, h: 1.4 },
  { kind: "dock", name: "respond", call: "#16 respond(200) · 2.1ms", x: 13, y: 10.6, z: 0, w: 2, d: 1.4, h: 0.9 },
];
// From each silo to the machine that reads it.
const PIPES: Box[] = [
  { x: 4.39, y: 1.6, z: 1, w: 0.22, d: 1.5, h: 0.22 },
  { x: 7.39, y: 1.6, z: 1, w: 0.22, d: 1.5, h: 0.22 },
];
const BELT_A: Box = { x: -1.2, y: 3.5, z: 0, w: 15.7, d: 1, h: BELT };
const BELT_B: Box = { x: 13.5, y: 4.5, z: 0, w: 1, d: 6.1, h: BELT };

const scene = document.querySelector<HTMLElement>(".scene")!;
const canvas = scene.querySelector("canvas")!;
const ctx = canvas.getContext("2d")!;
const hero = document.querySelector<HTMLElement>(".hero")!;
const still = reducedMotion();

let W = 0;
let H = 0;
let dpr = 1;
let s = 30;
let ox = 0;
let oy = 0;
let dim = 1;
// Where the factory is drawn; labels stay inside it too.
let area = { x0: 0, x1: 0 };
// The page's column: nothing is drawn outside it.
let column = { x0: 0, x1: 0 };
// The middle of the factory on screen, and how far its floor reaches.
let floorAt: Pt = [0, 0];
let floorReach = 0;
let hulls = new Map<Station, Path2D>();
let pinned = STATIONS.find((st) => st.name === "applyDiscount")!;
let hovered: Station | null = null;
let pinFrom: Pt | null = null;
let pinTopFrom: Pt | null = null;
let pinBefore: Station | null = null;
let pinAt = 0;
// How far the pin is through its move (0 to 1), and the same eased; set at the start of each frame.
let pinK = 1;
let pinE = 1;
// Where the badge was last drawn, so a move that interrupts another starts from there.
let badge: Pt | null = null;
let badgeTop: Pt | null = null;
// The pin moves on by itself through the stations, in the order a request meets them, until someone picks one.
const MOVE = 0.8; // seconds a move takes
const HOLD = 3.2; // seconds it rests on each station
let quietUntil = 0;
let clock = 0;
let sinceCrate = 0;
let crates = Array.from({ length: Math.ceil((LENGTH + 2 * TUCK) / (EVERY * SPEED)) }, (_, i) => i * EVERY * SPEED - TUCK);

const P = (x: number, y: number, z = 0): Pt => [ox + (x - y) * C * s, oy + ((x + y) / 2 - z) * s];
const font = (px: number): string => `500 ${px}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
const centre = (st: Station): [number, number] => [st.x + st.w / 2, st.y + st.d / 2];
const at = (d: number): [number, number] => (d < TURN ? [-1 + d, 4] : [14, 4 + d - TURN]);
// Where a machine on the belt begins and ends, measured along the belt.
const span = (st: Station): [number, number] | null =>
  st.along === "x" ? [st.x + 1, st.x + st.w + 1] : st.along === "y" ? [TURN + st.y - 4, TURN + st.y + st.d - 4] : null;
// What a station hides of the belt, as distances along it: a machine its length, the gate everything before
// it and the dock everything after.
const hides = (st: Station): [number, number] | null =>
  st.kind === "gate" ? [-Infinity, st.x + st.w + 1] : st.kind === "dock" ? [TURN + st.y - 4, Infinity] : span(st);
const HIDING = STATIONS.flatMap((st) => { const r = hides(st); return r ? [{ st, r }] : []; });

/** The parts of the crate at `d` that are outside every station, as boxes, and the station it is in, if any. */
function pieces(d: number): { boxes: Box[]; holder?: Station } {
  let parts: [number, number][] = [[d - HALF, d + HALF]];
  let holder: Station | undefined;
  for (const { st, r } of HIDING) {
    if (d > r[0] && d < r[1]) holder = st;
    parts = parts.flatMap(([a, b]): [number, number][] =>
      b <= r[0] || a >= r[1] ? [[a, b]] : ([[a, Math.min(b, r[0])], [Math.max(a, r[1]), b]] as [number, number][]).filter(([p, q]) => q - p > 0.01),
    );
  }
  const whole = parts.length === 1 && parts[0]![0] === d - HALF && parts[0]![1] === d + HALF;
  const [px, py] = at(d);
  if (whole) return { boxes: [{ x: px - HALF, y: py - HALF, z: BELT, w: 2 * HALF, d: 2 * HALF, h: 0.42 }], holder };
  // Cut parts are near a station, never at the corner, so each lies along one stretch of the belt.
  const boxes = parts.map(([a, b]): Box =>
    d < TURN ? { x: -1 + a, y: 4 - HALF, z: BELT, w: b - a, d: 2 * HALF, h: 0.42 } : { x: 14 - HALF, y: 4 + a - TURN, z: BELT, w: 2 * HALF, d: b - a, h: 0.42 },
  );
  return { boxes, holder };
}
const ease = (k: number): number => (k < 0.5 ? 4 * k ** 3 : 1 - (-2 * k + 2) ** 3 / 2);
/** How much a station is pinned right now: the new one fades in as the old one fades out. */
const pinWeight = (st: Station): number => (st === pinned ? pinE : st === pinBefore ? 1 - pinE : 0);
const silo = (st: Station): { rx: number; ry: number } => ({ rx: (st.w / 2) * s * C * Math.SQRT2, ry: (st.w / 2) * s * Math.SQRT1_2 });

const makeHatch = (): CanvasPattern | null => {
  const tile = document.createElement("canvas");
  tile.width = tile.height = 8;
  const t = tile.getContext("2d")!;
  t.strokeStyle = `rgb(${T.pink} / 0.35)`;
  t.beginPath();
  t.moveTo(0, 8);
  t.lineTo(8, 0);
  t.stroke();
  return ctx.createPattern(tile, "repeat");
};
let hatch = makeHatch();

function path(points: Pt[]): Path2D {
  const p = new Path2D();
  points.forEach(([x, y], i) => (i ? p.lineTo(x, y) : p.moveTo(x, y)));
  p.closePath();
  return p;
}

function poly(points: Pt[], fill: string | CanvasPattern, stroke?: string): void {
  const p = path(points);
  ctx.fillStyle = fill;
  ctx.fill(p);
  if (stroke) {
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1;
    ctx.stroke(p);
  }
}

const outline = ({ x, y, z, w, d, h }: Box): Pt[] => [P(x, y, z + h), P(x + w, y, z + h), P(x + w, y, z), P(x + w, y + d, z), P(x, y + d, z), P(x, y + d, z + h)];
const footprint = ({ x, y, w, d }: Box, pad: number): Pt[] => [P(x - pad, y - pad), P(x + w + pad, y - pad), P(x + w + pad, y + d + pad), P(x - pad, y + d + pad)];

function block({ x, y, z, w, d, h }: Box, faces: Faces): void {
  poly([P(x + w, y, z), P(x + w, y + d, z), P(x + w, y + d, z + h), P(x + w, y, z + h)], faces.right);
  poly([P(x, y + d, z), P(x + w, y + d, z), P(x + w, y + d, z + h), P(x, y + d, z + h)], faces.left);
  poly([P(x, y, z + h), P(x + w, y, z + h), P(x + w, y + d, z + h), P(x, y + d, z + h)], faces.top, edge());
}

/** The highest point of a station on screen, and the middle of its top. */
function crown(st: Station): { x: number; y: number; top: Pt } {
  const [cx, cy] = centre(st);
  const top = P(cx, cy, st.h);
  return { x: top[0], y: st.kind === "silo" ? top[1] - silo(st).ry : P(st.x, st.y, st.h)[1], top };
}

function layout(): void {
  dpr = Math.min(devicePixelRatio || 1, 2);
  W = scene.clientWidth;
  H = scene.clientHeight;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);

  // The factory's size at one pixel a grid unit, with room above for the pin.
  s = 1;
  ox = oy = 0;
  const points: Pt[] = [];
  for (const b of [...STATIONS, BELT_A, BELT_B]) {
    for (const x of [b.x, b.x + b.w]) for (const y of [b.y, b.y + b.d]) points.push(P(x, y, 0), P(x, y, b.h + 1.9));
  }
  const minX = Math.min(...points.map((p) => p[0]));
  const maxX = Math.max(...points.map((p) => p[0]));
  const minY = Math.min(...points.map((p) => p[1]));
  const maxY = Math.max(...points.map((p) => p[1]));
  const bw = maxX - minX;
  const bh = maxY - minY;

  // It stays inside the page's column, above the sheet: beside the words if there is room there, otherwise
  // under them, and failing both, dimmed behind them.
  const top = hero.getBoundingClientRect().top;
  // The words' own extent: the headline's lines are blocks as wide as the page, so measure their text.
  const boxes = [...hero.querySelectorAll("h1 span, .lede span, .actions > *")].map((el) => {
    const range = document.createRange();
    range.selectNodeContents(el);
    return el.matches(".actions > *") ? el.getBoundingClientRect() : range.getBoundingClientRect();
  });
  const right = Math.max(...boxes.map((b) => b.right));
  const head = Math.min(...boxes.map((b) => b.top)) - top;
  const bottom = Math.max(...boxes.map((b) => b.bottom)) - top;
  const nav = document.querySelector(".top")!.getBoundingClientRect();
  const [left, edge] = [nav.left, nav.right];
  // No lower than the window allows while the top of the sheet still shows under it.
  const floor = H - 5 * 16 - 28;
  const regions = [
    { x0: right + 48, y0: nav.bottom - top + 24, x1: edge, y1: floor },
    { x0: left, y0: bottom + 28, x1: edge, y1: floor },
  ];
  const fit = (r: (typeof regions)[number]): number => SHARE * Math.min((r.x1 - MARGIN - r.x0) / bw, (r.y1 - r.y0) / bh, MAX_SCALE / SHARE);
  let region = regions[0]!.x1 > regions[0]!.x0 && fit(regions[0]!) >= fit(regions[1]!) ? regions[0]! : regions[1]!;
  dim = 1;
  if (fit(region) < 11) {
    region = { x0: left, y0: nav.bottom - top + 24, x1: edge, y1: floor };
    dim = 0.35;
  }
  area = region;
  column = { x0: left, x1: edge };
  s = Math.max(fit(region), 4);
  ox = region.x0 + (region.x1 - MARGIN - region.x0 - bw * s) / 2 - minX * s;
  // Beside the words it is centred on them; under them it stands on the sheet.
  const height = bh * s;
  const middle = region === regions[0] ? Math.min(Math.max((head + bottom) / 2, region.y0 + height / 2), region.y1 - height / 2) : region.y1 - height / 2;
  oy = middle - height / 2 - minY * s;
  // The sheet starts just under whichever ends lower, the words or the factory.
  const end = Math.ceil((dim < 1 ? bottom : Math.max(bottom, oy + maxY * s)) + 40);
  if (Math.abs(hero.offsetHeight - end) > 1) hero.style.minHeight = `${end}px`;
  floorAt = [ox + ((minX + maxX) / 2) * s, oy + ((minY + maxY) / 2) * s];
  floorReach = (Math.max(bw, bh) * s) / 2;

  hulls = new Map(
    STATIONS.map((st) => {
      if (st.kind !== "silo") return [st, path(outline(st))];
      const [cx, cy] = centre(st);
      const { rx, ry } = silo(st);
      const [bx, by] = P(cx, cy);
      const p = new Path2D();
      p.rect(bx - rx, P(cx, cy, st.h)[1] - ry, 2 * rx, by - P(cx, cy, st.h)[1] + 2 * ry);
      return [st, p];
    }),
  );
}

function grid(): void {
  const [cx, cy] = floorAt;
  const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, floorReach);
  g.addColorStop(0, `rgb(${T.ink} / ${T.grid})`);
  g.addColorStop(1, `rgb(${T.ink} / 0)`);
  ctx.strokeStyle = g;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let i = -12; i <= 26; i++) {
    ctx.moveTo(...P(i, -12));
    ctx.lineTo(...P(i, 26));
    ctx.moveTo(...P(-12, i));
    ctx.lineTo(...P(26, i));
  }
  ctx.stroke();
}

function belt(b: Box, along: "x" | "y"): void {
  block(b, T.belts);
  // Slats across the belt, moving with it.
  const phase = (clock * SPEED) % 0.6;
  ctx.strokeStyle = `rgb(${T.ink} / 0.08)`;
  ctx.lineWidth = 1;
  ctx.beginPath();
  const z = b.z + b.h;
  if (along === "x") {
    for (let x = b.x + phase; x < b.x + b.w; x += 0.6) { ctx.moveTo(...P(x, b.y + 0.06, z)); ctx.lineTo(...P(x, b.y + b.d - 0.06, z)); }
  } else {
    for (let y = b.y + phase; y < b.y + b.d; y += 0.6) { ctx.moveTo(...P(b.x + 0.06, y, z)); ctx.lineTo(...P(b.x + b.w - 0.06, y, z)); }
  }
  ctx.stroke();
}

function machine(st: Station, busy: boolean): void {
  const { x, y, w, d, h } = st;
  block(st, st.kind === "machine" ? T.machine : T.house);
  // The opening the belt comes out of.
  const t = 0.42;
  const th = 0.62;
  if (st.along === "x" || st.kind === "gate") poly([P(x + w, 4 - t, BELT), P(x + w, 4 + t, BELT), P(x + w, 4 + t, BELT + th), P(x + w, 4 - t, BELT + th)], T.tunnel);
  if (st.along === "y") poly([P(14 - t, y + d, BELT), P(14 + t, y + d, BELT), P(14 + t, y + d, BELT + th), P(14 - t, y + d, BELT + th)], T.tunnel);
  if (st.kind === "dock") return;
  // A lit strip on the other face.
  const weight = pinWeight(st);
  const [z0, z1] = [h * 0.58, h * 0.74];
  const strip = st.along === "y"
    ? [P(x + w, y + 0.25, z0), P(x + w, y + d - 0.25, z0), P(x + w, y + d - 0.25, z1), P(x + w, y + 0.25, z1)]
    : [P(x + 0.25, y + d, z0), P(x + w - 0.25, y + d, z0), P(x + w - 0.25, y + d, z1), P(x + 0.25, y + d, z1)];
  poly(strip, `rgb(${T.ink} / 0.07)`);
  if (weight > 0) poly(strip, `rgb(${T.pink} / ${0.45 * weight})`);
  // A light on top that comes on while a crate is inside.
  const [lx, ly] = P(x + w * 0.74, y + d * 0.26, h);
  ctx.save();
  ctx.beginPath();
  ctx.ellipse(lx, ly, 0.1 * s * 1.22, 0.1 * s * 0.7, 0, 0, Math.PI * 2);
  if (busy) {
    ctx.shadowColor = weight > 0.5 ? `rgb(${T.pink})` : T.green;
    ctx.shadowBlur = 10;
  }
  ctx.fillStyle = busy ? (weight > 0.5 ? `rgb(${T.pink})` : T.green) : `rgb(${T.ink} / 0.16)`;
  ctx.fill();
  ctx.restore();
}

function cylinder(st: Station): void {
  const [cx, cy] = centre(st);
  const { rx, ry } = silo(st);
  const [bx, by] = P(cx, cy);
  const ty = P(cx, cy, st.h)[1];
  const side = ctx.createLinearGradient(bx - rx, 0, bx + rx, 0);
  side.addColorStop(0, T.silo[0]);
  side.addColorStop(1, T.silo[1]);
  ctx.beginPath();
  ctx.moveTo(bx - rx, ty);
  ctx.lineTo(bx - rx, by);
  ctx.ellipse(bx, by, rx, ry, 0, Math.PI, 0, true);
  ctx.lineTo(bx + rx, ty);
  ctx.closePath();
  ctx.fillStyle = side;
  ctx.fill();
  ctx.strokeStyle = T.hoop;
  for (const k of [0.3, 0.62]) {
    ctx.beginPath();
    ctx.ellipse(bx, P(cx, cy, st.h * k)[1], rx, ry, 0, 0, Math.PI);
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.ellipse(bx, ty, rx, ry, 0, 0, Math.PI * 2);
  ctx.fillStyle = T.silo[2];
  ctx.fill();
  ctx.strokeStyle = edge();
  ctx.stroke();
  ctx.beginPath();
  ctx.ellipse(bx, ty, rx * 0.55, ry * 0.55, 0, 0, Math.PI * 2);
  ctx.fillStyle = T.silo[3];
  ctx.fill();
}

function tower(st: Station): void {
  block(st, T.tower);
  const [cx, cy] = centre(st);
  const [x, y] = P(cx, cy, st.h + 0.3);
  // Requests going out to the rates service, as rings off the top.
  const rings = still ? [0.35, 0.7] : [0, 1, 2].map((i) => ((clock / 2.4 + i / 3) % 1));
  for (const k of rings) {
    ctx.beginPath();
    ctx.ellipse(x, y, (0.2 + 1.3 * k) * s * C * Math.SQRT2, (0.2 + 1.3 * k) * s * Math.SQRT1_2, 0, 0, Math.PI * 2);
    ctx.strokeStyle = `rgb(${T.ring} / ${0.55 * (1 - k)})`;
    ctx.lineWidth = 1;
    ctx.stroke();
  }
  ctx.beginPath();
  ctx.ellipse(x, y, 0.16 * s * 1.22, 0.16 * s * 0.7, 0, 0, Math.PI * 2);
  ctx.fillStyle = T.dish;
  ctx.fill();
}

function measure(text: string): number {
  ctx.font = font(11);
  return ctx.measureText(text).width + 16;
}

function pill(text: string, left: number, y: number, pink: boolean): void {
  const w = measure(text);
  left = Math.max(area.x0, Math.min(area.x1 - w, left));
  ctx.beginPath();
  ctx.roundRect(left, y - 11, w, 22, 6);
  ctx.fillStyle = T.pill;
  ctx.fill();
  ctx.strokeStyle = pink ? `rgb(${T.pink} / 0.75)` : `rgb(${T.ink} / 0.16)`;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.fillStyle = `rgb(${T.ink} / 0.85)`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText(text, left + 8, y + 0.5);
}

/** The badge's resting place over a station, and the middle of its top, where the dashed line ends. */
function anchor(st: Station): { at: Pt; top: Pt } {
  const c = crown(st);
  return { at: [c.x, c.y - 30], top: c.top };
}

function pin(): void {
  const to = anchor(pinned);
  let [bx, by] = to.at;
  let top = to.top;
  if (pinK < 1 && pinFrom && pinTopFrom) {
    // A short hop on the way, so the move reads as the pin going somewhere.
    bx = pinFrom[0] + (bx - pinFrom[0]) * pinE;
    by = pinFrom[1] + (by - pinFrom[1]) * pinE - Math.sin(Math.PI * pinE) * 18;
    top = [pinTopFrom[0] + (top[0] - pinTopFrom[0]) * pinE, pinTopFrom[1] + (top[1] - pinTopFrom[1]) * pinE];
  }
  badge = [bx, by];
  badgeTop = top;
  by += still ? 0 : Math.sin(clock * 2.2) * 2.5;

  ctx.save();
  ctx.setLineDash([2, 3]);
  ctx.strokeStyle = `rgb(${T.pink} / 0.7)`;
  ctx.beginPath();
  ctx.moveTo(bx, by + 17);
  ctx.lineTo(...top);
  ctx.stroke();
  ctx.restore();

  ctx.save();
  ctx.shadowColor = `rgb(${T.pink} / 0.6)`;
  ctx.shadowBlur = 14;
  ctx.fillStyle = `rgb(${T.pink})`;
  ctx.beginPath();
  ctx.roundRect(bx - 12, by - 12, 24, 24, 6);
  ctx.fill();
  ctx.restore();
  ctx.fillStyle = `rgb(${T.pink})`;
  ctx.beginPath();
  ctx.moveTo(bx - 5, by + 11);
  ctx.lineTo(bx + 5, by + 11);
  ctx.lineTo(bx, by + 17);
  ctx.fill();
  ctx.fillStyle = "#ffffff";
  const u = 0.95;
  for (const [a, b, c, d] of MARK) ctx.fillRect(bx - 8 * u + a * u, by - 8 * u + b * u, c * u, d * u);

  // The call fades out with the old station and in with the new, so its words and side change while it is unseen.
  // Which side it sits on is settled by where the badge rests over that station, not where it is mid-hop,
  // so a long call never jumps across the badge while it can be seen.
  const before = pinK < 0.5 && pinBefore ? pinBefore : pinned;
  const shown = pinK < 1 && pinBefore ? Math.abs(1 - 2 * pinK) : 1;
  const w = measure(before.call);
  const left = anchor(before).at[0] + 20 + w > area.x1;
  ctx.save();
  ctx.globalAlpha *= shown;
  pill(before.call, left ? bx - 20 - w : bx + 20, by, true);
  ctx.restore();
}

/** Moves the pin to `next`, from wherever the badge is now. */
function movePin(next: Station, now: number): void {
  if (next === pinned) return;
  const from = anchor(pinned);
  pinFrom = badge ?? from.at;
  pinTopFrom = badgeTop ?? from.top;
  pinBefore = pinned;
  pinned = next;
  pinAt = now;
}

function draw(now: number): void {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  ctx.save();
  ctx.beginPath();
  ctx.rect(column.x0, 0, column.x1 - column.x0, H);
  ctx.clip();
  pinK = Math.min(1, (now - pinAt) / MOVE);
  pinE = ease(pinK);
  ctx.globalAlpha = dim;
  grid();

  // The pinned station's ground, hatched as the running line is in the examples below.
  if (hatch) {
    for (const st of pinBefore && pinK < 1 ? [pinBefore, pinned] : [pinned]) {
      ctx.globalAlpha = dim * pinWeight(st);
      poly(footprint(st, 0.3), hatch, `rgb(${T.pink} / 0.5)`);
    }
    ctx.globalAlpha = dim;
  }
  if (hovered && hovered !== pinned) poly(footprint(hovered, 0.3), `rgb(${T.ink} / 0.03)`, `rgb(${T.ink} / 0.25)`);
  for (const st of STATIONS) poly(footprint(st, 0.12), T.shade);

  belt(BELT_A, "x");
  belt(BELT_B, "y");

  const busy = new Set<Station>();
  const pinnedSpan = span(pinned);
  const drawn: { key: number; draw: () => void }[] = [];
  for (const d of crates) {
    const { boxes, holder } = pieces(d);
    if (holder) busy.add(holder);
    // A crate just out of the pinned machine carries the pin's colour for a moment.
    const marked = pinnedSpan !== null && d > pinnedSpan[1] - 0.3 && d < pinnedSpan[1] + 2.4;
    for (const crate of boxes) {
      drawn.push({
        key: crate.x + crate.w / 2 + crate.y + crate.d / 2,
        draw: () => {
          block(crate, T.crate);
          if (marked) {
            ctx.save();
            ctx.shadowColor = `rgb(${T.pink})`;
            ctx.shadowBlur = 10;
            ctx.strokeStyle = `rgb(${T.pink})`;
            ctx.lineWidth = 1.5;
            ctx.stroke(path(outline(crate)));
            ctx.restore();
          }
        },
      });
    }
  }
  for (const p of PIPES) drawn.push({ key: p.x + p.w / 2 + p.y + p.d / 2, draw: () => block(p, T.pipe) });
  for (const st of STATIONS) {
    const [cx, cy] = centre(st);
    drawn.push({
      key: cx + cy,
      draw: () => {
        if (st.kind === "silo") cylinder(st);
        else if (st.kind === "tower") tower(st);
        else machine(st, busy.has(st));
        if (st === hovered) {
          ctx.fillStyle = `rgb(${T.ink} / 0.05)`;
          ctx.fill(hulls.get(st)!);
        }
      },
    });
  }
  drawn.sort((a, b) => a.key - b.key).forEach((d) => d.draw());

  // Names over the stations; the hovered one shows its whole call, the pinned one its pin.
  ctx.font = font(Math.round(Math.min(11, Math.max(9, s * 0.3))));
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  for (const st of STATIONS) {
    // A name gives way to the pin's call as the pin arrives, and comes back as it leaves.
    const weight = st === hovered ? 1 : pinWeight(st);
    if (weight >= 1) continue;
    const c = crown(st);
    ctx.fillStyle = `rgb(${T.ink} / ${T.label * (1 - weight)})`;
    ctx.fillText(st.name, c.x, c.y - 8);
  }
  if (hovered && hovered !== pinned) {
    const c = crown(hovered);
    pill(hovered.call, c.x - measure(hovered.call) / 2, c.y - 16, false);
  }
  pin();
  ctx.restore();
  ctx.globalAlpha = 1;
}

let running = false;
let last = 0;
const visible = (): boolean => !document.hidden && scrollY < hero.offsetHeight + 40;

function frame(t: number): void {
  const now = t / 1000;
  const dt = Math.min(0.05, now - last);
  last = now;
  if (!still) {
    clock += dt;
    sinceCrate += dt;
    crates = crates.map((d) => d + SPEED * dt).filter((d) => d < LENGTH + TUCK);
    if (sinceCrate >= EVERY) {
      sinceCrate -= EVERY;
      crates.unshift(-TUCK);
    }
  }
  if (!still && !hovered && now > quietUntil && now - pinAt > MOVE + HOLD) {
    movePin(STATIONS[(STATIONS.indexOf(pinned) + 1) % STATIONS.length]!, now);
  }
  draw(now);
  scene.classList.add("ready");
  // Reduced motion draws once, and again only while the pin is moving.
  running = visible() && (!still || now - pinAt < MOVE);
  if (running) requestAnimationFrame(frame);
}

function kick(): void {
  if (running) return;
  running = true;
  requestAnimationFrame((t) => {
    last = t / 1000;
    frame(t);
  });
}

function pick(e: PointerEvent): Station | null {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const front = [...STATIONS].sort((a, b) => centre(b)[0] + centre(b)[1] - centre(a)[0] - centre(a)[1]);
  return front.find((st) => ctx.isPointInPath(hulls.get(st)!, e.offsetX * dpr, e.offsetY * dpr)) ?? null;
}

canvas.addEventListener("pointermove", (e) => {
  const next = pick(e);
  if (next === hovered) return;
  hovered = next;
  canvas.style.cursor = next ? "pointer" : "";
  kick();
});
canvas.addEventListener("pointerleave", () => {
  hovered = null;
  canvas.style.cursor = "";
  kick();
});
canvas.addEventListener("click", (e) => {
  const next = pick(e);
  if (!next) return;
  const now = performance.now() / 1000;
  // Someone chose: stay there a while before moving on again.
  quietUntil = now + 8;
  movePin(next, now);
  kick();
});

layout();
kick();
// Measure again whenever the window, the words or the sheet change size, as when a font arrives.
const relayout = (): void => {
  layout();
  kick();
};
addEventListener("resize", relayout);
new ResizeObserver(relayout).observe(hero);
darkScheme.addEventListener("change", () => {
  T = darkScheme.matches ? DARK : LIGHT;
  hatch = makeHatch();
  kick();
});
void document.fonts.ready.then(relayout);
addEventListener("scroll", () => visible() && kick(), { passive: true });
document.addEventListener("visibilitychange", () => visible() && kick());
