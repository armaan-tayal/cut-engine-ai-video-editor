// Tests for captions: grouping words, following cuts, and the file formats.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCaptions, cueAt, outputOffsets, toAss, toSrt, toVtt } from "./captions";
import type { Word } from "./schema";
import { applyEdit, createTimeline, currentClips, currentExtras, DEFAULT_EXTRAS, editSchema, redo, undo } from "./timeline";

const word = (t: string, s: number, e: number): Word => ({ t, s, e });
// "Hello there." (1.1–2.0), pause, "This is the point." (4.2–6.0), pause, "And this is extra." (8.15–10.0)
const words: Word[] = [
  word("Hello", 1100, 1500), word("there.", 1500, 2000),
  word("This", 4200, 4500), word("is", 4500, 4800), word("the", 4800, 5100), word("point.", 5100, 6000),
  word("And", 8150, 8500), word("this", 8500, 9000), word("is", 9000, 9400), word("extra.", 9400, 10000),
];
const whole = [{ startMs: 0, endMs: 20000 }];

test("words are grouped into captions at pauses and sentence ends", () => {
  const cues = buildCaptions(words, whole);
  assert.deepEqual(cues.map((cue) => cue.text), ["Hello there.", "This is the point.", "And this is extra."]);
  assert.equal(cues[0].startMs, 1100);
  // A caption stays a moment after its last word, but never into the next one.
  assert.equal(cues[0].endMs, 2400);
  for (let i = 1; i < cues.length; i++) assert.ok(cues[i].startMs >= cues[i - 1].endMs);
  assert.equal(cueAt(cues, 5000)?.text, "This is the point.");
  assert.equal(cueAt(cues, 3500), undefined);
  // "Mr." does not end a sentence.
  assert.deepEqual(buildCaptions([word("Thank", 0, 300), word("you,", 300, 600), word("Mr.", 600, 900), word("Webb.", 900, 1300), word("Now", 1400, 1700)], whole).map((cue) => cue.text), ["Thank you, Mr. Webb.", "Now"]);
  // Long speech without a pause is broken by length.
  const run = Array.from({ length: 30 }, (_, i) => word(`word${i}`, i * 300, i * 300 + 280));
  const long = buildCaptions(run, whole);
  assert.ok(long.length > 3);
  assert.ok(long.every((cue) => cue.text.length <= 42));
  assert.equal(long.map((cue) => cue.text).join(" "), run.map((w) => w.t).join(" "));
});

test("captions follow the cuts and never run across one", () => {
  // Remove "the point." and the pause after it: 4.8–8.0 s.
  const clips = [{ startMs: 0, endMs: 4800 }, { startMs: 8000, endMs: 20000 }];
  const cues = buildCaptions(words, clips);
  assert.deepEqual(cues.map((cue) => cue.text), ["Hello there.", "This is", "And this is extra."]);
  assert.ok(cues[1].endMs <= 4800, "the caption before the cut ends at the cut");
  assert.equal(cues[2].startMs, 4800 + 150);
  // The last word before a cut is captioned even when the speech model stretched it far past the cut.
  const late = buildCaptions([word("We", 1000, 1300), word("lead", 1300, 1600), word("it.", 1620, 12000)], [{ startMs: 0, endMs: 2000 }]);
  assert.deepEqual(late.map((cue) => cue.text), ["We lead it."]);
  // A word stretched backwards over applause is captioned where it is said: right before the next word.
  const early = buildCaptions([word("them.", 1000, 1400), word("This", 3000, 9000), word("country", 9000, 9400)], whole);
  assert.deepEqual(early.map((cue) => [cue.text, cue.startMs]), [["them.", 1000], ["This country", 8610]]);
  // A word the speech model stretched over applause does not hold its caption up.
  const stretched = buildCaptions([word("Thanks.", 1000, 9000)], whole);
  assert.ok(stretched[0].endMs < 3000);
});

test("caption files use the frame-exact times of the export", () => {
  // At 25 fps a 1.01 s clip is 25 frames and a 1.02 s clip is 26.
  const clips = [{ startMs: 0, endMs: 1010 }, { startMs: 2000, endMs: 3020 }];
  assert.deepEqual(outputOffsets(clips, 25, 1), [0, 1000, 2040]);
  assert.deepEqual(outputOffsets([{ startMs: 0, endMs: 1001 }], 30000, 1001), [0, 1001]);
  const cues = buildCaptions([word("One.", 100, 600), word("Two.", 2100, 2600)], clips, outputOffsets(clips, 25, 1));
  assert.equal(toSrt(cues), "1\n00:00:00,100 --> 00:00:01,000\nOne.\n\n2\n00:00:01,100 --> 00:00:02,000\nTwo.\n");
  assert.ok(toVtt(cues).startsWith("WEBVTT\n\n00:00:00.100 --> 00:00:01.000\nOne.\n"));
  const ass = toAss([{ startMs: 61230, endMs: 3600000 + 5, text: "A {\\b1}trick" }], { size: "large", position: "top" }, 1280, 720);
  assert.match(ass, /PlayResY: 720/);
  assert.match(ass, /Style: Default,Arial,58,/);
  assert.match(ass, /Dialogue: 0,0:01:01.23,1:00:00.01,Default,,0,0,0,,A b1trick/);
});

test("captions and sound cleanup are undoable steps that leave the cuts alone", () => {
  let t = createTimeline(10_000);
  assert.deepEqual(currentExtras(t), DEFAULT_EXTRAS);
  const edit = (label: string, ...operations: any[]) => (t = applyEdit(t, editSchema.parse({ baseRevision: t.revision, label, operations })));
  edit("split", { type: "split", atMs: 4000 });
  edit("captions", { type: "set_captions", on: true, size: "large", position: "top" });
  edit("sound", { type: "set_audio", denoise: true, normalize: false });
  assert.equal(currentClips(t).length, 2);
  assert.deepEqual(currentExtras(t), { captions: { on: true, size: "large", position: "top" }, audio: { denoise: true, normalize: false }, music: DEFAULT_EXTRAS.music, overlays: [] });
  edit("delete", { type: "delete", clipId: "c1" });
  assert.equal(currentExtras(t).captions.on, true, "a cut keeps the captions");
  t = undo(undo(t));
  assert.deepEqual(currentExtras(t).audio, DEFAULT_EXTRAS.audio);
  assert.equal(currentExtras(t).captions.size, "large");
  t = undo(t);
  assert.deepEqual(currentExtras(t), DEFAULT_EXTRAS);
  t = redo(t);
  assert.equal(currentExtras(t).captions.on, true);
  assert.equal(editSchema.safeParse({ baseRevision: 0, label: "x", operations: [{ type: "set_captions", on: true, size: "huge", position: "top" }] }).success, false);
});

test("captions of a heavily cut hour are the same whether the words are searched or all read", () => {
  // 9,000 words over an hour and 900 clips: every clip only looks at its own words.
  const many: Word[] = [];
  for (let i = 0; i < 9000; i++) many.push({ s: i * 400, e: i * 400 + 300, t: i % 11 === 10 ? `word${i}.` : `word${i}` });
  const clips = Array.from({ length: 900 }, (_, i) => ({ startMs: i * 4000 + 150, endMs: i * 4000 + 3150 }));
  const started = performance.now();
  const searched = buildCaptions(many, clips);
  const took = performance.now() - started;
  assert.ok(searched.length > 900);
  assert.ok(took < 250, `took ${took.toFixed(0)} ms`);
  // Two words out of order after the last clip switch the search off; the captions must not change.
  const unordered = [...many, { s: 3_700_000, e: 3_700_300, t: "late" }, { s: 3_699_000, e: 3_699_300, t: "early" }];
  assert.deepEqual(buildCaptions(unordered, clips), searched);
  // Each clip on its own, as the export asks for them, gives the same captions again.
  let at = 0;
  const single = clips.flatMap((clip) => {
    const cues = buildCaptions(many, [clip], [at, at + clip.endMs - clip.startMs]);
    at += clip.endMs - clip.startMs;
    return cues;
  });
  assert.deepEqual(single, searched);
});
