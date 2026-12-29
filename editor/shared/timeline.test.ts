import assert from "node:assert/strict";
import test from "node:test";
import {
  applyEdit,
  createTimeline,
  currentClips,
  currentExtras,
  detectSilences,
  durationOf,
  editSchema,
  jumpTo,
  locate,
  operationSchema,
  overlayPieces,
  packTimeline,
  redo,
  sourceRangesToTimeline,
  undo,
  unpackTimeline,
  type Operation,
  type TimelineState,
} from "./timeline";

const edit = (state: TimelineState, ...operations: Operation[]) =>
  applyEdit(state, { baseRevision: state.revision, label: "test", operations });
const spans = (state: TimelineState) =>
  currentClips(state).map((c) => [c.startMs, c.endMs]);

test("split, trim and delete ripple the timeline", () => {
  let t = edit(createTimeline(10_000), { type: "split", atMs: 4_000 });
  assert.deepEqual(spans(t), [[0, 4_000], [4_000, 10_000]]);
  t = edit(t, { type: "trim", clipId: "c2", startMs: 5_000, endMs: 9_000 });
  assert.equal(durationOf(currentClips(t)), 8_000);
  // Timeline 4500 is now 500 ms into the second clip, source 5500.
  assert.equal(locate(currentClips(t), 4_500).sourceMs, 5_500);
  t = edit(t, { type: "delete", clipId: "c1" });
  assert.deepEqual(spans(t), [[5_000, 9_000]]);
});

test("remove_ranges cuts across clip joins and keeps ids unique", () => {
  let t = edit(createTimeline(10_000), { type: "split", atMs: 5_000 });
  t = edit(t, {
    type: "remove_ranges",
    ranges: [
      { startMs: 1_000, endMs: 2_000 },
      { startMs: 4_000, endMs: 6_000 },
      { startMs: 9_980, endMs: 10_000 },
    ],
  });
  // One range spans the join at 5000; the last one trims the final 20 ms.
  assert.deepEqual(spans(t), [[0, 1_000], [2_000, 4_000], [6_000, 9_980]]);
  const ids = currentClips(t).map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length);
});

test("invalid edits throw and change nothing", () => {
  const t = edit(createTimeline(10_000), { type: "split", atMs: 5_000 });
  const bad: Operation[][] = [
    [{ type: "split", atMs: 5_000 }], // exactly on a join
    [{ type: "split", atMs: 10_000 }],
    [{ type: "delete", clipId: "nope" }],
    [{ type: "trim", clipId: "c1", startMs: 0, endMs: 10_001 }],
    [{ type: "trim", clipId: "c1", startMs: 100, endMs: 120 }],
    [{ type: "remove_ranges", ranges: [{ startMs: 0, endMs: 10_000 }] }],
    [{ type: "remove_ranges", ranges: [{ startMs: 3_000, endMs: 2_000 }] }],
    // A valid first step must not survive a failing second step.
    [{ type: "delete", clipId: "c1" }, { type: "delete", clipId: "c2" }],
  ];
  for (const operations of bad) assert.throws(() => edit(t, ...operations));
  assert.throws(() =>
    applyEdit(t, { baseRevision: 0, label: "stale", operations: [{ type: "split", atMs: 1_000 }] }),
  );
  assert.deepEqual(spans(t), [[0, 5_000], [5_000, 10_000]]);
  assert.equal(editSchema.safeParse({ baseRevision: 0, label: "x", operations: [{ type: "fade" }] }).success, false);
});

test("undo, redo, jump and branching", () => {
  const a = createTimeline(10_000);
  const b = edit(a, { type: "split", atMs: 2_000 });
  const c = edit(b, { type: "delete", clipId: "c1" });
  assert.deepEqual(spans(undo(c)), spans(b));
  assert.deepEqual(spans(redo(undo(c))), spans(c));
  assert.deepEqual(spans(jumpTo(c, 0)), spans(a));
  assert.equal(undo(a), a);
  assert.equal(redo(c), c);
  // A plan made before an undo is stale afterwards.
  assert.throws(() => applyEdit(undo(c), { baseRevision: c.revision, label: "x", operations: [{ type: "split", atMs: 500 }] }));
  // Editing after an undo drops the redo branch.
  const d = edit(undo(c), { type: "split", atMs: 6_000 });
  assert.equal(d.entries.length, 3);
  assert.equal(redo(d), d);
});

test("500 edits then 500 undos return to the start", () => {
  let t = createTimeline(3 * 60 * 60 * 1000);
  const started = performance.now();
  for (let i = 1; i <= 500; i++) t = edit(t, { type: "split", atMs: i * 20_000 });
  assert.equal(currentClips(t).length, 501);
  for (let i = 0; i < 500; i++) t = undo(t);
  assert.deepEqual(spans(t), [[0, 3 * 60 * 60 * 1000]]);
  assert.ok(performance.now() - started < 1_000, "1000 timeline changes should take well under a second");
});

test("silence detection and projection onto an edited timeline", () => {
  // 50 ms buckets: 1 s loud, 2 s quiet, 1 s loud, 0.4 s quiet, 0.6 s loud, 1 s quiet to the end.
  const loud = 200;
  const quiet = 40;
  const levels = [
    ...Array(20).fill(loud), ...Array(40).fill(quiet), ...Array(20).fill(loud),
    ...Array(8).fill(quiet), ...Array(12).fill(loud), ...Array(20).fill(quiet),
  ];
  const options = { thresholdDb: -35, minSilenceMs: 700, paddingMs: 150 };
  const silences = detectSilences(levels, 50, options, 6_000);
  // The 0.4 s pause is too short; the last one runs to the end, so no padding there.
  assert.deepEqual(silences, [
    { startMs: 1_150, endMs: 2_850 },
    { startMs: 5_150, endMs: 6_000 },
  ]);
  let t = createTimeline(6_000);
  t = edit(t, { type: "trim", clipId: "c1", startMs: 2_000, endMs: 6_000 });
  const onTimeline = sourceRangesToTimeline(currentClips(t), silences);
  assert.deepEqual(onTimeline, [
    { startMs: 0, endMs: 850 },
    { startMs: 3_150, endMs: 4_000 },
  ]);
  t = edit(t, { type: "remove_ranges", ranges: onTimeline });
  assert.deepEqual(spans(t), [[2_850, 5_150]]);
  // Nothing is left to remove once the cut is applied.
  assert.deepEqual(sourceRangesToTimeline(currentClips(t), silences), []);
});

test("music is a step like any other: cuts keep it, undo takes it away", () => {
  let state = createTimeline(60000);
  const assetId = "3f0c0a52-7d1e-4b55-9a53-0d0f3a3c9b11";
  state = applyEdit(state, { baseRevision: 0, label: "Music: bed.mp3", operations: [{ type: "set_music", assetId, volumeDb: -14, duck: true }] });
  state = applyEdit(state, { baseRevision: 1, label: "Cut", operations: [{ type: "remove_ranges", ranges: [{ startMs: 0, endMs: 5000 }] }] });
  assert.deepEqual(currentExtras(state).music, { assetId, volumeDb: -14, duck: true });
  assert.equal(durationOf(currentClips(state)), 55000);
  state = applyEdit(state, { baseRevision: 2, label: "Music level -20 dB", operations: [{ type: "set_music", assetId, volumeDb: -20, duck: false }] });
  assert.equal(currentExtras(undo(state)).music.volumeDb, -14);
  assert.equal(currentExtras(jumpTo(state, 0)).music.assetId, null);
  // Out of range levels and ids that are not ids never reach the engine.
  assert.equal(operationSchema.safeParse({ type: "set_music", assetId, volumeDb: 6, duck: true }).success, false);
  assert.equal(operationSchema.safeParse({ type: "set_music", assetId: "bed.mp3", volumeDb: -14, duck: true }).success, false);
});

test("B-roll stays on its words through cuts and plays on across them", () => {
  const assetId = "3f0c0a52-7d1e-4b55-9a53-0d0f3a3c9b11";
  let state = createTimeline(60000);
  state = edit(state, { type: "add_overlay", assetId, startMs: 10000, endMs: 16000, offsetMs: 2000 });
  const [overlay] = currentExtras(state).overlays;
  assert.deepEqual(overlayPieces(currentClips(state), [overlay]), [
    { overlayId: overlay.id, assetId, startMs: 10000, endMs: 16000, assetStartMs: 2000 },
  ]);
  // A cut before it moves it earlier on the timeline; its place in the source stays.
  state = edit(state, { type: "remove_ranges", ranges: [{ startMs: 0, endMs: 4000 }] });
  assert.deepEqual(overlayPieces(currentClips(state), currentExtras(state).overlays).map((p) => [p.startMs, p.endMs]), [[6000, 12000]]);
  // A cut inside it: two stretches, the second starting in the file where the first stopped.
  state = edit(state, { type: "remove_ranges", ranges: [{ startMs: 8000, endMs: 9000 }] }); // timeline time; 12 to 13 s of the source
  assert.deepEqual(
    overlayPieces(currentClips(state), currentExtras(state).overlays).map((p) => [p.startMs, p.endMs, p.assetStartMs]),
    [[6000, 8000, 2000], [8000, 11000, 4000]],
  );
  // Splitting a clip without removing anything leaves one stretch.
  const split = edit(jumpTo(state, 1), { type: "split", atMs: 13000 });
  assert.equal(overlayPieces(currentClips(split), currentExtras(split).overlays).length, 1);
  // Everything under it cut: nothing shows, and undo brings it back.
  const gone = edit(state, { type: "remove_ranges", ranges: [{ startMs: 5000, endMs: 12000 }] });
  assert.deepEqual(overlayPieces(currentClips(gone), currentExtras(gone).overlays), []);
  assert.equal(overlayPieces(currentClips(undo(gone)), currentExtras(undo(gone)).overlays).length, 2);
  assert.deepEqual(currentExtras(jumpTo(state, 0)).overlays, []);
});

test("B-roll placements cannot overlap, leave the video or be shorter than half a second", () => {
  const assetId = "3f0c0a52-7d1e-4b55-9a53-0d0f3a3c9b11";
  let state = edit(createTimeline(60000), { type: "add_overlay", assetId, startMs: 10000, endMs: 16000, offsetMs: 0 });
  const add = (startMs: number, endMs: number) => edit(state, { type: "add_overlay", assetId, startMs, endMs, offsetMs: 0 });
  assert.throws(() => add(15000, 20000), /same moment/);
  assert.throws(() => add(58000, 61000), /inside the video/);
  assert.throws(() => add(20000, 20300), /half a second/);
  state = add(16000, 20000); // touching is fine
  state = add(2000, 5000);
  const ids = currentExtras(state).overlays.map((o) => o.id);
  assert.deepEqual(currentExtras(state).overlays.map((o) => o.startMs), [2000, 10000, 16000]);
  assert.equal(new Set(ids).size, 3);
  // Moving one keeps its id and file, and may not land on a neighbour.
  assert.throws(() => edit(state, { type: "move_overlay", overlayId: ids[0], startMs: 9000, endMs: 12000, offsetMs: 0 }), /same moment/);
  const moved = edit(state, { type: "move_overlay", overlayId: ids[0], startMs: 30000, endMs: 34000, offsetMs: 1500 });
  assert.deepEqual(currentExtras(moved).overlays[2], { id: ids[0], assetId, startMs: 30000, endMs: 34000, offsetMs: 1500 });
  const removed = edit(moved, { type: "remove_overlay", overlayId: ids[1] });
  assert.deepEqual(currentExtras(removed).overlays.map((o) => o.id), [ids[2], ids[0]]);
  assert.throws(() => edit(removed, { type: "remove_overlay", overlayId: ids[1] }), /no longer/);
  assert.equal(currentExtras(undo(removed)).overlays.length, 3);
});

test("a history replayed from its surviving steps gives the same ids as the one that was lived through", () => {
  const UUID = "3f0c0a52-7d1e-4b55-9a53-0d0f3a3c9b11";
  let live = createTimeline(60000);
  const edit = (label: string, ...operations: Operation[]) => (live = applyEdit(live, { baseRevision: live.revision, label, operations }));
  edit("Split", { type: "split", atMs: 10000 });
  edit("Split again", { type: "split", atMs: 20000 });
  edit("B-roll", { type: "add_overlay", assetId: UUID, startMs: 1000, endMs: 3000, offsetMs: 0 });
  // Three steps back, then on in another direction: the undone steps are gone, and so are their ids.
  live = jumpTo(live, 0);
  edit("Split elsewhere", { type: "split", atMs: 30000 });
  edit("B-roll", { type: "add_overlay", assetId: UUID, startMs: 40000, endMs: 45000, offsetMs: 0 });
  const second = currentClips(live)[1].id;
  const placed = currentExtras(live).overlays[0].id;
  assert.deepEqual([second, placed], ["c2", "o3"]);
  // Later steps name those ids. A server that restarts replays only what survived and must reach the same ones.
  edit("Trimmed", { type: "trim", clipId: second, startMs: 31000, endMs: 60000 });
  edit("Moved B-roll", { type: "move_overlay", overlayId: placed, startMs: 41000, endMs: 46000, offsetMs: 0 });
  live = jumpTo(live, live.cursor - 1);
  edit("Removed B-roll", { type: "remove_overlay", overlayId: placed });

  let replayed = createTimeline(60000);
  for (const entry of live.entries.slice(1))
    replayed = applyEdit(replayed, { baseRevision: replayed.revision, label: entry.label, operations: entry.operations });
  assert.deepEqual(replayed.entries, live.entries);
  assert.equal(replayed.nextId, live.nextId);
});

test("a timeline sent as its steps alone is rebuilt exactly, at a fraction of the size", () => {
  let live = createTimeline(3_600_000);
  const edit = (label: string, operation: Operation, by?: "ai") =>
    (live = applyEdit(live, { baseRevision: live.revision, label, operations: [operation], ...(by && { by }) }));
  for (let i = 1; i <= 300; i++) edit(`Split ${i}`, { type: "split", atMs: i * 10000 });
  edit("AI: removed a minute", { type: "remove_ranges", ranges: [{ startMs: 5000, endMs: 65000 }] }, "ai");
  edit("Captions", { type: "set_captions", on: true, size: "large", position: "top" });
  // Undo, a different edit, then two steps back: the cursor and the revision travel too.
  live = jumpTo(live, live.cursor - 1);
  edit("Trimmed", { type: "trim", clipId: currentClips(live)[3].id, startMs: 91000, endMs: 99000 });
  live = jumpTo(live, live.cursor - 2);

  const wire = JSON.parse(JSON.stringify(packTimeline(live)));
  assert.deepEqual(unpackTimeline(wire), live);
  assert.ok(JSON.stringify(wire).length * 20 < JSON.stringify(live).length);
  // An edit made on the rebuilt copy is the edit the server would make.
  const next: Operation = { type: "split", atMs: 1234567 };
  assert.deepEqual(
    applyEdit(unpackTimeline(wire), { baseRevision: live.revision, label: "Split", operations: [next] }),
    applyEdit(live, { baseRevision: live.revision, label: "Split", operations: [next] }),
  );
});
