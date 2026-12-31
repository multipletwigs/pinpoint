import assert from "node:assert/strict";
import { test } from "node:test";
import { renderDiff } from "../dist/view/index.js";

const call = (name, line, children = [], file = "a.mjs") => ({ fn: { file, line, name }, t: 0, dur: 1, args: "[]", ret: "1", children });
const trace = (...children) => ({ wall: "2026-01-01T00:00:00.000Z", startup: true, calls: children.length, kept: children.length, ms: 1, tree: call("startup", 0, children, "") });
const diff = (a, b) => renderDiff(a, b, { a: "1", b: "2" });

test("a function that moved to another line is compared, with what is under it", () => {
  const out = diff(trace(call("outer", 2, [call("inner", 1)])), trace(call("outer", 3, [call("inner", 2)])));
  assert.match(out, /No differences in what was called, 3 calls compared/);
  assert.match(out, /2 functions are on another line in B and compared as the same: .*outer a\.mjs:2 → :3/);
});

test("a call that is really new is still reported when lines moved", () => {
  const out = diff(trace(call("outer", 2)), trace(call("outer", 3, [call("added", 1)])));
  assert.match(out, /1 difference, 2 calls compared/);
  assert.match(out, /\+ B#\d+ added a\.mjs:1/);
});

test("callbacks that share a name move with the named function above them", () => {
  // Everything moved by 10, so line 20 is the second callback in A and the first in B.
  const a = trace(call("outer", 5, [call("map→", 10), call("map→", 20, [call("leaf", 30)])]));
  const b = trace(call("outer", 15, [call("map→", 20), call("map→", 30, [call("leaf", 40)])]));
  assert.match(diff(a, b), /No differences in what was called, 5 calls compared/);
  const without = trace(call("outer", 15, [call("map→", 30, [call("leaf", 40)])]));
  const out = diff(a, without);
  assert.match(out, /1 difference, 4 calls compared/);
  assert.match(out, /- A#\d+ map→ a\.mjs:10/);
});

test("different callbacks of unedited code are still a difference", () => {
  const out = diff(trace(call("outer", 5, [call("<anon>", 10)])), trace(call("outer", 5, [call("<anon>", 20)])));
  assert.match(out, /2 differences, 2 calls compared/);
  assert.doesNotMatch(out, /on another line/);
});

test("a moved function that is only counted on one side is not reported as missing", () => {
  const counted = call("outer", 3);
  counted.hidden = [{ fn: { file: "a.mjs", line: 2, name: "inner" }, calls: 1, ms: 0, first: { args: "[]", ret: "1" } }];
  assert.match(diff(trace(call("outer", 2, [call("inner", 1)])), trace(counted)), /No differences in what was called/);
});

/** `outer`, only counted, with the calls made inside it. */
const counted = (inside, extra = 0) => {
  const t = trace();
  t.tree.hidden = [{ fn: { file: "a.mjs", line: 1, name: "outer" }, calls: 1, ms: 0, first: { args: "[]", ret: "1" } }];
  t.tree.hiddenInside = inside.map(([name, line, calls]) => ({ fn: { file: "a.mjs", line, name }, calls }));
  t.tree.hiddenCalls = 1 + extra + inside.reduce((sum, [, , calls]) => sum + calls, 0);
  return t;
};

test("a call missing inside a counted call is a difference", () => {
  const out = diff(counted([["first", 2, 1], ["second", 3, 2]]), counted([["first", 2, 1]]));
  assert.match(out, /1 difference/);
  assert.match(out, /- second a\.mjs:3 ×2 {2}\(A only, inside counted calls\)/);
  assert.match(out, /detail full/);
  assert.match(diff(counted([["first", 2, 1]]), counted([["first", 2, 4]])), /× first a\.mjs:2 {2}A ×1 {2}\| {2}B ×4/);
});

test("the same counted calls are no difference, on any line", () => {
  assert.match(diff(counted([["first", 2, 1]]), counted([["first", 5, 1]])), /No differences in what was called/);
});

test("a call written in one trace is compared with what the other counts inside it", () => {
  const written = (...names) => trace(call("outer", 1, names.map((name, i) => call(name, i + 2))));
  const less = diff(written("first", "second"), counted([["first", 2, 1]]));
  assert.match(less, /1 difference/);
  assert.match(less, /- second a\.mjs:3 ×1/);
  const same = diff(written("first", "second"), counted([["first", 2, 1], ["second", 3, 1]]));
  assert.match(same, /No differences in the 1 call compared, but that is not the whole/);
  assert.match(same, /compared only by count/);
});

test("counted calls the trace does not name are compared by number, and it says so", () => {
  assert.match(diff(counted([["first", 2, 1]], 3), counted([["first", 2, 1]], 2)), /× calls inside counted calls {2}A ×4 {2}\| {2}B ×3/);
  const same = diff(counted([["first", 2, 1]], 3), counted([["first", 2, 1]], 3));
  assert.match(same, /not the whole of either trace/);
  assert.match(same, /do not name every function/);
});

test("when a counted function itself ran more often, what it called is one line", () => {
  const more = counted([["first", 2, 3], ["second", 3, 3]]);
  more.tree.hidden[0].calls = 3;
  more.tree.hiddenCalls = 9;
  const out = diff(counted([["first", 2, 1], ["second", 3, 1]]), more);
  assert.match(out, /2 differences/);
  assert.match(out, /× outer a\.mjs:1 {2}A ×1 {2}\| {2}B ×3/);
  assert.match(out, /× calls inside counted calls {2}A ×2 {2}\| {2}B ×6/);
});
