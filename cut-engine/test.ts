import { test } from "node:test";
import assert = require("node:assert/strict");
import { Timeline } from "./timeline";
const cut = (startMs: number, endMs: number) => ({ startMs, endMs });
test("cuts across joins, undo, redo and branch", () => {
  const t = new Timeline(10000);
  t.apply({ baseRevision: 0, remove: [cut(2000, 4000), cut(8000, 9000)] });
  t.apply({ baseRevision: 1, remove: [cut(1000, 3000)] });
  assert.deepEqual(t.clips, [cut(0, 1000), cut(5000, 8000), cut(9000, 10000)]);
  t.undo();
  assert.equal(t.duration, 7000);
  t.redo();
  assert.equal(t.duration, 5000);
  t.undo();
  t.apply({ baseRevision: t.revision, remove: [cut(0, 500)] });
  t.redo();
  assert.equal(t.duration, 6500);
});
test("bad plans leave history unchanged", () => {
  const t = new Timeline(10);
  for (const remove of [
    [cut(0, 10)],
    [cut(-1, 2)],
    [cut(2, 5), cut(4, 6)],
    [cut(2, 11)],
    [cut(1.2, 3)],
  ])
    assert.throws(() => t.apply({ baseRevision: 0, remove }));
  assert.throws(() => t.apply({ baseRevision: 1, remove: [cut(0, 1)] }));
  assert.equal(t.revision, 0);
});
test("500 sequential edits and undos", () => {
  const t = new Timeline(600000);
  for (let i = 0; i < 500; i++)
    t.apply({ baseRevision: i, remove: [cut(500 * i + 250, 500 * i + 500)] });
  assert.equal(t.duration, 475000);
  for (let i = 0; i < 500; i++) t.undo();
  assert.deepEqual(t.clips, [cut(0, 600000)]);
});
