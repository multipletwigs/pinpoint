import assert from "node:assert/strict";
import { test } from "node:test";
import { renderDiff, renderTree } from "../dist/view/index.js";
import { renderBy } from "../dist/view/top.js";

const fn = { file: "a.go", line: 2, name: "notify" };
const trace = (tree) => ({ wall: "2026-01-01T00:00:00.000Z", calls: 2, kept: 1, ms: 1, tree: { fn: { file: "a.go", line: 1, name: "main" }, t: 0, dur: 1, args: "[]", children: [], ...tree } });
const written = trace({ children: [{ fn, t: 0, dur: 0, args: "[1]", children: [] }] });

// Go calls that return nothing have no `ret`. Traces recorded by pinpoint-go 2.2 and older say "undefined" for counted ones.
for (const [name, ret] of [["no result", {}], ['"undefined"', { ret: "undefined" }]]) {
  const sample = { args: "[1]", ...ret };
  const counted = (calls) => trace({ hidden: [{ fn, calls, ms: 0, first: sample, ...(calls > 1 ? { last: sample } : {}) }], hiddenCalls: calls });

  test(`a counted call recorded with ${name} prints no result`, () => {
    for (const compact of [true, false]) {
      const out = renderTree(counted(2), { compact });
      assert.match(out, /×2 +first\(1\) … last\(1\)/);
      assert.doesNotMatch(out, /undefined/);
    }
  });

  test(`a call written on one side and counted with ${name} on the other is the same`, () => {
    assert.match(renderDiff(written, counted(1), { a: "1", b: "2" }, { values: true }), /No differences/);
    const threw = trace({ children: [{ ...written.tree.children[0], err: "boom" }] });
    assert.match(renderDiff(threw, counted(1), { a: "1", b: "2" }), /B \(1\) returned$/m);
  });
}

test("a finished call without a result is not reported as running", () => {
  assert.match(renderBy([written], { fn: "notify", by: ["result"] }), /1 {2}\(no result\)/);
  const open = trace({ children: [{ ...written.tree.children[0], open: true }] });
  assert.match(renderBy([open], { fn: "notify", by: ["result"] }), /1 {2}\(still running\)/);
});
