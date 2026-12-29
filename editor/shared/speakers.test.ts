import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { Word } from "./schema";
import { groupVoices, speakerOfWords, speakerPhrases, speakerSpans, type Phrase } from "./speakers";

/** Words of `ms` each, back to back, with the given pauses before chosen words. */
function say(text: string, ms = 400, pauses: Record<number, number> = {}): Word[] {
  let at = 0;
  return text.split(" ").map((t, i) => {
    at += pauses[i] ?? 0;
    const word = { t, s: at, e: at + ms };
    at += ms;
    return word;
  });
}

// Small repeatable random numbers, so the made-up voices are the same on every run.
function random(seed: number) {
  return () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296 - 0.5;
  };
}
/** A made-up voice print: mostly along axis `voice`, with some noise. */
const next = random(7);
const print = (voice: number, noise = 0.25) => Array.from({ length: 16 }, (_, k) => (k === voice ? 1 : 0) + next() * noise);
const phrase = (index: number, startMs: number, ms: number): Phrase => ({ from: index, to: index, startMs, endMs: startMs + ms });

test("phrases end at a sentence end or a pause", () => {
  const words = say("Hello there. How are you today I am fine", 400, { 6: 500 });
  assert.deepEqual(
    speakerPhrases(words).map(({ from, to }) => [from, to]),
    [[0, 1], [2, 5], [6, 8]],
  );
  assert.deepEqual(speakerPhrases([]), []);
});

test("a very long phrase is cut at its longest pause", () => {
  // 40 words of 400 ms with no sentence end: 16 s and more. One pause of 250 ms after word 21.
  const words = say(Array.from({ length: 40 }, (_, i) => `w${i}`).join(" "), 400, { 22: 250 });
  const phrases = speakerPhrases(words);
  assert.deepEqual(phrases.map(({ from, to }) => [from, to]), [[0, 21], [22, 39]]);
  assert.equal(phrases[1].startMs, words[22].s);
});

test("two voices are told apart and numbered in the order they first speak", () => {
  const voices = [3, 3, 5, 3, 5, 5, 3];
  const phrases = voices.map((_, i) => phrase(i, i * 4000, 3500));
  const { count, speakers } = groupVoices(phrases, voices.map((voice) => print(voice)));
  assert.equal(count, 2);
  assert.deepEqual(speakers, [1, 1, 2, 1, 2, 2, 1]);
  assert.deepEqual(speakerSpans(phrases, speakers), [
    { from: 0, to: 1, speaker: 1 },
    { from: 2, to: 2, speaker: 2 },
    { from: 3, to: 3, speaker: 1 },
    { from: 4, to: 5, speaker: 2 },
    { from: 6, to: 6, speaker: 1 },
  ]);
});

test("one voice stays one speaker, and nothing to hear gives none", () => {
  const phrases = [0, 1, 2, 3].map((i) => phrase(i, i * 4000, 3500));
  assert.deepEqual(groupVoices(phrases, phrases.map(() => print(2))), { count: 1, speakers: [1, 1, 1, 1] });
  assert.deepEqual(groupVoices([], []), { count: 0, speakers: [] });
  // Only short phrases: there is nothing to compare, so it is one speaker.
  assert.deepEqual(groupVoices([phrase(0, 0, 500), phrase(1, 900, 600)], [print(1), print(4)]), { count: 1, speakers: [1, 1] });
});

test("a short phrase goes with the neighbour it sounds like, or the nearer one when it has no voice print", () => {
  const phrases = [phrase(0, 0, 4000), phrase(1, 4100, 600), phrase(2, 5600, 4000), phrase(3, 9700, 600), phrase(4, 11000, 4000), phrase(5, 15100, 300), phrase(6, 16500, 4000)];
  // Phrase 1 follows voice 3 closely but sounds like voice 5. Phrase 3 has no print and is nearer to the phrase before it.
  const { count, speakers } = groupVoices(phrases, [print(3), print(5), print(5), null, print(3), print(3), print(3)]);
  assert.equal(count, 2);
  assert.deepEqual(speakers, [1, 2, 2, 2, 1, 1, 1]);
});

test("a voice heard only for a moment is not a speaker of its own", () => {
  const phrases = [phrase(0, 0, 5000), phrase(1, 5200, 2000), phrase(2, 7400, 5000), phrase(3, 12600, 5000)];
  // Phrase 1 is 2 s of something else (a shout, say); everything around it is one voice.
  assert.deepEqual(groupVoices(phrases, [print(3), print(9), print(3), print(3)]), { count: 1, speakers: [1, 1, 1, 1] });
});

test("three real voices in a joined test recording are told apart, phrase by phrase", () => {
  const { phrases, prints, truth } = JSON.parse(fs.readFileSync(path.resolve("shared/fixtures/voices.json"), "utf8")) as {
    phrases: Phrase[];
    prints: (number[] | null)[];
    truth: string;
  };
  const { count, speakers } = groupVoices(phrases, prints);
  assert.equal(count, 3);
  assert.equal(speakers.map((speaker) => "ABC"[speaker - 1]).join(""), truth);
});

test("speakers of words are only given when there are several and they match the transcript", () => {
  const data = { count: 2, spans: [{ from: 0, to: 2, speaker: 1 }, { from: 3, to: 4, speaker: 2 }] };
  assert.deepEqual(Array.from(speakerOfWords(data, 5)!), [1, 1, 1, 2, 2]);
  assert.equal(speakerOfWords(data, 6), null); // made for another transcript
  assert.equal(speakerOfWords({ count: 1, spans: [{ from: 0, to: 4, speaker: 1 }] }, 5), null);
  assert.equal(speakerOfWords(null, 5), null);
});
