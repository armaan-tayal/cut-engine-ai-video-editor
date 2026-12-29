// Tests for the planning helpers: reading pauses from the audio levels,
// moving cut edges into pauses, and checking a model's answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import { wordMiddle, type Word } from "./schema";
import {
  PlanError, buildOutline, fillerPlan, modelPlanSchema, outlineText, pausePlan, planOperation, readAudio, coveredWords, placementOperations, resolveModelPlan, resolvePlacements, selectionCut, snapCut, soundPlan, wordsCut,
} from "./plan";
import { applyEdit, createTimeline, currentClips, durationOf, undo } from "./timeline";

const BUCKET = 50;
const DURATION = 20000;
/** Loud everywhere except the given spans. */
function levelsWith(quiet: [number, number][]) {
  const levels = new Uint8Array(DURATION / BUCKET).fill(200);
  for (const [from, to] of quiet) levels.fill(0, from / BUCKET, to / BUCKET);
  return levels;
}
// "Hello there." (1.0–2.0) pause, "um" sound (3.0–3.4) pause, "This is the point." (4.0–6.0),
// long pause, "And this is extra." (8.0–10.0), silence to the end.
const levels = levelsWith([[0, 1000], [2000, 3000], [3400, 4000], [6000, 8000], [10000, 20000]]);
const audio = readAudio(levels, BUCKET, DURATION);
const word = (t: string, s: number, e: number): Word => ({ t, s, e });
const words: Word[] = [
  word("Hello", 1100, 1500), word("there.", 1500, 2000),
  // The speech model's word times run late, as they do in practice.
  word("This", 4200, 4500), word("is", 4500, 4800), word("the", 4800, 5100), word("point.", 5100, 6000),
  word("And", 8150, 8500), word("this", 8500, 9000), word("is", 9000, 9400), word("extra.", 9400, 10000),
];
const whole = [{ id: "c1", startMs: 0, endMs: DURATION }];

test("pauses and sounds are read from the audio levels", () => {
  assert.deepEqual(audio.quiet.map((q) => [q.startMs, q.endMs]), [[0, 1000], [2000, 3000], [3400, 4000], [6000, 8000], [10000, 20000]]);
  assert.deepEqual(audio.bursts.map((b) => [b.startMs, b.endMs]), [[1000, 2000], [3000, 3400], [4000, 6000], [8000, 10000]]);
  assert.deepEqual(readAudio(null, BUCKET, DURATION).quiet, []);
});

test("cut edges move into the pauses next to them", () => {
  // Words 2..5, with late word times: the cut still starts inside the pause before the sentence
  // and ends inside the pause after it, leaving about 0.3 s of pause at the join.
  const cut = wordsCut(words, audio, 2, 5);
  assert.deepEqual(cut, { startMs: 3600, endMs: 7900 });
  // No pause within reach: the edge stays where the words say.
  assert.deepEqual(snapCut(audio, { startMs: 4800, endMs: 5100 }), { startMs: 4800, endMs: 5100 });
  // The last words: the cut ends in the silence after them, at the end of the file.
  assert.deepEqual(wordsCut(words, audio, 6, 9), { startMs: 6200, endMs: DURATION });
});

test("the outline numbers words and names pauses and wordless sounds", () => {
  const outline = buildOutline(words, audio, whole, [7000]);
  const text = outlineText(outline);
  assert.match(text, /0:Hello 1:there\./);
  assert.match(text, /\[sound S1 0\.4s\]/);
  assert.match(text, /\[pause P\d 2\.0s\]/);
  assert.match(text, /\[shot\]/);
  assert.equal(outline.keptWords.size, words.length);
  // Words that are already cut from the timeline are not offered again.
  const trimmed = [{ id: "c1", startMs: 0, endMs: 7000 }];
  const later = buildOutline(words, audio, trimmed);
  assert.deepEqual(Array.from(later.keptWords), [0, 1, 2, 3, 4, 5]);
  assert.doesNotMatch(outlineText(later), /extra/);
});

test("the outline says who is speaking when the voices were told apart", () => {
  const outline = buildOutline(words, audio, whole);
  // Words 0-3 are speaker 1, 4-5 speaker 2 (a change in the middle of a sentence), 6-9 speaker 1 again.
  const lines = outlineText(outline, Uint8Array.from([1, 1, 1, 1, 2, 2, 1, 1, 1, 1])).split("\n");
  // The pause before anyone speaks belongs to nobody.
  assert.equal(lines[0], "[0.0s] [pause P1 1.0s]");
  assert.match(lines[1], /^\[1\.\ds\] Speaker 1: 0:Hello 1:there\.$/);
  assert.ok(lines.some((line) => /Speaker 1: .*2:This 3:is$/.test(line)), lines.join(" | "));
  assert.ok(lines.some((line) => /^\[4\.8s\] Speaker 2: 4:the 5:point\.$/.test(line)), lines.join(" | "));
  assert.ok(lines.some((line) => /Speaker 1: .*6:And 7:this 8:is 9:extra\.$/.test(line)), lines.join(" | "));
  assert.equal(lines[lines.length - 1], "[10.0s] [pause P5 10.0s]");
  // Without speakers nothing is added.
  assert.doesNotMatch(outlineText(outline), /Speaker/);
  assert.doesNotMatch(outlineText(outline, null), /Speaker/);
});

test("a model's answer is checked against the outline before it becomes cuts", () => {
  const outline = buildOutline(words, audio, whole);
  const pauseId = Array.from(outline.gaps.values()).find((gap) => gap.kind === "pause" && gap.range.startMs === 6000)!.id;
  const answer = modelPlanSchema.parse({
    summary: "Removes the extra sentence and the um.",
    targetSeconds: null,
    cuts: [{ from: 6, to: 9, reason: "extra" }, { gap: "S1", reason: "um" }, { gap: pauseId, reason: "long pause" }],
  });
  const cuts = resolveModelPlan(answer, words, outline, audio, whole);
  // The pause runs into the words cut after it, so the two become one cut.
  assert.deepEqual(cuts.map((cut) => [cut.id, cut.kind, cut.startMs, cut.endMs]), [["k1", "sound", 2200, 3900], ["k2", "words", 6200, DURATION]]);
  assert.equal(cuts[1].text, "And this is extra.");

  const refer = (cut: object) => () => resolveModelPlan(modelPlanSchema.parse({ summary: "x", targetSeconds: null, cuts: [cut] }), words, outline, audio, whole);
  assert.throws(refer({ from: 8, to: 40, reason: "x" }), PlanError);
  assert.throws(refer({ from: 5, to: 2, reason: "x" }), PlanError);
  assert.throws(refer({ gap: "P9", reason: "x" }), PlanError);
  // Anything that is not the agreed shape is refused before it gets that far.
  assert.equal(modelPlanSchema.safeParse({ summary: "x", cuts: [{ startMs: 0, endMs: 5000 }] }).success, false);
  assert.equal(modelPlanSchema.safeParse({ summary: "x", targetSeconds: null, cuts: [{ from: 0, to: 1, reason: "x", delete: true }] }).success, false);
});

test("quick plans find long pauses and sounds without words", () => {
  const pauses = pausePlan(audio, whole);
  assert.equal(pauses.source, "quick");
  // The silence before the first word and after the last is tightened too.
  assert.ok(pauses.cuts.some((cut) => cut.startMs === 6200 && cut.endMs === 7900));
  assert.ok(pauses.cuts.every((cut) => cut.kind === "pause"));
  const fillers = fillerPlan([...words.slice(0, 2), word("Um,", 3050, 3350), ...words.slice(2)], audio, whole);
  assert.equal(fillers.cuts.length, 1); // the word "Um," is found as a word
  assert.equal(fillers.cuts[0].kind, "words");
  const sounds = fillerPlan(words, audio, whole);
  assert.deepEqual(sounds.cuts.map((cut) => cut.kind), ["sound"]); // not in the transcript: found as a sound
  assert.equal(fillerPlan(words, readAudio(null, BUCKET, DURATION), whole).cuts.length, 0);
});

test("a plan is applied as one edit and one undo brings everything back", () => {
  let state = createTimeline(DURATION);
  state = applyEdit(state, { baseRevision: 0, label: "Split", operations: [{ type: "split", atMs: 5000 }] });
  const before = currentClips(state);
  const cuts = [{ startMs: 6200, endMs: DURATION }, { startMs: 2200, endMs: 3900 }];
  const operation = planOperation(before, cuts)!;
  assert.equal(operation.type, "remove_ranges");
  const applied = applyEdit(state, { baseRevision: state.revision, label: "AI: tidy up", operations: [operation], by: "ai" });
  assert.equal(durationOf(currentClips(applied)), DURATION - 13800 - 1700);
  assert.equal(applied.entries[applied.cursor].by, "ai");
  assert.equal(applied.entries.length, state.entries.length + 1);
  assert.deepEqual(currentClips(undo(applied)), before);
  // Cuts that are already gone leave nothing to do.
  assert.equal(planOperation(currentClips(applied), [{ startMs: 6500, endMs: 9000 }]), null);
});

test("with no pause to move into, a cut edge moves to the quietest moment before the word", () => {
  // Two sentences run together: only a 50 ms dip at 5.95 s, and the word time (6.1 s) is late.
  const run = new Uint8Array(DURATION / BUCKET).fill(200);
  run.fill(0, 0, 1000 / BUCKET);
  run[5950 / BUCKET] = 120;
  const joined = readAudio(run, BUCKET, DURATION);
  assert.deepEqual(joined.quiet.map((q) => [q.startMs, q.endMs]), [[0, 1000]]);
  assert.deepEqual(snapCut(joined, { startMs: 6100, endMs: 9000 }), { startMs: 5975, endMs: 9000 });
  assert.deepEqual(snapCut(joined, { startMs: 3000, endMs: 6100 }), { startMs: 3000, endMs: 5975 });
  // Without the loudness curve nothing moves.
  assert.deepEqual(snapCut(readAudio(null, BUCKET, DURATION), { startMs: 6100, endMs: 9000 }), { startMs: 6100, endMs: 9000 });
});

test("removing the first words also removes a noisy lead-in", () => {
  // Room noise from the start, so there is no pause in front of the first word.
  const noisy = readAudio(new Uint8Array(DURATION / BUCKET).fill(200).fill(0, 2000 / BUCKET, 3000 / BUCKET), BUCKET, DURATION);
  assert.equal(wordsCut(words, noisy, 0, 1).startMs, 0);
  assert.ok(wordsCut(words, noisy, 2, 5).startMs > 0);
});

test("applause between sentences is listed as a long sound and can be removed", () => {
  // "point." is given a far too late end by the speech model; applause runs from 6.5 to 9.5 s.
  const clap = readAudio(levelsWith([[0, 1000], [2000, 4000], [6000, 6500], [9500, 10000], [12000, 20000]]), BUCKET, DURATION);
  const talk: Word[] = [
    word("Hello", 1100, 1500), word("there.", 1500, 2000),
    word("This", 4200, 4500), word("is", 4500, 4800), word("the", 4800, 5100), word("point.", 5100, 9400),
    word("And", 10100, 10500), word("more.", 10500, 12000),
  ];
  const outline = buildOutline(talk, clap, whole);
  const long = Array.from(outline.gaps.values()).filter((gap) => gap.long);
  assert.equal(long.length, 1);
  assert.deepEqual([long[0].range.startMs, long[0].range.endMs], [6500, 9500]);
  // Removed from 0.2 s after the sentence to 0.1 s before the next one.
  assert.deepEqual(long[0].cut, { startMs: 6200, endMs: 9900 });
  assert.match(outlineText(outline), /5:point\.\n.*\[long sound S1 3\.0s\]/);
  const cuts = resolveModelPlan({ summary: "s", cuts: [{ gap: long[0].id, reason: "applause" }] }, talk, outline, clap, whole);
  assert.equal(cuts[0].text, "Applause or another long sound without words");
  // When the sentence after the applause is removed, the applause goes with it.
  const after = resolveModelPlan({ summary: "s", cuts: [{ from: 6, to: 7, reason: "extra" }] }, talk, outline, clap, whole);
  assert.deepEqual(after.map((cut) => [cut.kind, cut.startMs]), [["words", 6200]]);
  // Applause that runs straight into the next sentence has no pause to end in. It is cut just
  // short of the next word instead, so the word itself is never touched.
  const into = readAudio(levelsWith([[0, 1000], [2000, 4000], [6000, 6500], [12000, 20000]]), BUCKET, DURATION);
  const running = Array.from(buildOutline(talk, into, whole).gaps.values()).filter((gap) => gap.long);
  assert.deepEqual(running.map((gap) => [gap.range.startMs, gap.range.endMs, gap.cut.startMs, gap.cut.endMs]), [[6500, 10100, 6200, 10025]]);
  assert.ok(running[0].cut.endMs < talk[6].s);
  // The quick action for long sounds offers the same stretches.
  assert.deepEqual(soundPlan(talk, clap, whole).cuts.map((cut) => [cut.startMs, cut.endMs]), [[6200, 9900]]);
  // The quick filler action leaves applause alone, and so does a file with no loudness data.
  assert.equal(fillerPlan(talk, clap, whole).cuts.length, 0);
  assert.equal(Array.from(buildOutline(talk, readAudio(null, BUCKET, DURATION), whole).gaps.values()).length, 0);
});

test("a word the speech model stretched back over applause is cut where it was said", () => {
  // Applause from 6.5 to 9.5 s. "And" is said at about 10.2 s but reported from 6.4 s.
  const clap = readAudio(levelsWith([[0, 1000], [2000, 4000], [6000, 6500], [9500, 10000], [12000, 20000]]), BUCKET, DURATION);
  const talk: Word[] = [
    word("Hello", 1100, 1500), word("there.", 1500, 2000),
    word("This", 4200, 4500), word("is", 4500, 4800), word("the", 4800, 5100), word("point.", 5100, 6000),
    word("And", 6400, 10500), word("more.", 10500, 12000),
  ];
  // Deleting "And more." starts in the pause after the applause, not at the reported 6.4 s.
  assert.equal(wordsCut(talk, clap, 6, 7).startMs, 9700);
  // And the applause between the two sentences is still found, up to just before "And".
  const long = Array.from(buildOutline(talk, clap, whole).gaps.values()).filter((gap) => gap.long);
  assert.deepEqual(long.map((gap) => gap.cut), [{ startMs: 6200, endMs: 9900 }]);
});

test("deleting words by hand removes exactly those words, with the edges in the pauses", () => {
  // A whole sentence: from 0.2 s into the pause before it to 0.1 s before the next sentence.
  assert.deepEqual(selectionCut(words, audio, 2, 5), { startMs: 3600, endMs: 7900 });
  // One word in running speech has no pause to move into: the reported times are used.
  assert.deepEqual(selectionCut(words, audio, 3, 3), { startMs: 4500, endMs: 4800 });
  // The first word takes the lead-in with it; the last words go up to the silence after them.
  assert.deepEqual(selectionCut(words, audio, 0, 0), { startMs: 0, endMs: 1500 });
  assert.deepEqual(selectionCut(words, audio, 8, 9), { startMs: 9000, endMs: wordsCut(words, audio, 8, 9).endMs });
  // With a dip between two words the cut goes there, but never past the middle of a word that stays.
  const dip = levelsWith([[0, 1000], [2000, 3000], [3400, 4000], [6000, 8000], [10000, 20000]]);
  dip.fill(120, 4400 / BUCKET, 4450 / BUCKET);
  assert.equal(selectionCut(words, readAudio(dip, BUCKET, DURATION), 3, 3).startMs, 4425);
  dip.fill(200, 4400 / BUCKET, 4450 / BUCKET);
  dip.fill(120, 4300 / BUCKET, 4350 / BUCKET); // before the middle of "This": out of reach
  assert.equal(selectionCut(words, readAudio(dip, BUCKET, DURATION), 3, 3).startMs, 4500);
  // Whatever is selected, the words whose middle falls inside the cut are the selected ones.
  for (let from = 0; from < words.length; from++)
    for (let to = from; to < words.length; to++) {
      const cut = selectionCut(words, audio, from, to);
      const gone = words.map((w, i) => (wordMiddle(w) >= cut.startMs && wordMiddle(w) < cut.endMs ? i : -1)).filter((i) => i >= 0);
      assert.deepEqual(gone, Array.from({ length: to - from + 1 }, (_, k) => from + k), `${from}-${to}`);
    }
  // Without a loudness curve it falls back to the word times.
  assert.deepEqual(selectionCut(words, readAudio(null, BUCKET, DURATION), 3, 4), { startMs: 4500, endMs: 5100 });
});

test("a word left standing between a removed passage and the next cut goes with the passage", () => {
  // "now." (5.5–6.0) is all that would be left between the removed sentence and the shortened pause.
  const talk: Word[] = [
    word("Hello", 1100, 1500), word("there.", 1500, 2000),
    word("This", 4200, 4500), word("is", 4500, 4800), word("it", 4800, 5500), word("now.", 5500, 6000),
    word("And", 8150, 8500), word("this", 8500, 9000), word("is", 9000, 9400), word("extra.", 9400, 10000),
  ];
  const outline = buildOutline(talk, audio, whole);
  const pause = Array.from(outline.gaps.values()).find((gap) => gap.kind === "pause" && gap.range.startMs === 6000)!;
  const answer = { summary: "s", cuts: [{ from: 2, to: 4, reason: "aside" }, { gap: pause.id, reason: "long pause" }] };
  const cuts = resolveModelPlan(answer, talk, outline, audio, whole);
  assert.equal(cuts.length, 1);
  assert.equal(cuts[0].kind, "words");
  assert.equal(cuts[0].id, "k1");
  assert.ok(cuts[0].startMs < 4200 && cuts[0].endMs > 7000, JSON.stringify(cuts));
  // A whole sentence between two cuts is a choice, not a leftover, and stays.
  const kept = resolveModelPlan({ summary: "s", cuts: [{ from: 0, to: 1, reason: "greeting" }, { gap: pause.id, reason: "long pause" }] }, talk, outline, audio, whole);
  assert.equal(kept.length, 2);
  // Removing everything but the last word takes that word too rather than ending on a fragment.
  const end = readAudio(levelsWith([[0, 1000], [2000, 3000], [3400, 4000], [6000, 8000], [10000, 10300]]), BUCKET, 10300);
  const short = [{ id: "c1", startMs: 0, endMs: 10300 }];
  const tail = resolveModelPlan({ summary: "s", cuts: [{ from: 6, to: 8, reason: "extra" }] }, talk, buildOutline(talk, end, short), end, short);
  assert.equal(tail[tail.length - 1].endMs, 10300);
});

test("a cut ends in the pause before a word whose reported start is far too late", () => {
  // "Next" is really said from 6.0 s (after the pause 5.2–6.0) but reported at 6.6 s, with a dip at 6.5 s inside it.
  const lv = levelsWith([[0, 1000], [5200, 6000], [10000, 20000]]);
  lv.fill(170, 6500 / BUCKET, 6550 / BUCKET);
  const late = readAudio(lv, BUCKET, DURATION);
  const talk: Word[] = [word("Keep", 1100, 1500), word("this.", 1500, 2000), word("Drop", 2100, 3000), word("this.", 3000, 5200), word("Next", 6600, 7000), word("part.", 7000, 8000)];
  const cut = wordsCut(talk, late, 2, 3);
  assert.equal(cut.endMs, 5900, "0.1 s before the pause ends, not at the dip inside the word");
});

test("B-roll placements from the model are checked against the transcript, the library and the cuts", () => {
  const outline = buildOutline(words, audio, whole);
  const library = [
    { ref: "B1", assetId: "3f0c0a52-7d1e-4b55-9a53-0d0f3a3c9b11", name: "desk.mp4", durationMs: 1200, description: "A desk" },
    { ref: "B2", assetId: "7a1d3c44-0b1f-4e0a-8f0e-2f6f0c1f7c22", name: "city.mp4", durationMs: 9000, description: "A city" },
  ];
  const place = (placements: object[], cuts: object[] = [], taken: { startMs: number; endMs: number }[] = []) => {
    const answer = modelPlanSchema.parse({ summary: "x", targetSeconds: null, cuts, placements });
    const result = resolvePlacements(answer, words, outline, library, whole, resolveModelPlan(answer, words, outline, audio, whole), taken, DURATION);
    skipped = result.skipped;
    return result.placements;
  };
  let skipped = 0;
  // Over "This is the point.": from the start of the first word to the end of the last, never longer than the clip.
  const [city] = place([{ from: 2, to: 5, clip: "B2", reason: "shows it" }]);
  assert.deepEqual([city.id, city.assetId, city.name, city.startMs, city.endMs, city.text], ["b1", library[1].assetId, "city.mp4", 4200, 6000, "This is the point."]);
  assert.deepEqual(place([{ from: 2, to: 5, clip: "B1", reason: "x" }]).map((p) => [p.startMs, p.endMs]), [[4200, 5400]]);
  // One word is too short to see; the placement runs on to a second and a half.
  assert.deepEqual(place([{ from: 0, to: 0, clip: "B2", reason: "x" }]).map((p) => [p.startMs, p.endMs]), [[1100, 2600]]);
  // Sorted by time whatever order the model gave.
  assert.deepEqual(place([{ from: 6, to: 9, clip: "B2", reason: "x" }, { from: 0, to: 1, clip: "B1", reason: "x" }]).map((p) => p.name), ["desk.mp4", "city.mp4"]);
  // Left out: over words the same plan removes, or where B-roll already is.
  assert.deepEqual(place([{ from: 6, to: 9, clip: "B2", reason: "x" }], [{ from: 6, to: 9, reason: "extra" }]), []);
  assert.equal(skipped, 1);
  assert.deepEqual(place([{ from: 2, to: 5, clip: "B2", reason: "x" }], [], [{ startMs: 5000, endMs: 7000 }]), []);
  assert.equal(skipped, 1);
  // The model is told which words are taken: here "the point.", and "is extra." further on.
  assert.deepEqual(coveredWords(words, outline, [{ startMs: 5000, endMs: 7000 }, { startMs: 9100, endMs: 9500 }]), [[4, 5], [8, 9]]);
  assert.deepEqual(coveredWords(words, outline, []), []);
  // Refused: a clip or words that do not exist, and two clips over the same words.
  assert.throws(() => place([{ from: 2, to: 5, clip: "B3", reason: "x" }]), /B3, which is not in the list/);
  assert.throws(() => place([{ from: 2, to: 50, clip: "B2", reason: "x" }]), PlanError);
  assert.throws(() => place([{ from: 2, to: 5, clip: "B2", reason: "x" }, { from: 4, to: 5, clip: "B1", reason: "x" }]), /same words/);
  assert.equal(modelPlanSchema.safeParse({ summary: "x", cuts: [], placements: [{ from: 1, to: 2, clip: "desk.mp4", reason: "x" }] }).success, false);
  // A plan without the field, as every plan before 0.7 was, is still valid.
  assert.deepEqual(place(undefined as any), []);
  assert.deepEqual(placementOperations([city]), [{ type: "add_overlay", assetId: library[1].assetId, startMs: 4200, endMs: 6000, offsetMs: 0 }]);
});
