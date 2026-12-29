// Who is speaking. The transcript is cut into phrases at sentence ends and
// pauses, a voice model turns the sound of each phrase into a "voice print"
// (a vector that is similar for the same voice), and the phrases are grouped
// by how alike their voice prints are. Everything here is plain arithmetic,
// shared by the server (which runs the model) and the tests.
import type { Word } from "./schema";

/** Words `from`..`to` (both included) spoken by one voice. Speakers are numbered from 1 in order of first appearance. */
export type SpeakerSpan = { from: number; to: number; speaker: number };
export type SpeakersData = {
  /** How many voices were told apart. 0 when there is no speech, 1 when everything sounds like one voice. */
  count: number;
  /** In order, covering every word of the transcript exactly once. */
  spans: SpeakerSpan[];
};
export type Phrase = { from: number; to: number; startMs: number; endMs: number };

/** A pause this long between two words ends a phrase, as a sentence end does. */
const PHRASE_GAP_MS = 300;
/** A phrase longer than this is cut at its longest inner pause, so a change of voice inside it is not averaged away. */
const MAX_PHRASE_MS = 12000;
/** Shorter phrases do not carry enough of a voice to compare. They take the speaker of the phrase next to them. */
export const MIN_VOICE_MS = 1500;
/**
 * Two groups of phrases whose voice prints are at least this alike (cosine similarity) are one speaker.
 * Measured with `onnx-community/wespeaker-voxceleb-resnet34-LM`: groups of one voice score 0.39 or more,
 * groups of different voices 0.23 or less. Another voice model needs another number here.
 */
export const SAME_VOICE = 0.3;
/** A voice heard for less than this in total is not a speaker of its own. */
const MIN_SPEAKER_MS = 3000;
const MAX_SPEAKERS = 8;

/** The transcript as phrases: runs of words up to a sentence end or a pause. */
export function speakerPhrases(words: readonly Word[]): Phrase[] {
  const phrases: Phrase[] = [];
  let from = 0;
  for (let i = 0; i < words.length; i++) {
    const next = words[i + 1];
    if (next && !/[.?!]["')]?$/.test(words[i].t) && next.s - words[i].e < PHRASE_GAP_MS) continue;
    split(words, from, i, phrases);
    from = i + 1;
  }
  return phrases;
}

function split(words: readonly Word[], from: number, to: number, out: Phrase[]) {
  const startMs = words[from].s;
  const endMs = Math.max(words[to].e, startMs);
  if (endMs - startMs > MAX_PHRASE_MS && to > from) {
    // Cut at the longest gap between words that leaves both halves long enough to compare.
    let at = -1;
    let widest = -1;
    for (let i = from; i < to; i++) {
      const gap = words[i + 1].s - words[i].e;
      if (words[i].e - startMs >= MIN_VOICE_MS && endMs - words[i + 1].s >= MIN_VOICE_MS && gap > widest) {
        widest = gap;
        at = i;
      }
    }
    if (at >= 0) {
      split(words, from, at, out);
      split(words, at + 1, to, out);
      return;
    }
  }
  out.push({ from, to, startMs, endMs });
}

const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
};
function unit(vector: ArrayLike<number>): Float64Array {
  const length = Math.sqrt(dot(vector, vector)) || 1;
  return Float64Array.from(vector, (value) => value / length);
}

/**
 * Group phrases by voice. `prints[i]` is the voice print of `phrases[i]`, or null where the phrase
 * was too short to make one. Returns the speaker of each phrase, numbered from 1 by first appearance.
 */
export function groupVoices(phrases: readonly Phrase[], prints: readonly (ArrayLike<number> | null)[]): { count: number; speakers: number[] } {
  if (!phrases.length) return { count: 0, speakers: [] };
  type Group = { members: number[]; sum: Float64Array; ms: number };
  // Longer phrases say more about a voice, so they count for more in their group.
  const weighed = new Map<number, Float64Array>();
  const groupOf = (members: number[]): Group => {
    const sum = new Float64Array(weighed.get(members[0])!.length);
    let ms = 0;
    for (const i of members) {
      weighed.get(i)!.forEach((value, k) => (sum[k] += value));
      ms += phrases[i].endMs - phrases[i].startMs;
    }
    return { members, sum, ms };
  };
  let groups: Group[] = [];
  phrases.forEach((phrase, i) => {
    const print = prints[i];
    const ms = phrase.endMs - phrase.startMs;
    if (!print || ms < MIN_VOICE_MS) return;
    weighed.set(i, unit(print).map((value) => value * ms));
    groups.push(groupOf([i]));
  });
  const alike = (a: Group, b: Group) => dot(a.sum, b.sum) / Math.sqrt(dot(a.sum, a.sum) * dot(b.sum, b.sum) || 1);
  const join = (into: Group, other: Group) => {
    into.members.push(...other.members);
    into.sum = into.sum.map((value, k) => value + other.sum[k]);
    into.ms += other.ms;
  };
  // Join the two most alike groups until none are alike enough. The scores are kept in a
  // table, so that after a join only the row of the joined group is worked out again.
  const size = groups.length;
  const slots: (Group | null)[] = [...groups];
  const scores = new Float64Array(size * size);
  for (let i = 0; i < size; i++) for (let j = i + 1; j < size; j++) scores[i * size + j] = alike(groups[i], groups[j]);
  for (let live = size; live > 1; live--) {
    let a = -1;
    let b = -1;
    for (let i = 0; i < size; i++) {
      if (!slots[i]) continue;
      for (let j = i + 1; j < size; j++) if (slots[j] && (a < 0 || scores[i * size + j] > scores[a * size + b])) [a, b] = [i, j];
    }
    if (scores[a * size + b] < SAME_VOICE && live <= MAX_SPEAKERS) break;
    join(slots[a]!, slots[b]!);
    slots[b] = null;
    for (let k = 0; k < size; k++) if (slots[k] && k !== a) scores[Math.min(a, k) * size + Math.max(a, k)] = alike(slots[a]!, slots[k]!);
  }
  groups = slots.filter((group): group is Group => !!group);
  // Joining is greedy, so a phrase can end up in a group it joined early by chance.
  // Now that the groups are known, give every phrase to the group it is most like.
  for (let pass = 0; pass < 3 && groups.length > 1; pass++) {
    const members: number[][] = groups.map(() => []);
    let moved = false;
    groups.forEach((group, g) =>
      group.members.forEach((i) => {
        const print = weighed.get(i)!;
        const scores = groups.map((other) => dot(print, other.sum) / Math.sqrt(dot(other.sum, other.sum) || 1));
        const best = scores.indexOf(Math.max(...scores));
        members[best].push(i);
        if (best !== g) moved = true;
      }),
    );
    if (!moved) break;
    groups = members.filter((list) => list.length).map(groupOf);
  }
  // A voice heard only for a moment is more likely a cough, a shout or a bad recording than a new speaker.
  for (;;) {
    const brief = groups.find((group) => group.ms < MIN_SPEAKER_MS);
    if (!brief || groups.length === 1) break;
    const others = groups.filter((group) => group !== brief);
    const nearest = others.reduce((best, group) => (alike(group, brief) > alike(best, brief) ? group : best));
    join(nearest, brief);
    groups = others;
  }

  const speakers = new Array<number>(phrases.length).fill(0);
  groups.forEach((group, index) => group.members.forEach((i) => (speakers[i] = index + 1)));
  const known = speakers.map((speaker, i) => (speaker ? i : -1)).filter((i) => i >= 0);
  if (!known.length) return { count: 1, speakers: speakers.fill(1) };
  // A short phrase belongs to the speaker just before it or just after it. Its own voice print
  // decides which if it has one; otherwise the shorter pause does.
  phrases.forEach((phrase, i) => {
    if (speakers[i]) return;
    const before = known.filter((k) => k < i).pop();
    const after = known.find((k) => k > i);
    if (before === undefined || after === undefined || speakers[before] === speakers[after]) {
      speakers[i] = speakers[(before ?? after)!];
      return;
    }
    const print = prints[i];
    const score = (k: number) => {
      const group = groups[speakers[k] - 1];
      return print ? dot(unit(print), group.sum) / Math.sqrt(dot(group.sum, group.sum) || 1) : -Math.abs(phrases[k].startMs < phrase.startMs ? phrase.startMs - phrases[k].endMs : phrases[k].startMs - phrase.endMs);
    };
    speakers[i] = speakers[score(after) > score(before) ? after : before];
  });
  // Number the speakers in the order they first speak.
  const order = new Map<number, number>();
  for (const speaker of speakers) if (!order.has(speaker)) order.set(speaker, order.size + 1);
  return { count: order.size, speakers: speakers.map((speaker) => order.get(speaker)!) };
}

/** Phrases and their speakers as spans of words, neighbours of one speaker joined. */
export function speakerSpans(phrases: readonly Phrase[], speakers: readonly number[]): SpeakerSpan[] {
  const spans: SpeakerSpan[] = [];
  phrases.forEach((phrase, i) => {
    const last = spans[spans.length - 1];
    if (last && last.speaker === speakers[i]) last.to = phrase.to;
    else spans.push({ from: phrase.from, to: phrase.to, speaker: speakers[i] });
  });
  return spans;
}

/** The speaker of every word, or null when the speakers do not match this transcript (for example an older index). */
export function speakerOfWords(data: SpeakersData | null | undefined, wordCount: number): Uint8Array | null {
  if (!data || data.count < 2 || !data.spans.length || data.spans[data.spans.length - 1].to !== wordCount - 1) return null;
  const speakers = new Uint8Array(wordCount);
  for (const span of data.spans) speakers.fill(span.speaker, span.from, span.to + 1);
  return speakers;
}
