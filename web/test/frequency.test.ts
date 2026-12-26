// Node's own test runner: pnpm test
import assert from "node:assert/strict";
import { test } from "node:test";
import { frequencyOrder } from "../src/viewer/frequency.ts";

/** [x, y, group] of each object; the group on top of each cell, among those shown */
function onTop(objs: number[][], cell: number, nGroups: number, square: number[] | null, hidden: number[] = [], given?: Uint32Array) {
  const { order, counts } = frequencyOrder((i) => objs[i][0], (i) => objs[i][1], objs.map((o) => o[2]), objs.length, cell, nGroups, square, given);
  assert.deepEqual([...order].sort((a, b) => a - b), objs.map((_, i) => i)); // each object once
  const top: Record<string, number> = {};
  for (const i of order) if (!hidden.includes(objs[i][2])) top[`${Math.floor(objs[i][0] / cell)},${Math.floor(objs[i][1] / cell)}`] = objs[i][2];
  return { top, counts: [...counts] };
}

// cell 0,0: group 0 once, 1 three times, 2 twice; cell 1,0: groups 0 and 2 twice each; cell 1,1: group 2
const OBJS = [[1, 1, 1], [2, 2, 1], [3, 3, 1], [4, 4, 0], [5, 5, 2], [6, 6, 2], [11, 1, 2], [12, 1, 2], [13, 1, 0], [14, 1, 0], [15, 15, 2]];

for (const [name, square] of [["table", [0, 0, 20, 20]], ["map", null]] as const)
  test(`most frequent group on top, ties to the first group, hidden groups reveal the next (${name})`, () => {
    const sq = square && [...square];
    const { top, counts } = onTop(OBJS, 10, 3, sq);
    assert.deepEqual(top, { "0,0": 1, "1,0": 0, "1,1": 2 });
    assert.deepEqual(counts, [3, 3, 3, 1, 2, 2, 2, 2, 2, 2, 1]);
    assert.deepEqual(onTop([...OBJS].reverse(), 10, 3, sq).top, top); // whatever order they come in
    assert.deepEqual(onTop(OBJS, 10, 3, sq, [1]).top, { "0,0": 2, "1,0": 0, "1,1": 2 });
    assert.deepEqual(onTop(OBJS, 10, 3, sq, [1, 2]).top, { "0,0": 0, "1,0": 0 });
  });

test("counts that come with thinned objects are used as they are", () => {
  const thin = [[1, 1, 1], [4, 4, 0], [5, 5, 2]];
  assert.deepEqual(onTop(thin, 10, 3, null, [], Uint32Array.from([3, 40, 2])).top, { "0,0": 0 });
});

test("table and map agree, also with many objects in a place", () => {
  let s = 7;
  const r = () => (s = (s * 16807) % 2147483647) / 2147483647;
  const objs = Array.from({ length: 20000 }, () => [r() ** 3 * 4096, r() * 4096, Math.floor(r() * 5)]);
  const a = onTop(objs, 16, 5, [0, 0, 4096, 4096]), b = onTop(objs, 16, 5, null);
  assert.deepEqual(a, b);
});

test("nothing to order", () => {
  assert.equal(frequencyOrder(() => 0, () => 0, [], 0, 16, 3, [0, 0, 4096, 4096]).order.length, 0);
});
