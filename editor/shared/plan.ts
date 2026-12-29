// Edit plans: lists of proposed cuts, and B-roll placements, in source time.
// A plan never changes the timeline by itself. The person reviews it, switches
// parts off if they want, and what is left becomes one ordinary edit:
// `remove_ranges` for the cuts and `add_overlay` for each placement.
// Both the AI planner (server) and the quick actions (browser) produce plans.
import { z } from "zod";
import { spokenWords, wordMiddle, type Word } from "./schema";
import {
  LEVEL_FLOOR_DB, MIN_OVERLAY_MS, durationOf, sourceRangesToTimeline, sourceToTimeline,
  type Clip, type Operation, type Range,
} from "./timeline";

export type PlanCut = Range & {
  id: string;
  kind: "words" | "pause" | "sound";
  /** Why this part goes, in a few words. */
  reason: string;
  /** What is removed, as text. */
  text: string;
};
/** A B-roll clip of the project's library as the planner sees it. */
export type BrollClip = { ref: string; assetId: string; name: string; durationMs: number; description: string };
/** Show a B-roll clip, from its start, over this stretch of the source. */
export type PlanPlacement = Range & {
  id: string;
  assetId: string;
  /** Name of the clip, for the review list. */
  name: string;
  reason: string;
  /** The words it covers. */
  text: string;
};
export type EditPlan = {
  summary: string;
  /** Sorted, not overlapping, in source time. */
  cuts: PlanCut[];
  /** Sorted, not overlapping each other or B-roll already on the timeline. Only the AI planner makes these. */
  placements?: PlanPlacement[];
  /** Something the person should know about the plan, such as suggestions that were left out. */
  note?: string;
  source: "ai" | "quick";
  /** Label of the history entry if the plan is applied. */
  label: string;
  model?: string;
  latencyMs?: number;
};
export type PlannerInfo = {
  available: boolean;
  model: string;
  /** Why the planner is not available, in plain words. */
  reason?: string;
  runs: number;
  p50Ms: number | null;
  p95Ms: number | null;
};

export const planRequestSchema = z.object({ instruction: z.string().trim().min(3).max(500) });

/** What the model has to answer with. Anything else is rejected. */
export const modelPlanSchema = z.object({
  summary: z.string().min(1).max(400),
  /** Set when the instruction asks for a length. */
  targetSeconds: z.number().positive().nullish(),
  cuts: z
    .array(
      z.union([
        z.object({ from: z.number().int().nonnegative(), to: z.number().int().nonnegative(), reason: z.string().min(1).max(200) }).strict(),
        z.object({ gap: z.string().regex(/^[PS]\d+$/), reason: z.string().min(1).max(200) }).strict(),
      ]),
    )
    .max(400),
  placements: z
    .array(
      z.object({ from: z.number().int().nonnegative(), to: z.number().int().nonnegative(), clip: z.string().regex(/^B\d+$/), reason: z.string().min(1).max(200) }).strict(),
    )
    .max(60)
    .nullish(),
});
export type ModelPlan = z.infer<typeof modelPlanSchema>;

export class PlanError extends Error {}

// ---- what the audio levels say

const QUIET_DB = -35;
/** A dip shorter than this is part of speech, not a pause. */
const MIN_QUIET_MS = 100;
/** Pauses are tightened to about this length. */
export const KEPT_PAUSE_MS = 300;
const KEEP_BEFORE_MS = 200;
const KEEP_AFTER_MS = KEPT_PAUSE_MS - KEEP_BEFORE_MS;
/** How far a cut edge may move to reach a pause. Word times are only this exact. */
const SNAP_MS = 350;

export type Audio = {
  durationMs: number;
  /** Stretches under the loudness threshold, sorted. */
  quiet: Range[];
  /** Everything in between: stretches of continuous sound. */
  bursts: Range[];
  /** The loudness curve itself (0 to 255 per bucket), for finding the quietest moment near a cut. */
  levels: ArrayLike<number> | null;
  bucketMs: number;
};

export function readAudio(levels: ArrayLike<number> | null, bucketMs: number, durationMs: number): Audio {
  const quiet: Range[] = [];
  if (levels) {
    const threshold = ((QUIET_DB - LEVEL_FLOOR_DB) / -LEVEL_FLOOR_DB) * 255;
    let start = -1;
    for (let i = 0; i <= levels.length; i++) {
      const isQuiet = i < levels.length && levels[i] < threshold;
      if (isQuiet && start < 0) start = i;
      if (!isQuiet && start >= 0) {
        const range = { startMs: start * bucketMs, endMs: Math.min(i * bucketMs, durationMs) };
        if (range.endMs - range.startMs >= MIN_QUIET_MS) quiet.push(range);
        start = -1;
      }
    }
  }
  const bursts: Range[] = [];
  let position = 0;
  for (const q of [...quiet, { startMs: durationMs, endMs: durationMs }]) {
    if (q.startMs > position) bursts.push({ startMs: position, endMs: q.startMs });
    position = q.endMs;
  }
  return { durationMs, quiet, bursts, levels, bucketMs };
}

/**
 * The pause in front of the word that starts near `ms`. Word times from the
 * speech model tend to be late, so the search reaches further back than forward.
 */
function pauseBefore(audio: Audio, ms: number) {
  let best: Range | undefined;
  let bestDistance = Infinity;
  for (const q of audio.quiet) {
    if (q.endMs > ms + SNAP_MS / 2) break;
    const distance = Math.abs(q.endMs - ms);
    if (q.endMs >= ms - SNAP_MS && distance < bestDistance) [best, bestDistance] = [q, distance];
  }
  return best;
}

/** A cut edge only moves to a dip that is at least this much quieter than where it stands. */
const DIP_DB = 8;
const DIP_BACK_MS = 300;
const DIP_FORWARD_MS = 50;

/**
 * With no pause to move into, the quietest moment just before the word that
 * starts near `ms` is the next best place to cut: speakers who run two
 * sentences together still leave a short dip between them.
 */
function dipBefore(audio: Audio, ms: number): number | null {
  const { levels, bucketMs } = audio;
  if (!levels || !levels.length) return null;
  const bucket = (at: number) => Math.min(levels.length - 1, Math.max(0, Math.floor(at / bucketMs)));
  const here = bucket(ms);
  let best = here;
  for (let i = bucket(ms - DIP_BACK_MS); i <= bucket(ms + DIP_FORWARD_MS); i++)
    if (levels[i] < levels[best] || (levels[i] === levels[best] && Math.abs(i - here) < Math.abs(best - here))) best = i;
  if (levels[here] - levels[best] < (DIP_DB / -LEVEL_FLOOR_DB) * 255) return null;
  return Math.min(audio.durationMs, Math.round((best + 0.5) * bucketMs));
}

/**
 * Move the edges of a cut into pauses, so that words on either side are not
 * clipped and a short natural pause is left at the join. `cut` runs from the
 * start of the first word removed to the start of the first word kept after it.
 */
export function snapCut(audio: Audio, cut: Range): Range {
  const before = pauseBefore(audio, cut.startMs);
  const after = pauseBefore(audio, cut.endMs);
  if (before && before === after) return cut; // too short to tell the two edges apart
  let { startMs, endMs } = cut;
  if (before) startMs = before.startMs === 0 ? 0 : Math.min(before.startMs + KEEP_BEFORE_MS, before.endMs);
  else startMs = dipBefore(audio, startMs) ?? startMs;
  if (after) endMs = Math.max(after.endMs - KEEP_AFTER_MS, after.startMs);
  else endMs = dipBefore(audio, endMs) ?? endMs;
  return endMs > startMs ? { startMs, endMs } : cut;
}

/** Where a cut that removes the last words should end: in the silence after them. */
function endAfterSpeech(audio: Audio, ms: number) {
  for (const q of audio.quiet) {
    if (q.startMs > ms + SNAP_MS) break;
    if (q.endMs >= ms - SNAP_MS / 2 && q.startMs >= ms - SNAP_MS)
      return q.endMs >= audio.durationMs ? audio.durationMs : Math.min(q.startMs + KEEP_AFTER_MS, q.endMs);
  }
  return ms;
}

/** The part of a pause to remove so that about KEPT_PAUSE_MS of it stays. */
function pauseCut(audio: Audio, q: Range): Range {
  return {
    startMs: q.startMs === 0 ? 0 : q.startMs + KEEP_BEFORE_MS,
    endMs: q.endMs >= audio.durationMs ? audio.durationMs : q.endMs - KEEP_AFTER_MS,
  };
}

// ---- outline: words, pauses and wordless sounds in playing order

export type OutlineItem =
  | { type: "word"; index: number; word: Word }
  | { type: "gap"; id: string; kind: "pause" | "sound"; range: Range; cut: Range; long?: boolean }
  | { type: "shot"; atMs: number };
export type Outline = { items: OutlineItem[]; gaps: Map<string, Extract<OutlineItem, { type: "gap" }>>; keptWords: Set<number> };

const FILLER_WORD = /^(u+h+m*|u+m+|e+r+m*|a+h+|h+m+|m+h+m+|m+)$/;
const bare = (text: string) => text.toLowerCase().replace(/[^a-z]/g, "");
const overlap = (a: Range, b: Range) => Math.max(0, Math.min(a.endMs, b.endMs) - Math.max(a.startMs, b.startMs));

/** Sounds between 150 ms and 1.5 s that no word of the transcript accounts for. */
function wordlessBursts(audio: Audio, words: readonly Word[]) {
  const taken = new Set<Range>();
  for (const word of words) {
    const span = { startMs: word.s, endMs: word.e };
    let best: Range | undefined;
    let bestScore = -Infinity;
    for (const burst of audio.bursts) {
      // Most overlap wins; with none, the closest burst.
      const shared = overlap(span, burst);
      const score = shared > 0 ? shared : -Math.max(burst.startMs - span.endMs, span.startMs - burst.endMs);
      if (score > bestScore) [best, bestScore] = [burst, score];
    }
    if (best) taken.add(best);
    // A long word can run over several bursts; all of them count as spoken.
    for (const burst of audio.bursts) if (overlap(span, burst) >= 100) taken.add(burst);
  }
  return audio.bursts.filter((b) => !taken.has(b) && b.endMs - b.startMs >= 150 && b.endMs - b.startMs <= 1500);
}

const LONG_SOUND_MS = 2000;
/** The lead-in before the first word goes with it, up to this length. */
const LEAD_IN_MS = 5000;

const spokenCache = new WeakMap<readonly Word[], Word[]>();
/** The words with stretched times put right (see `spokenWords`), worked out once per transcript. */
function spoken(words: readonly Word[]) {
  let fixed = spokenCache.get(words);
  if (!fixed) spokenCache.set(words, (fixed = spokenWords(words)));
  return fixed;
}

/** The quietest moment between two times (the last one, if several are equally quiet), or null without a loudness curve. */
function quietestIn(audio: Audio, fromMs: number, toMs: number): number | null {
  const { levels, bucketMs } = audio;
  if (!levels || !levels.length) return null;
  const bucket = (at: number) => Math.min(levels.length - 1, Math.max(0, Math.floor(at / bucketMs)));
  let best = bucket(fromMs);
  for (let i = best; i <= bucket(toMs); i++) if (levels[i] <= levels[best]) best = i;
  return Math.min(audio.durationMs, Math.round((best + 0.5) * bucketMs));
}

/**
 * Two seconds or more of sound between one word and the next: applause,
 * laughter, music. With a pause on both sides the cut goes from pause to
 * pause. Where the sound runs straight into speech (a speaker starting over
 * the end of the applause) there is no pause to find; the cut then starts at
 * the quietest moment around the end of the last word and ends at the
 * quietest moment in the second before the next one, which is where the
 * applause has died down furthest and the voice has not started yet.
 */
function longSounds(audio: Audio, words: readonly Word[]) {
  const found: { range: Range; cut: Range; clean: boolean }[] = [];
  if (!audio.levels) return found;
  const said = spoken(words);
  said.forEach((word, index) => {
    const from = word.e;
    const nextMs = index + 1 < said.length ? said[index + 1].s : audio.durationMs;
    if (nextMs - from < LONG_SOUND_MS) return;
    const loud = audio.bursts
      .map((burst) => ({ startMs: Math.max(burst.startMs, from), endMs: Math.min(burst.endMs, nextMs) }))
      .filter((part) => part.endMs > part.startMs);
    // A short piece right at the start is the end of the word itself, not part of the sound.
    if (loud.length > 1 && loud[0].startMs === from && loud[0].endMs - from < 600) loud.shift();
    // And a short piece right at the end is the next word starting: word times run late.
    if (loud.length > 1 && loud[loud.length - 1].endMs === nextMs && nextMs - loud[loud.length - 1].startMs < 600) loud.pop();
    const total = loud.reduce((sum, part) => sum + part.endMs - part.startMs, 0);
    if (!loud.length || total < LONG_SOUND_MS) return;
    const range = { startMs: loud[0].startMs, endMs: loud[loud.length - 1].endMs };
    const pauseBefore = range.startMs > from;
    const pauseAfter = range.endMs < nextMs;
    const cut = snapCut(audio, { startMs: range.startMs, endMs: nextMs });
    if (!pauseBefore) cut.startMs = quietestIn(audio, from - 250, from + 400) ?? from;
    if (!pauseAfter && index + 1 < said.length) cut.endMs = quietestIn(audio, nextMs - 1000, nextMs - 100) ?? nextMs;
    if (cut.endMs - cut.startMs >= LONG_SOUND_MS) found.push({ range, cut, clean: pauseBefore && pauseAfter });
  });
  return found;
}

/**
 * Everything a planner needs to know about the part of the source that is
 * still on the timeline. `minPauseMs` is the shortest silence listed.
 */
export function buildOutline(
  words: readonly Word[],
  audio: Audio,
  clips: readonly Clip[],
  shots: readonly number[] = [],
  minPauseMs = 500,
): Outline {
  const kept = (range: Range) => durationOf(sourceRangesToTimeline(clips, [range]));
  const entries: { atMs: number; item: OutlineItem }[] = [];
  const keptWords = new Set<number>();
  const said = spoken(words);
  words.forEach((word, index) => {
    if (sourceToTimeline(clips, wordMiddle(said[index])) === null) return;
    keptWords.add(index);
    // Listed where it was said, so that a word stretched back over applause comes after the applause.
    entries.push({ atMs: said[index].s, item: { type: "word", index, word: said[index] } });
  });
  const gaps: Outline["gaps"] = new Map();
  const addGap = (prefix: "P" | "S", kind: "pause" | "sound", range: Range, cut: Range, long = false) => {
    if (cut.endMs - cut.startMs < 100 || kept(cut) < 100) return;
    const id = `${prefix}${Array.from(gaps.keys()).filter((key) => key.startsWith(prefix)).length + 1}`;
    const item = { type: "gap" as const, id, kind, range, cut, ...(long ? { long } : {}) };
    gaps.set(id, item);
    entries.push({ atMs: range.startMs, item });
  };
  if (words.length) {
    const long = longSounds(audio, words);
    for (const sound of long) addGap("S", "sound", sound.range, sound.cut, true);
    for (const burst of wordlessBursts(audio, words)) {
      if (long.some((sound) => overlap(sound.range, burst) > 0)) continue;
      const next = audio.bursts[audio.bursts.indexOf(burst) + 1];
      addGap("S", "sound", burst, snapCut(audio, { startMs: burst.startMs, endMs: next ? next.startMs : audio.durationMs }));
    }
  }
  for (const q of audio.quiet) if (q.endMs - q.startMs >= minPauseMs) addGap("P", "pause", q, pauseCut(audio, q));
  for (const atMs of shots) if (sourceToTimeline(clips, atMs) !== null) entries.push({ atMs, item: { type: "shot", atMs } });
  entries.sort((a, b) => a.atMs - b.atMs);
  return { items: entries.map((entry) => entry.item), gaps, keptWords };
}

const seconds = (ms: number) => (ms / 1000).toFixed(1);

/** The outline as text for a language model. Every word carries its number. */
/**
 * The outline as the text a planner reads. `speakers` is the speaker of every word
 * (see shared/speakers.ts); when given, a line ends where the speaker changes and
 * every line says who is speaking.
 */
export function outlineText(outline: Outline, speakers?: ArrayLike<number> | null): string {
  const lines: string[] = [];
  let line: string[] = [];
  let lineStart = 0;
  let speaker = 0;
  let spoken = false;
  const flush = () => {
    // A line of pauses and sounds alone belongs to nobody.
    if (line.length) lines.push(`[${seconds(lineStart)}s] ${speaker && spoken ? `Speaker ${speaker}: ` : ""}${line.join(" ")}`);
    line = [];
    spoken = false;
  };
  for (const item of outline.items) {
    if (speakers && item.type === "word" && speakers[item.index] !== speaker) {
      flush();
      speaker = speakers[item.index];
    }
    if (!line.length) lineStart = item.type === "word" ? item.word.s : item.type === "gap" ? item.range.startMs : item.atMs;
    if (item.type === "word") {
      line.push(`${item.index}:${item.word.t}`);
      spoken = true;
      if (/[.?!]["')]?$/.test(item.word.t) || line.length >= 40) flush();
    } else if (item.type === "gap") {
      line.push(`[${item.long ? "long sound" : item.kind} ${item.id} ${seconds(item.range.endMs - item.range.startMs)}s]`);
    } else line.push("[shot]");
  }
  flush();
  return lines.join("\n");
}

// ---- turning answers into cuts

function finishCuts(cuts: PlanCut[], clips: readonly Clip[]): PlanCut[] {
  const sorted = cuts.filter((cut) => cut.endMs - cut.startMs >= 50).sort((a, b) => a.startMs - b.startMs);
  const merged: PlanCut[] = [];
  for (const cut of sorted) {
    const last = merged[merged.length - 1];
    if (last && cut.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, cut.endMs);
      if (cut.kind === "words" && last.kind !== "words") Object.assign(last, { kind: cut.kind, text: cut.text, reason: cut.reason });
    } else merged.push({ ...cut });
  }
  // Leave out anything that is already off the timeline.
  return merged
    .filter((cut) => durationOf(sourceRangesToTimeline(clips, [cut])) >= 50)
    .map((cut, index) => ({ ...cut, id: `k${index + 1}` }));
}

/** Kept material shorter than this between two cuts is a leftover, not a choice. */
const FRAGMENT_MS = 1000;
/**
 * A model sometimes leaves a word or two standing between the passage it
 * removed and the next cut (or the end), which plays as a stray fragment.
 * Such a leftover goes with the words cut next to it. Plans that only
 * shorten pauses are left alone: there a short "Yes." between two pauses is
 * meant to stay.
 */
function absorbFragments(cuts: PlanCut[], clips: readonly Clip[], sourceDurationMs: number): PlanCut[] {
  const kept = (startMs: number, endMs: number) => (endMs > startMs ? durationOf(sourceRangesToTimeline(clips, [{ startMs, endMs }])) : 0);
  const fragment = (ms: number) => ms > 0 && ms < FRAGMENT_MS;
  const out: PlanCut[] = [];
  for (const cut of cuts) {
    const last = out[out.length - 1];
    if (last && (last.kind === "words" || cut.kind === "words") && fragment(kept(last.endMs, cut.startMs))) {
      last.endMs = cut.endMs;
      if (cut.kind === "words" && last.kind !== "words") Object.assign(last, { kind: cut.kind, text: cut.text, reason: cut.reason });
    } else out.push({ ...cut });
  }
  const first = out[0];
  const last = out[out.length - 1];
  if (first?.kind === "words" && fragment(kept(0, first.startMs))) first.startMs = 0;
  if (last?.kind === "words" && fragment(kept(last.endMs, sourceDurationMs))) last.endMs = sourceDurationMs;
  return out.map((cut, index) => ({ ...cut, id: `k${index + 1}` }));
}

const snippet = (words: readonly Word[], from: number, to: number) => {
  const text = words.slice(from, to + 1).map((word) => word.t).join(" ");
  return text.length > 140 ? `${text.slice(0, 90)} … ${text.slice(-40)}` : text;
};

/**
 * Check a model's answer against the outline it was given and turn it into
 * cuts. Throws PlanError if it refers to anything that does not exist.
 */
export function resolveModelPlan(
  answer: ModelPlan,
  words: readonly Word[],
  outline: Outline,
  audio: Audio,
  clips: readonly Clip[],
): PlanCut[] {
  const cuts: PlanCut[] = [];
  for (const cut of answer.cuts) {
    if ("gap" in cut) {
      const gap = outline.gaps.get(cut.gap);
      if (!gap) throw new PlanError(`The plan refers to ${cut.gap}, which is not in the transcript.`);
      cuts.push({ id: "", kind: gap.kind, reason: cut.reason, text: gap.kind === "pause" ? "Pause" : gap.long ? "Applause or another long sound without words" : "Sound without words", ...gap.cut });
      continue;
    }
    if (cut.from > cut.to || !outline.keptWords.has(cut.from) || !outline.keptWords.has(cut.to))
      throw new PlanError(`The plan refers to words ${cut.from} to ${cut.to}, which are not in the transcript.`);
    cuts.push({ id: "", kind: "words", reason: cut.reason, text: snippet(words, cut.from, cut.to), ...wordsCut(words, audio, cut.from, cut.to) });
  }
  // Applause answers the sentence before it. When the words right after it are removed, it would
  // be left hanging at the end of a clip, so it goes with them.
  for (const gap of Array.from(outline.gaps.values())) {
    if (!gap.long) continue;
    const follows = cuts.some((cut) => cut.kind === "words" && cut.startMs >= gap.cut.startMs && cut.startMs <= gap.cut.endMs + HANGING_MS);
    if (follows) cuts.push({ id: "", kind: "sound", reason: "The words after it are removed", text: "Applause or another long sound without words", ...gap.cut });
  }
  return absorbFragments(finishCuts(cuts, clips), clips, audio.durationMs);
}

/** Shortest B-roll the planner places; anything shorter is a flash. */
const MIN_PLACEMENT_MS = 1500;

/**
 * Check the B-roll part of a model's answer and turn it into placements.
 * Throws PlanError if it names a clip or words that do not exist, or puts two
 * clips over the same words. A placement is cut to the length of its clip;
 * one that falls on removed parts or on B-roll already there is left out.
 */
export function resolvePlacements(
  answer: ModelPlan,
  words: readonly Word[],
  outline: Outline,
  library: readonly BrollClip[],
  clips: readonly Clip[],
  cuts: readonly Range[],
  taken: readonly Range[],
  sourceDurationMs: number,
): { placements: PlanPlacement[]; skipped: number } {
  const said = spoken(words);
  const placements: PlanPlacement[] = [];
  let skipped = 0;
  for (const wanted of answer.placements ?? []) {
    const clip = library.find((entry) => entry.ref === wanted.clip);
    if (!clip) throw new PlanError(`The plan uses B-roll clip ${wanted.clip}, which is not in the list.`);
    if (wanted.from > wanted.to || !outline.keptWords.has(wanted.from) || !outline.keptWords.has(wanted.to))
      throw new PlanError(`The plan puts B-roll over words ${wanted.from} to ${wanted.to}, which are not in the transcript.`);
    const startMs = said[wanted.from].s;
    const endMs = Math.min(Math.max(said[wanted.to].e, startMs + MIN_PLACEMENT_MS), startMs + clip.durationMs, sourceDurationMs);
    const span = { startMs, endMs };
    // How much of it would be seen once the cuts are made.
    const removed = cuts.map((cut) => ({ startMs: Math.max(cut.startMs, startMs), endMs: Math.min(cut.endMs, endMs) })).filter((cut) => cut.endMs > cut.startMs);
    const seenMs = durationOf(sourceRangesToTimeline(clips, [span])) - durationOf(sourceRangesToTimeline(clips, removed));
    if (seenMs < MIN_OVERLAY_MS || taken.some((other) => overlap(other, span) > 0)) {
      skipped++;
      continue;
    }
    if (placements.some((other) => overlap(other, span) > 0)) throw new PlanError("The plan puts two B-roll clips over the same words.");
    placements.push({ id: "", assetId: clip.assetId, name: clip.name, reason: wanted.reason, text: snippet(words, wanted.from, wanted.to), ...span });
  }
  return { placements: placements.sort((a, b) => a.startMs - b.startMs).map((placement, index) => ({ ...placement, id: `b${index + 1}` })), skipped };
}

/** The kept words that B-roll already covers, as runs of word numbers, for the model to stay clear of. */
export function coveredWords(words: readonly Word[], outline: Outline, taken: readonly Range[]): [number, number][] {
  const runs: [number, number][] = [];
  spoken(words).forEach((word, index) => {
    if (!outline.keptWords.has(index) || !taken.some((span) => overlap(span, { startMs: word.s, endMs: word.e }) > 0)) return;
    const last = runs[runs.length - 1];
    last && last[1] === index - 1 ? (last[1] = index) : runs.push([index, index]);
  });
  return runs;
}

/** A removed passage that starts this soon after a long sound takes the sound with it. */
const HANGING_MS = 1000;
/** How late the reported start of a word can be. */
const LATE_WORD_MS = 800;
/** The last pause of 150 ms or more that ends after `afterMs` and at most LATE_WORD_MS before `beforeMs`. */
function pauseBetween(audio: Audio, afterMs: number, beforeMs: number) {
  let found: Range | undefined;
  for (const q of audio.quiet) {
    if (q.endMs > beforeMs) break;
    if (q.startMs > afterMs && beforeMs - q.endMs <= LATE_WORD_MS && q.endMs - q.startMs >= 150) found = q;
  }
  return found;
}

/** Source span that removes words `from`..`to`, edges moved into pauses. */
export function wordsCut(allWords: readonly Word[], audio: Audio, from: number, to: number): Range {
  // A word stretched over applause is reported seconds before it is said; cut by the corrected times.
  const words = spoken(allWords);
  const next = words[to + 1];
  if (next) {
    const cut = snapCut(audio, { startMs: words[from].s, endMs: Math.max(next.s, words[to].e) });
    // Word times can run later than the snapping reaches. A pause between the last word removed and
    // the next one is where that next word really starts, so the cut must end inside it.
    const pause = pauseBetween(audio, words[to].s, next.s);
    if (pause && cut.endMs > pause.endMs) cut.endMs = Math.max(pause.endMs - KEEP_AFTER_MS, pause.startMs, cut.startMs + 1);
    // The start of a word that was stretched back over applause is an estimate. Without a pause
    // to go by, the quietest moment in the second before it is where the word has not begun yet.
    const settle = (ms: number, index: number) => {
      if (words[index].s === allWords[index].s || audio.quiet.some((q) => q.startMs <= ms && ms <= q.endMs)) return ms;
      return quietestIn(audio, words[index].s - 1000, words[index].s - 100) ?? ms;
    };
    const startMs = settle(cut.startMs, from);
    const endMs = settle(cut.endMs, to + 1);
    if (endMs > startMs) Object.assign(cut, { startMs, endMs });
    // When the very first words go, the lead-in before them has nothing left to lead into.
    return from === 0 && words[0].s <= LEAD_IN_MS ? { ...cut, startMs: 0 } : cut;
  }
  // Nothing is said after these words: cut up to the silence that follows them.
  const start = snapCut(audio, { startMs: words[from].s, endMs: audio.durationMs }).startMs;
  return { startMs: start, endMs: Math.max(endAfterSpeech(audio, words[to].e), start + 1) };
}

/**
 * Source span that removes exactly the words `from`..`to`, for deleting words
 * by hand. Each edge moves into the pause between the word that goes and its
 * neighbour that stays, or failing that to the quietest moment between them,
 * but never past the middle of either word. So the words struck through in
 * the transcript are always the ones that were selected, which `wordsCut`
 * (made for whole passages) does not promise for single words.
 */
export function selectionCut(allWords: readonly Word[], audio: Audio, from: number, to: number): Range {
  const words = spoken(allWords);
  const { levels, bucketMs } = audio;
  const level = (ms: number) => (levels && levels.length ? levels[Math.min(levels.length - 1, Math.max(0, Math.floor(ms / bucketMs)))] : 0);
  /** The place to cut between a word and the next: `lo`..`hi` are their middles, `at` is where the times say the second word starts. */
  const between = (lo: number, hi: number, at: number, side: "start" | "end") => {
    const clamp = (ms: number) => Math.min(hi, Math.max(lo, ms));
    const nominal = clamp(at);
    let pause: Range | undefined;
    for (const q of audio.quiet) {
      if (q.startMs > Math.min(hi, nominal + SNAP_MS / 2)) break;
      if (q.endMs >= lo && (!pause || Math.abs(q.endMs - nominal) <= Math.abs(pause.endMs - nominal))) pause = q;
    }
    if (pause) return clamp(side === "start" ? Math.min(pause.startMs + KEEP_BEFORE_MS, pause.endMs) : Math.max(pause.endMs - KEEP_AFTER_MS, pause.startMs));
    const quietest = quietestIn(audio, Math.max(lo, nominal - DIP_BACK_MS), Math.min(hi, nominal + DIP_FORWARD_MS));
    if (quietest === null || level(nominal) - level(quietest) < (DIP_DB / -LEVEL_FLOOR_DB) * 255) return nominal;
    return clamp(quietest);
  };
  const first = words[from];
  const last = words[to];
  const previous = words[from - 1];
  const next = words[to + 1];
  let startMs: number;
  if (!previous) startMs = first.s <= LEAD_IN_MS ? 0 : between(0, wordMiddle(first), first.s, "start");
  else startMs = between(wordMiddle(previous) + 1, wordMiddle(first), first.s, "start");
  const endMs = next
    ? between(wordMiddle(last) + 1, wordMiddle(next), Math.max(next.s, last.e), "end")
    : endAfterSpeech(audio, last.e);
  return { startMs, endMs: Math.max(endMs, startMs + 1) };
}

// ---- quick actions: plans that need no model

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "um", "uh" and similar: as words where the transcript has them, and as sounds no word accounts for. */
export function fillerPlan(words: readonly Word[], audio: Audio, clips: readonly Clip[]): EditPlan {
  const outline = buildOutline(words, audio, clips);
  const cuts: PlanCut[] = [];
  for (const gap of Array.from(outline.gaps.values()))
    if (gap.kind === "sound" && !gap.long) cuts.push({ id: "", kind: "sound", reason: "No word in the transcript matches this sound", text: "Sound without words", ...gap.cut });
  words.forEach((word, index) => {
    if (outline.keptWords.has(index) && FILLER_WORD.test(bare(word.t)))
      cuts.push({ id: "", kind: "words", reason: "Filler word", text: word.t, ...wordsCut(words, audio, index, index) });
  });
  const done = finishCuts(cuts, clips);
  return {
    source: "quick",
    cuts: done,
    summary: done.length
      ? `Found ${plural(done.length, "possible filler")}. Listen before applying: a breath or a laugh looks the same as an "um".`
      : "No filler sounds were found between the words.",
    label: `Removed ${plural(done.length, "filler sound")}`,
  };
}

/** Shorten every pause longer than `longerThanMs` to about KEPT_PAUSE_MS. */
export function pausePlan(audio: Audio, clips: readonly Clip[], longerThanMs = 600): EditPlan {
  const cuts = finishCuts(
    audio.quiet
      .filter((q) => q.endMs - q.startMs > longerThanMs)
      .map((q) => ({ id: "", kind: "pause" as const, reason: `Pause of ${seconds(q.endMs - q.startMs)} s`, text: "Pause", ...pauseCut(audio, q) })),
    clips,
  );
  return {
    source: "quick",
    cuts,
    summary: cuts.length
      ? `Found ${plural(cuts.length, "pause")} longer than ${seconds(longerThanMs)} s. Each is shortened to about ${seconds(KEPT_PAUSE_MS)} s.`
      : `No pause is longer than ${seconds(longerThanMs)} s.`,
    label: `Tightened ${plural(cuts.length, "pause")}`,
  };
}

/** Applause, laughter and other sounds of two seconds or more between sentences. */
export function soundPlan(words: readonly Word[], audio: Audio, clips: readonly Clip[]): EditPlan {
  const cuts = finishCuts(
    Array.from(buildOutline(words, audio, clips).gaps.values())
      .filter((gap) => gap.long)
      .map((gap) => ({
        id: "", kind: "sound" as const, text: "Applause or another long sound without words", ...gap.cut,
        reason: `${seconds(gap.range.endMs - gap.range.startMs)} s of sound with nothing said`,
      })),
    clips,
  );
  return {
    source: "quick",
    cuts,
    summary: cuts.length
      ? `Found ${plural(cuts.length, "stretch", "stretches")} of applause, laughter or other sound between sentences. Listen to the joins before applying: where a speaker starts over the applause, a little of it stays.`
      : "No applause or other long sound was found between the sentences.",
    label: `Removed ${plural(cuts.length, "long sound")}`,
  };
}

/** The operations that put the chosen placements on the timeline. */
export const placementOperations = (placements: readonly PlanPlacement[]): Operation[] =>
  placements.map(({ assetId, startMs, endMs }) => ({ type: "add_overlay", assetId, startMs, endMs, offsetMs: 0 }));

/** The one operation that applies the chosen cuts, or null if nothing is left to cut. */
export function planOperation(clips: readonly Clip[], cuts: readonly Range[]): Operation | null {
  const ranges = sourceRangesToTimeline(clips, [...cuts].sort((a, b) => a.startMs - b.startMs));
  return ranges.length ? { type: "remove_ranges", ranges } : null;
}
