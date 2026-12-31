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
