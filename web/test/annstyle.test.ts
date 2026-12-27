import assert from "node:assert/strict";
import { test } from "node:test";
import { groupShown, INITIAL_ANN_STYLE, withGroup } from "../src/viewer/annstyle.ts";

const GROUPS = [0, 1, 2].map((index) => ({ index }));
const shown = (s: typeof INITIAL_ANN_STYLE) => GROUPS.map((g) => g.index).filter((i) => groupShown(s, i));

test("layers start with nothing shown; groups turned on show alone, the last one off hides the layer", () => {
  let s = INITIAL_ANN_STYLE;
  assert.deepEqual(shown(s), []);
  s = withGroup(s, GROUPS, 1, true);
  assert.deepEqual([s.visible, shown(s)], [true, [1]]);
  s = withGroup(s, GROUPS, 2, true);
  assert.deepEqual(shown(s), [1, 2]);
  s = withGroup(withGroup(s, GROUPS, 1, false), GROUPS, 2, false);
  assert.deepEqual([s.visible, s.hidden], [false, []]);
  assert.deepEqual(shown({ ...s, visible: true }), [0, 1, 2]); // the eye then shows the whole layer
});

test("hiding a layer keeps its groups for the eye, but a group turned on meanwhile shows alone", () => {
  const s = { ...withGroup({ ...INITIAL_ANN_STYLE, visible: true }, GROUPS, 0, false), visible: false };
  assert.deepEqual(shown(s), []);
  assert.deepEqual(shown({ ...s, visible: true }), [1, 2]);
  assert.deepEqual(shown(withGroup(s, GROUPS, 0, true)), [0]);
});
