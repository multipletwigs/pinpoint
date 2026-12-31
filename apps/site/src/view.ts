import type { Edge, Hidden, TraceNode } from "../../../packages/pinpoint/src/types.ts";
import { renderAsk } from "../../../packages/pinpoint/src/view/ask.ts";
import { describe } from "../../../packages/pinpoint/src/view/list.ts";
import { insideNames, numberedCalls, renderCall } from "../../../packages/pinpoint/src/view/tree.ts";
import { escape, reducedMotion, wait, whenSeen } from "./dom";
import { formatHandles, type ResolvedHumanSpan } from "../../../packages/pinpoint/src/view/human.ts";
import { checkoutSpans } from "./checkout";
import { TRACES } from "./traces";

/**
 * The `pinpoint view` demo: a small copy of the viewer's page (apps/viewer) over three recorded
 * traces, and under it the message the page copies for an agent, which is written by the same
 * code the viewer uses. It works as the viewer does: a call is picked by clicking it, several by
 * Cmd-click, Shift-click, a box dragged with Cmd held or a stretch dragged on the timeline. When
 * it is scrolled to, a pointer shows this once; anything the visitor does in it stops that.
 *
 * It leaves out what these traces have no use for: the folding of a run of calls onto one line,
 * the filter, and the controls that need `pinpoint view` behind them.
 */

/** One line of the tree as drawn. */
type Row =
  | { kind: "step"; group: ResolvedHumanSpan; depth: number; open: boolean }
  | { kind: "call"; node: TraceNode; depth: number; handle: number; open: boolean; foldable: boolean }
  | { kind: "edge"; edge: Edge; depth: number }
  | { kind: "quick"; node: TraceNode; depth: number; calls: number; open: boolean }
  | { kind: "hidden"; group: Hidden; depth: number }
  | { kind: "note"; text: string; depth: number }
  | { kind: "more"; text: string; depth: number };
interface Point {
  x: number;
  y: number;
}
interface Keys {
  shiftKey: boolean;
  metaKey: boolean;
  ctrlKey: boolean;
}

/** The address `pinpoint view` would show these at, and the question the pointer types. */
const ADDRESS = "localhost:4747/shop/";
const QUESTION = "Why did checkout return 500 for cart 42?";
/** The calls the pointer drags its box over: the cart that was loaded and the charge that failed. */
const SHOWN = [3, 4];
/** The most calls a dragged stretch of time picks. */
const RANGE_PICKS = 30;
const LANES = 8;
const KEY = 28;
const MAC = /Mac|iP(hone|ad|od)/.test(navigator.platform);
const MOD = MAC ? "⌘" : "Ctrl";

const ms = (n: number): string => `${+n.toFixed(2)}ms`;
const clock = (wall: string): string => new Date(wall).toTimeString().slice(0, 8);
const inner = (s: string): string => (s.startsWith("[") ? s.slice(1, -1) : s);
const place = (fn: { file: string; line: number }): string => (fn.file ? `${fn.file}:${fn.line}` : "");
const span = (n: TraceNode): number => n.children.reduce((end, c) => Math.max(end, span(c)), n.t + n.dur);
const sample = (x: { args: string; ret?: string }): string => `(${inner(x.args)})${x.ret === undefined || x.ret === "undefined" ? "" : ` → ${x.ret}`}`;
const failed = (status?: number): string => ((status ?? 0) >= 400 ? "err" : "");

const root = document.querySelector<HTMLElement>("#view")!;
root.innerHTML = `
<div class="pane vwin">
  <p class="bar vbar"><span class="vurl"></span><span class="vlive">live</span></p>
  <div class="vmain">
    <div class="vnav" aria-label="Recorded traces"></div>
    <div class="vtrace">
      <div class="vhead"><p class="vtitle"></p><p class="vsub"></p></div>
      <div class="vscroll">
        <div class="vtimeline">
          <div class="vscrub" role="slider" tabindex="0" aria-label="Time in the trace" aria-valuemin="0">
            <div class="vruler" aria-hidden="true"></div>
            <div class="vstrip"></div>
            <span class="vplayhead"><em></em></span>
          </div>
          <div class="vcontrols">
            <p class="vaxis"></p>
            <div class="vbtns">
              <button type="button" class="vbtn" data-action="group"></button>
              <button type="button" class="vbtn" data-action="expand">Expand all</button>
              <button type="button" class="vbtn" data-action="clear" hidden>Clear</button>
              <button type="button" class="vbtn" data-action="replay">Replay</button>
            </div>
          </div>
        </div>
        <div class="vtree"></div>
      </div>
      <div class="vdetail" hidden>
        <button type="button" class="vdetailhead"><span class="vtoggle"></span><span class="vpicks"></span><span class="dim vwhen"></span></button>
        <pre hidden></pre>
      </div>
      <form class="vask">
        <div class="vaskline">
          <span class="vsubject"></span>
          <input type="text" aria-label="Question for your agent" autocomplete="off">
          <button type="submit" class="vprimary">Copy for agent</button>
        </div>
        <p class="vhint"></p>
      </form>
    </div>
  </div>
  <span class="vbox" hidden></span>
  <span class="vcursor" aria-hidden="true"><svg viewBox="0 0 14 19" width="14" height="19"><path d="M1 1v13.5l3.5-3.2 2.4 5.6 2.3-1-2.4-5.5H12z" fill="#111" stroke="#fff" stroke-width="1.1" stroke-linejoin="round"/></svg><span class="vkey">${MAC ? "⌘" : "Ctrl"} drag</span></span>
</div>
<div class="pane vmsg">
  <p class="bar vnote"></p>
  <pre class="log" tabindex="0" aria-label="The message copied for your agent"></pre>
</div>`;

const $ = <T extends HTMLElement = HTMLElement>(selector: string): T => root.querySelector<T>(selector)!;
const win = $(".vwin");
const nav = $(".vnav");
const scroll = $(".vscroll");
const scrub = $(".vscrub");
const strip = $(".vstrip");
const playhead = $(".vplayhead");
const axis = $(".vaxis");
const tree = $(".vtree");
const detail = $(".vdetail");
const values = $(".vdetail pre");
const askline = $(".vaskline");
const question = $<HTMLInputElement>(".vask input");
const box = $(".vbox");
const pointer = $(".vcursor");
const message = $(".vmsg pre");

/** The trace on show, as its place in the file. */
let index = TRACES.length - 1;
let record = TRACES[index]!;
let calls = numberedCalls(record);
let total = 1;
/** The calls picked, by handle. */
let picked: number[] = [];
/** The moment the playhead is at, and the stretch of time selected. */
let cursor: number | null = null;
let range: [number, number] | null = null;
/** The call a Shift-click extends from. */
let anchor: number | undefined;
let toggled = new Map<TraceNode, boolean>();
let quickOpen = new Set<TraceNode>();
let detailOpen = false;
let copied: "yes" | "failed" | null = null;
let rows: Row[] = [];
let groups: ResolvedHumanSpan[] = [];
let grouped = false;
const expanded = new Set<number>();

function layout(): Row[] {
  const out: Row[] = [];
  const owners = new Map<TraceNode, ResolvedHumanSpan>();
  if (grouped) for (const group of groups) for (const node of group.nodes) owners.set(node, group);
  // Mirror the viewer's tree. A closed span hides only its own calls. Its
  // outgoing branches stay visible one level beneath the span.
  const visit = (node: TraceNode, depth: number, active?: ResolvedHumanSpan): void => {
    const group = owners.get(node);
    if (group && group !== active) {
      const open = expanded.has(group.index);
      out.push({ kind: "step", group, depth, open });
      if (open) {
        if (group.span.details) out.push({ kind: "note", text: group.span.details, depth: depth + 1 });
        visit(node, depth + 1, group);
      } else {
        for (const member of group.nodes) {
          for (const child of member.children) if (owners.get(child) !== group) visit(child, depth + 1);
        }
      }
      return;
    }
    const foldable = node.children.length > 0 || !!node.hidden?.length;
    const open = toggled.get(node) ?? true;
    out.push({ kind: "call", node, depth, handle: calls.indexOf(node) + 1, open, foldable });
    for (const edge of node.edges ?? []) out.push({ kind: "edge", edge, depth: depth + 1 });
    if (!open) return;
    for (const child of node.children) visit(child, depth + 1, active);
    if (!node.hidden) return;
    const direct = node.hidden.reduce((sum, group) => sum + group.calls, 0);
    const shown = quickOpen.has(node);
    out.push({ kind: "quick", node, depth: depth + 1, calls: node.hiddenCalls ?? direct, open: shown });
    if (!shown) return;
    for (const group of node.hidden) out.push({ kind: "hidden", group, depth: depth + 2 });
    const deeper = (node.hiddenCalls ?? direct) - direct;
    if (deeper > 0) out.push({ kind: "more", text: `+${deeper} quick calls inside those${insideNames(node, deeper)}`, depth: depth + 2 });
  };
  visit(record.tree, 0);
  return out;
}

/** Where a call sits in the trace's duration. */
const bar = (start: number, length: number, kind: string): string => {
  const left = Math.min((start / total) * 100, 99.5);
  const width = Math.min(Math.max((length / total) * 100, 0.5), 100 - left);
  return `<div class="vbar2"><span class="${kind}" style="left:${left}%;width:${width}%"></span><i hidden></i></div>`;
};

function stepMarkup(group: ResolvedHumanSpan, open: boolean, pad: string): string {
  const { index: id, span, effectiveStatus, start, dur, edges, failedEdges, totalCalls } = group;
  const error = effectiveStatus === "error";
  const http = edges ? `<span class="vtag io">${edges} HTTP${failedEdges ? ` (${failedEdges} failed)` : ""}</span>` : "";
  const count = `<span class="vtag">${totalCalls} ${totalCalls === 1 ? "call" : "calls"}</span>`;
  return `<div class="vrow vcall vstep" data-step="${id}">
    <div class="vcell" ${pad}>
      <div class="vtext">
        <button type="button" class="vtoggle" data-unfold="${id}" aria-expanded="${open}" aria-label="${open ? "Collapse" : "Expand"} ${escape(span.title)}">${open ? "▾" : "▸"}</button>
        <span class="dim">${formatHandles(span.calls)}</span><span class="vfn">${escape(span.title)}</span>
        ${error ? '<span class="err">✗ error</span>' : ""}${http}${open ? "" : count}
        ${!open && span.details ? '<span class="vtag">details</span>' : ""}
      </div>
      <div class="vdesc">${escape(span.description ?? "")}</div>
    </div>
    ${bar(start, dur, error ? "err" : edges ? "io" : "call")}<div class="vms">${ms(dur)}</div>
  </div>`;
}

function drawTree(): void {
  const showing = grouped && groups.length > 0;
  tree.classList.toggle("grouped", showing);
  const toggle = $('[data-action="group"]');
  toggle.hidden = !groups.length;
  toggle.textContent = showing ? "Raw calls" : `Grouped (${groups.length})`;
  rows = layout();
  tree.innerHTML = rows
    .map((row, i) => {
      const pad = `style="padding-left:${row.depth * 12}px"`;
      if (row.kind === "step") return stepMarkup(row.group, row.open, pad);
      if (row.kind === "note") return `<div class="vrow vdetails" ${pad}><p>${escape(row.text)}</p></div>`;
      if (row.kind === "edge") {
        const end = row.edge.tEnd ?? row.edge.tHeaders;
        const length = end === undefined ? 0 : end - row.edge.t0;
        return `<div class="vrow vedge"><div class="vtext" ${pad}>⇢ ${escape(`${row.edge.method} ${row.edge.url}`)} → <span class="${row.edge.error ? "err" : ""}">${escape(String(row.edge.error ?? row.edge.status ?? "?"))}</span></div>${bar(row.edge.t0, length, "io")}<div class="vms">${end === undefined ? "" : ms(length)}</div></div>`;
      }
      if (row.kind === "quick") {
        const groups = row.node.hidden ?? [];
        const names = row.open ? "" : ` <span class="dim">${escape(groups.slice(0, 3).map((g) => g.fn.name).join(", "))}${groups.length > 3 ? `, +${groups.length - 3}` : ""}</span>`;
        return `<div class="vrow vquick"><div class="vtext" ${pad}><button type="button" class="vquickline" data-quick="${i}" aria-expanded="${row.open}" title="Calls that were quick and led to no request or error: counted per function, not written one by one"><span class="vtoggle">${row.open ? "▾" : "▸"}</span>${row.calls} quick ${row.calls === 1 ? "call" : "calls"}${names}</button></div></div>`;
      }
      if (row.kind === "hidden") {
        const { group } = row;
        return `<div class="vrow vhidden"><div class="vtext" ${pad}><span class="vtag">×${group.calls}</span><span class="vfn">${escape(group.fn.name)}</span><span class="dim">${escape(place(group.fn))}</span><span class="vargs">${escape(group.last ? `first${sample(group.first)} … last${sample(group.last)}` : sample(group.first))}</span></div><div class="vbar2"></div><div class="vms">Σ ${group.ms}ms</div></div>`;
      }
      if (row.kind === "more") return `<div class="vrow vhidden"><div class="vtext dim" ${pad}>${escape(row.text)}</div></div>`;
      const { node } = row;
      const ends = node.err !== undefined ? `<span class="err">✗ ${escape(node.err)}</span>` : node.ret !== undefined && node.ret !== "undefined" ? `<span class="vret">→ ${escape(node.ret)}</span>` : "";
      const tags = `${node.async ? `<span class="vtag">async</span>` : ""}${row.foldable && !row.open ? `<span class="vtag">${(node.hiddenCalls ?? 0) + node.children.length} inside</span>` : ""}`;
      return `<div class="vrow vcall" data-handle="${row.handle}"><div class="vtext" ${pad}><button type="button" class="vtoggle" data-toggle="${i}" ${row.foldable ? "" : "disabled"} aria-label="${row.open ? "Collapse" : "Expand"}">${row.foldable ? (row.open ? "▾" : "▸") : "·"}</button><span class="dim">#${row.handle}</span><span class="vfn">${escape(node.fn.name)}</span><span class="dim">${escape(place(node.fn))}</span><span class="vargs">(${escape(inner(node.args))})</span>${ends}${tags}</div>${bar(node.t, node.dur, node.err !== undefined ? "err" : "call")}<div class="vms">${node.dur}ms</div></div>`;
    })
    .join("");
  sync();
}

// Move each raw row into its own span. Keep the original tree interactive until
// the switch, then animate the retired rows above the new layout without hit targets.
function setGrouped(next: boolean): void {
  if (grouped === next || !groups.length) return;
  scroll.scrollTo(0, 0);
  const previous = next ? rows.map((row, i) => {
    const el = tree.children[i] as HTMLElement;
    return { el, row, top: el.offsetTop, width: el.offsetWidth };
  }) : [];
  grouped = next;
  expanded.clear();
  toggled.clear();
  drawTree();
  if (reducedMotion()) return;
  if (!next) {
    tree.animate([{ opacity: 0, transform: "translateY(-6px)" }, { opacity: 1, transform: "none" }], { duration: 250 });
    return;
  }
  const ease = "cubic-bezier(.2,.8,.2,1)";
  const destinations = groups.map((group, i) => {
    const el = tree.querySelector<HTMLElement>(`[data-step="${group.index}"]`)!;
    const delay = (groups.length - 1 - i) * 170;
    el.animate([{ opacity: 0, transform: "translate(-14px, -3px)" }, { opacity: 1, transform: "none" }],
      { duration: 460, delay: delay + 320, easing: ease, fill: "backwards" });
    el.querySelector(".vbar2 span")!.animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }],
      { duration: 580, delay: delay + 420, easing: ease, fill: "backwards" });
    return { group, delay, top: el.offsetTop + el.offsetHeight / 2 };
  });
  for (const { el, row, top, width } of previous) {
    const dest = destinations.find(({ group }) =>
      row.kind === "call" ? group.nodes.includes(row.node) :
      row.kind === "edge" && group.nodes.some((node) => node.edges?.includes(row.edge)));
    if (!dest) continue;
    el.inert = true;
    el.classList.add("vdepart");
    el.style.cssText = `top:${top}px;width:${width}px`;
    tree.append(el);
    const move = `translate(16px, ${dest.top - top - el.offsetHeight / 2}px)`;
    const animation = el.animate([
      { opacity: 1, transform: "none" },
      { opacity: 0.85, transform: move, offset: 0.65 },
      { opacity: 0, transform: move + " scale(.75,.35)" },
    ], { duration: 440, delay: dest.delay, easing: "ease-in-out", fill: "both" });
    animation.onfinish = () => el.remove();
  }
}

/** The calls and requests as bars across the trace's duration, by depth, under a ruler. */
function drawTimeline(): void {
  const pct = (t: number): string => `${(t / total) * 100}%`;
  const rough = total / 8;
  const unit = 10 ** Math.floor(Math.log10(rough));
  const step = unit * ([1, 2, 5, 10].find((m) => m * unit >= rough) ?? 10);
  const ticks: number[] = [];
  for (let t = 0; t <= total * 0.9; t += step) ticks.push(t);
  let lanes = 1;
  const marks: string[] = [];
  const mark = (left: number, width: number, lane: number, kind: string): void => {
    marks.push(`<i class="${kind}" style="left:${Math.min(left, 99.8)}%;width:${Math.max(Math.min(width, 100 - left), 0.2)}%;top:${8 + lane * 6}px"></i>`);
  };
  const visit = (n: TraceNode, lane: number): void => {
    const at = Math.min(lane, LANES - 1);
    lanes = Math.max(lanes, at + 1);
    mark((n.t / total) * 100, (n.dur / total) * 100, at, n.err !== undefined ? "err" : "call");
    for (const e of n.edges ?? []) {
      lanes = Math.max(lanes, Math.min(at + 2, LANES));
      mark((e.t0 / total) * 100, (((e.tEnd ?? e.tHeaders ?? e.t0) - e.t0) / total) * 100, Math.min(at + 1, LANES - 1), "io");
    }
    for (const c of n.children) visit(c, lane + 1);
  };
  visit(record.tree, 0);
  $(".vruler").innerHTML = ticks.map((t) => `<span style="left:${pct(t)}">${t === 0 ? "0" : ms(t)}</span>`).join("") + `<span class="vend">${ms(total)}</span>`;
  strip.style.height = `${lanes * 6 + 16}px`;
  strip.innerHTML = ticks.map((t) => `<b style="left:${pct(t)}"></b>`).join("") + marks.join("") + `<span class="vrange" hidden></span>`;
  scrub.setAttribute("aria-valuemax", String(+total.toFixed(2)));
}

function isExpanded(): boolean {
  return rows.every((r) => r.kind === "call" ? !r.foldable || r.open : r.kind === "quick" || r.kind === "step" ? r.open : true);
}

/** Brings everything drawn into line with what is picked, selected and typed. */
function sync(): void {
  const running = (from: number, length: number): boolean => cursor !== null && cursor >= from && cursor <= from + length;
  const outside = (from: number, length: number): boolean => range !== null && (from + length < range[0] || from > range[1]);
  rows.forEach((row, i) => {
    const el = tree.children[i] as HTMLElement;
    if (row.kind !== "call" && row.kind !== "edge" && row.kind !== "step") return;
    const from = row.kind === "step" ? row.group.start : row.kind === "call" ? row.node.t : row.edge.t0;
    const length = row.kind === "step" ? row.group.dur : row.kind === "call" ? row.node.dur : Math.max((row.edge.tEnd ?? row.edge.tHeaders ?? row.edge.t0) - row.edge.t0, 0);

    el.classList.toggle("now", running(from, length));
    el.classList.toggle("out", outside(from, length));
    if (row.kind !== "edge") {
      const selected = row.kind === "call" ? picked.includes(row.handle) : row.group.span.calls.every((n) => picked.includes(n));
      el.classList.toggle("picked", selected);
      el.setAttribute("aria-selected", String(selected));
    }
    const line = el.querySelector<HTMLElement>(".vbar2 i")!;
    line.hidden = cursor === null;
    line.style.left = `${((cursor ?? 0) / total) * 100}%`;
  });
  const at = cursor ?? 0;
  playhead.style.left = `${(at / total) * 100}%`;
  playhead.classList.toggle("flip", at > total * 0.85);
  playhead.firstElementChild!.textContent = `+${ms(at)}`;
  scrub.setAttribute("aria-valuenow", String(+at.toFixed(2)));
  scrub.setAttribute("aria-valuetext", `${ms(at)} into the trace`);
  const band = strip.querySelector<HTMLElement>(".vrange")!;
  band.hidden = !range;
  if (range) [band.style.left, band.style.width] = [`${(range[0] / total) * 100}%`, `${((range[1] - range[0]) / total) * 100}%`];
  axis.innerHTML = range
    ? `<span class="vselected">Selected ${ms(range[0])} to ${ms(range[1])}<button type="button" class="vclear" data-clear="range" aria-label="Clear the selected time" title="Clear the selected time">×</button></span>`
    : grouped && groups.length ? `<span>${calls.length} calls → ${groups.length} spans · ▸ expand · Click to pick</span>`
    : `<span class="vchip vhighlight"><kbd>${MOD}</kbd> drag to highlight</span><span class="vchip"><kbd>Click</kbd> pick</span><span class="vchip"><kbd>Shift</kbd> range</span>`;

  const allExpanded = isExpanded();
  $('[data-action="expand"]').textContent = allExpanded ? "Collapse" : "Expand all";
  $('[data-action="clear"]').hidden = !picked.length && !range;

  const shown = [...picked].sort((a, b) => a - b);
  const one = shown.length === 1 ? calls[shown[0]! - 1] : undefined;
  $(".vsubject").innerHTML = !shown.length
    ? `trace ${index + 1}`
    : `${one ? `call #${shown[0]} <b>${escape(one.fn.name)}</b>` : `<b>${shown.length} calls</b>`}<button type="button" class="vclear" data-clear="picked" aria-label="Ask about the whole trace" title="Ask about the whole trace">×</button>`;
  question.placeholder = shown.length > 1 ? "Ask your agent about these calls" : shown.length ? `Ask your agent about this call; ${MAC ? "Cmd" : "Ctrl"}-click or Shift-click adds more` : "Ask your agent about this trace, or click a call to ask about it";
  $(".vprimary").textContent = copied === "yes" ? "Copied" : "Copy for agent";
  $(".vhint").innerHTML =
    copied === "yes"
      ? `<span class="vok">Copied. Paste it into your agent.</span>`
      : copied === "failed"
        ? `<span class="err">The browser did not allow copying. Select the message below and copy it by hand.</span>`
        : "Enter copies the question with the trace reference and command for your agent.";

  detail.hidden = !shown.length;
  detail.classList.toggle("open", detailOpen);
  $(".vdetail .vtoggle").textContent = detailOpen ? "▾" : "▸";
  $(".vpicks").textContent = shown.slice(0, 4).map((n) => `#${n} ${calls[n - 1]?.fn.name ?? ""}`).join(", ") + (shown.length > 4 ? ` and ${shown.length - 4} more` : "");
  $(".vwhen").textContent = detailOpen ? "Hide values" : "Show values";
  $(".vdetailhead").setAttribute("aria-expanded", String(detailOpen));
  values.hidden = !detailOpen;
  // Several calls share the panel, so each shows less; one call is shown whole.
  values.textContent = detailOpen ? shown.map((n) => renderCall(record, n, { max: shown.length > 3 ? 1500 : 20000 })).join("\n\n") : "";

  $(".vurl").textContent = `${ADDRESS}?trace=${index + 1}${shown.length ? `&call=${shown.join(",")}` : ""}`;
  $(".vnote").textContent = copied === "yes" ? "On your clipboard, ready to paste into your agent" : "The message it copies for your agent";
  $(".vnote").classList.toggle("vok", copied === "yes");
  message.textContent = renderAsk(record, { trace: index + 1, calls: shown, question: question.value });
}

function open(next: number): void {
  index = next;
  record = TRACES[index]!;
  calls = numberedCalls(record);
  groups = checkoutSpans(record);
  expanded.clear();
  scroll.scrollTo(0, 0);
  detailOpen = false;
  total = Math.max(span(record.tree), 0.01);
  [picked, cursor, range, anchor] = [[], null, null, undefined];
  toggled = new Map();
  quickOpen = new Set();
  nav.innerHTML = TRACES.map((h, i) => ({ h, i }))
    .reverse()
    .map(
      ({ h, i }) =>
        `<button type="button" class="vitem" aria-current="${i === index}" data-trace="${i}"><span class="vname"><span class="dim">${i + 1}</span> <span class="${failed(h.status)}">${escape(describe(h))}</span></span><span class="vmeta">${clock(h.wall)}${h.app ? ` · ${escape(h.app)}` : ""} · ${h.kept}/${h.calls} calls${h.ms !== undefined ? ` · ${h.ms}ms` : ""}</span></button>`,
    )
    .join("");
  $(".vtitle").innerHTML = `<span class="dim">${index + 1}</span> ${record.app ? `<span class="dim">${escape(record.app)}</span> ` : ""}<span class="${failed(record.status)}">${escape(describe(record))}</span>`;
  $(".vsub").textContent = `${record.kept} of ${record.calls} calls written in full${record.ms !== undefined ? ` · ${record.ms}ms` : ""} · started ${clock(record.wall)}`;
  drawTimeline();
  drawTree();
}

/** A click picks one call; with Cmd or Ctrl it adds or removes one; with Shift it picks every call shown from the last one clicked to this one. */
function pick(handles: number[], keys: Keys): void {
  range = null;
  if (keys.shiftKey && anchor !== undefined) {
    const shown = [...new Set(rows.flatMap((r) => r.kind === "call" ? [r.handle] : r.kind === "step" ? r.group.span.calls : []))];
    const from = shown.indexOf(anchor);
    const first = shown.indexOf(handles[0]!);
    const last = shown.indexOf(handles.at(-1)!);
    if (from >= 0 && first >= 0) {
      picked = shown.slice(Math.min(from, first), Math.max(from, last) + 1);
      return sync();
    }
  }
  anchor = handles[0];
  const all = handles.every((h) => picked.includes(h));
  if (keys.metaKey || keys.ctrlKey) picked = all ? picked.filter((h) => !handles.includes(h)) : [...new Set([...picked, ...handles])];
  else picked = all && picked.length === handles.length ? [] : [...handles];
  sync();
}

/** Selecting a stretch of time picks the outermost calls that started and ended inside it. */
function selectRange(next: [number, number] | null): void {
  range = next;
  const within: number[] = [];
  const visit = (n: TraceNode): void => {
    if (next && n.t >= next[0] && n.t + n.dur <= next[1]) within.push(calls.indexOf(n) + 1);
    else n.children.forEach(visit);
  };
  if (next) visit(record.tree);
  picked = within.slice(0, RANGE_PICKS);
  sync();
}

/** Draws the dragged box between two points of the window, and picks the calls it touches along with `base`. */
function drag(from: Point, to: Point, base: number[]): void {
  const [left, right] = [Math.min(from.x, to.x), Math.max(from.x, to.x)];
  const [top, bottom] = [Math.min(from.y, to.y), Math.max(from.y, to.y)];
  const touched: number[] = [];
  for (const row of tree.querySelectorAll<HTMLElement>("[data-handle]:not(.vdepart), [data-step]")) {
    const r = row.getBoundingClientRect();
    if (r.bottom > top && r.top < bottom && r.right > left && r.left < right) {
      if (row.dataset.step) touched.push(...groups[Number(row.dataset.step) - 1]!.span.calls);
      else touched.push(Number(row.dataset.handle));
    }
  }
  picked = [...new Set([...base, ...touched])];
  const frame = win.getBoundingClientRect();
  box.hidden = false;
  box.style.cssText = `left:${left - frame.left}px;top:${top - frame.top}px;width:${right - left}px;height:${bottom - top}px`;
  sync();
}

function flash(state: "yes" | "failed"): void {
  copied = state;
  sync();
  setTimeout(() => {
    copied = null;
    sync();
  }, 2500);
}

// The visitor's own hands, as in the viewer.
nav.addEventListener("click", (e) => {
  const item = (e.target as Element).closest<HTMLElement>("[data-trace]");
  if (item) {
    if (question.value === QUESTION) question.value = "";
    open(Number(item.dataset.trace));
  }
});
/** Set by the click that ends a dragged box, which is not a click on a row. */
let justDragged = false;
tree.addEventListener("click", (e) => {
  const target = e.target as Element;
  const unfold = target.closest<HTMLElement>("[data-unfold]");
  if (unfold) {
    const id = Number(unfold.dataset.unfold);
    if (!expanded.delete(id)) expanded.add(id);
    drawTree();
    tree.querySelector<HTMLElement>(`[data-unfold="${id}"]`)!.focus({ preventScroll: true });
    return;
  }
  const fold = target.closest<HTMLElement>("[data-toggle]");
  const quick = target.closest<HTMLElement>("[data-quick]");
  if (fold) {
    const row = rows[Number(fold.dataset.toggle)] as Extract<Row, { kind: "call" }>;
    toggled.set(row.node, !row.open);
    return drawTree();
  }
  if (quick) {
    const row = rows[Number(quick.dataset.quick)] as Extract<Row, { kind: "quick" }>;
    if (row.open) quickOpen.delete(row.node);
    else quickOpen.add(row.node);
    return drawTree();
  }
  const call = target.closest<HTMLElement>("[data-handle]");
  const step = target.closest<HTMLElement>("[data-step]");
  if (justDragged) return;
  if (step) pick(groups[Number(step.dataset.step) - 1]!.span.calls, e);
  else if (call) pick([Number(call.dataset.handle)], e);
});
// Shift-click and Cmd-click pick; they do not select text.
tree.addEventListener("mousedown", (e) => (e.shiftKey || e.metaKey || e.ctrlKey) && e.preventDefault());
root.addEventListener("click", (e) => {
  const target = e.target as Element;
  const action = target.closest<HTMLElement>("[data-action]")?.dataset.action;
  if (action === "group") {
    halt();
    setGrouped(!grouped);
    return;
  }
  if (action === "expand") {
    const allExpanded = isExpanded();
    if (grouped && groups.length) {
      expanded.clear();
      toggled.clear();
      if (!allExpanded) groups.forEach((g) => expanded.add(g.index));
      return drawTree();
    }
    const walk = (n: TraceNode): void => {
      if (n.children.length || n.hidden?.length) toggled.set(n, !allExpanded);
      if (n.hidden?.length) {
        if (allExpanded) quickOpen.delete(n);
        else quickOpen.add(n);
      }
      n.children.forEach(walk);
    };
    walk(record.tree);
    return drawTree();
  }
  if (action === "clear") {
    picked = [];
    range = null;
    cursor = null;
    return sync();
  }
  if (action === "replay") {
    halt();
    grouped = false;
    open(TRACES.length - 1);
    question.value = "";
    sync();
    demonstrate(true).catch((err: unknown) => {
      if (err !== halted) throw err;
    });
    return;
  }
  const clear = target.closest<HTMLElement>("[data-clear]");
  if (clear?.dataset.clear === "range") return selectRange(null);
  if (clear) {
    picked = [];
    range = null;
    return sync();
  }
  // A click on nothing in particular lets go of what is picked.
  if (justDragged || e.metaKey || e.ctrlKey || e.shiftKey || !picked.length || getSelection()?.toString()) return;
  if (!target.closest(".vscroll") || target.closest(".vrow, button, .vscrub")) return;
  picked = [];
  range = null;
  sync();
});
$(".vdetailhead").addEventListener("click", () => {
  detailOpen = !detailOpen;
  sync();
});
question.addEventListener("input", sync);
$(".vask").addEventListener("submit", (e) => {
  e.preventDefault();
  navigator.clipboard.writeText(message.textContent).then(
    () => flash("yes"),
    () => flash("failed"),
  );
});

// The timeline: moving over it scrubs, dragging across it selects that stretch of time.
const timeAt = (x: number): number => {
  const r = strip.getBoundingClientRect();
  return Math.min(Math.max((x - r.left) / r.width, 0), 1) * total;
};
let scrubbing: { from: number; x: number; moved: boolean } | null = null;
scrub.addEventListener("pointerdown", (e) => {
  scrub.setPointerCapture(e.pointerId);
  scrubbing = { from: timeAt(e.clientX), x: e.clientX, moved: false };
});
scrub.addEventListener("pointermove", (e) => {
  if (auto) return;
  const t = timeAt(e.clientX);
  cursor = t;
  if (scrubbing && Math.abs(e.clientX - scrubbing.x) > 3) scrubbing.moved = true;
  if (scrubbing?.moved) selectRange([Math.min(scrubbing.from, t), Math.max(scrubbing.from, t)]);
  else sync();
});
const letGo = (): void => {
  // A click that did not drag clears the selection.
  if (scrubbing && !scrubbing.moved) selectRange(null);
  scrubbing = null;
};
scrub.addEventListener("pointerup", letGo);
scrub.addEventListener("pointercancel", () => (scrubbing = null));
scrub.addEventListener("keydown", (e) => {
  // Arrow keys step through the trace a hundredth at a time; Escape drops the selection.
  if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
    e.preventDefault();
    cursor = Math.min(Math.max((cursor ?? 0) + (e.key === "ArrowRight" ? 1 : -1) * (total / 100), 0), total);
    sync();
  } else if (e.key === "Escape") selectRange(null);
});

// A box dragged out with Cmd or Ctrl held picks the rows it touches; with Shift as well it adds to what is picked.
let lasso: { from: Point; base: number[]; moved: boolean } | null = null;
const starts = (e: MouseEvent): boolean => (e.metaKey || e.ctrlKey) && e.button === 0 && !!(e.target as Element).closest(".vtrace") && !(e.target as Element).closest("input, .vscrub, .vdetail, .vask");
root.addEventListener("pointerdown", (e) => {
  if (starts(e)) lasso = { from: { x: e.clientX, y: e.clientY }, base: e.shiftKey ? picked : [], moved: false };
});
// Without this the browser begins a text selection as the box is dragged.
root.addEventListener("mousedown", (e) => starts(e) && e.preventDefault());
addEventListener("pointermove", (e) => {
  if (!lasso) return;
  if (!lasso.moved) {
    if (Math.hypot(e.clientX - lasso.from.x, e.clientY - lasso.from.y) < 5) return;
    lasso.moved = true;
    range = null;
    getSelection()?.removeAllRanges();
  }
  drag(lasso.from, { x: e.clientX, y: e.clientY }, lasso.base);
});
const drop = (): void => {
  if (lasso?.moved) {
    justDragged = true;
    setTimeout(() => (justDragged = false));
  }
  lasso = null;
  box.hidden = true;
};
addEventListener("pointerup", drop);
addEventListener("pointercancel", drop);

// Light up the "⌘ drag to highlight" chip and switch to crosshair whenever Cmd/Ctrl is held.
const setMod = (held: boolean): void => { win.classList.toggle("modheld", held); };
addEventListener("keydown", (e) => (e.key === "Meta" || e.key === "Control") && setMod(true));
addEventListener("keyup", (e) => (e.key === "Meta" || e.key === "Control") && setMod(false));
addEventListener("blur", () => setMod(false));

/** True while the pointer is showing how it works; false from the first thing the visitor does. */
let auto = false;
let generation = 0;
const halted = new Error("the visitor took over");
const halt = (): void => {
  generation++;
  if (!auto) return;
  auto = false;
  pointer.classList.remove("on", "down", "cmd");
  win.classList.remove("modheld");
  askline.classList.remove("vfocus");
  box.hidden = true;
};
for (const type of ["pointerdown", "keydown", "focusin"]) root.addEventListener(type, (e) => e.isTrusted && halt(), true);

/** Where the pointer is, from the top left of the demo's window. */
let at: Point = { x: 0, y: 0 };
const put = (to: Point): void => {
  at = to;
  pointer.style.transform = `translate(${to.x}px, ${to.y}px)`;
};
/** A point of an element, as fractions of its width and height, from the top left of the demo's window. */
const within = (el: Element, fx: number, fy: number): Point => {
  const [r, frame] = [el.getBoundingClientRect(), win.getBoundingClientRect()];
  return { x: r.left - frame.left + r.width * fx, y: r.top - frame.top + r.height * fy };
};
const inWindow = (p: Point): Point => {
  const frame = win.getBoundingClientRect();
  return { x: p.x + frame.left, y: p.y + frame.top };
};
/** The pointer goes on only while the visitor has not taken over. */
const step = async (waits: Promise<void>): Promise<void> => {
  const run = generation;
  await waits;
  if (!auto || run !== generation) throw halted;
};
/** Moves the pointer to a point over `ms`, easing in and out unless it is to move evenly. */
const glide = (to: Point, ms: number, during?: (at: Point) => void, even = false): Promise<void> =>
  step(
    new Promise((done) => {
      const run = generation;
      const from = at;
      const began = performance.now();
      const frame = (now: number): void => {
        if (!auto || run !== generation) return done();
        const k = Math.min((now - began) / ms, 1);
        const eased = even ? k : k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;
        put({ x: from.x + (to.x - from.x) * eased, y: from.y + (to.y - from.y) * eased });
        during?.(at);
        if (k < 1) requestAnimationFrame(frame);
        else done();
      };
      requestAnimationFrame(frame);
    }),
  );
const press = async (): Promise<void> => {
  pointer.classList.add("down");
  await step(wait(140));
  pointer.classList.remove("down");
};

/**
 * The pointer scrubs along the timeline of the failed checkout, drags a box over the cart that was
 * loaded and the charge that failed, types a question, then groups the recorded calls.
 */
async function demonstrate(immediate = false): Promise<void> {
  if (reducedMotion()) {
    grouped = true;
    picked = SHOWN;
    question.value = QUESTION;
    return drawTree();
  }
  if (!immediate) {
    await whenSeen(win);
    if (generation) return;
  }
  auto = true;
  await step(wait(immediate ? 150 : 500));
  put(within(strip, 0.02, 0.6));
  pointer.classList.add("on");
  await step(wait(180));
  await glide(within(strip, 0.72, 0.6), 1000, (p) => ((cursor = timeAt(inWindow(p).x)), sync()), true);
  cursor = null;
  sync();

  const first = tree.querySelector(`[data-handle="${SHOWN[0]}"]`)!;
  const last = tree.querySelector(`[data-handle="${SHOWN.at(-1)}"]`)!;
  const wide = scroll.getBoundingClientRect().width;
  const from = { x: within(scroll, 0, 0).x + Math.min(96, wide * 0.25), y: within(first, 0, 0.3).y };
  const to = { x: within(scroll, 0, 0).x + Math.min(wide - 28, 430), y: within(last, 0, 0.75).y };
  await glide(from, 400);
  pointer.classList.add("down", "cmd");
  win.classList.add("modheld");
  await step(wait(250));
  await glide(to, 600, (p) => drag(inWindow(from), inWindow(p), []));
  await step(wait(200));
  pointer.classList.remove("down", "cmd");
  win.classList.remove("modheld");
  box.hidden = true;
  await glide(within(question, 0.15, 0.5), 400);
  await press();
  askline.classList.add("vfocus");
  for (const key of QUESTION) {
    question.value += key;
    sync();
    await step(wait(KEY));
  }
  await step(wait(350));
  askline.classList.remove("vfocus");
  await glide(within($('[data-action="group"]'), 0.5, 0.5), 550);
  await press();
  setGrouped(true);
  halt();
}

open(index);
demonstrate().catch((e: unknown) => {
  if (e !== halted) throw e;
});
