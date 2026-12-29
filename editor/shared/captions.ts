// Captions made from the transcript and retimed to the edited timeline.
// Used for the live preview, for the SRT and VTT downloads and for the
// captions burned into an export, so all three always agree.
import { spokenWords, wordMiddle, type Word } from "./schema";
import { clipOffsets, type CaptionStyle, type Range } from "./timeline";

/** One caption on screen, in timeline (or output) time. */
export type Cue = { startMs: number; endMs: number; text: string };

const MAX_CHARS = 42;
const MAX_CUE_MS = 6000;
/** A pause this long between two words starts a new caption. */
const BREAK_PAUSE_MS = 700;
/** How long a caption stays after its last word, if nothing follows. */
const HOLD_MS = 400;
const MIN_CUE_MS = 800;
const SENTENCE_END = /[.?!]["')\]]?$/;
/** "Mr." and initials end in a full stop without ending a sentence. */
const ABBREVIATION = /^(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|no|gen|col|lt|sgt|[a-z])\.$/i;
const endsSentence = (text: string) => SENTENCE_END.test(text) && !ABBREVIATION.test(text);

/**
 * Where each clip starts in the exported file. The renderer cuts every clip
 * to a whole number of frames, so these differ from `clipOffsets` by up to
 * half a frame per clip.
 */
export function outputOffsets(clips: readonly Range[], fpsNum: number, fpsDen: number): number[] {
  const offsets = [0];
  let frames = 0;
  for (const clip of clips) {
    frames += Math.max(1, Math.round((((clip.endMs - clip.startMs) / 1000) * fpsNum) / fpsDen));
    offsets.push(Math.round((frames * fpsDen * 1000) / fpsNum));
  }
  return offsets;
}

/**
 * Captions for the words that are still on the timeline. A caption never
 * runs across a cut. `offsets` says where each clip starts (and where the
 * last one ends); by default that is the timeline itself.
 */
export function buildCaptions(words: readonly Word[], clips: readonly Range[], offsets: readonly number[] = clipOffsets(clips)): Cue[] {
  const cues: Cue[] = [];
  const spoken = spokenWords(words);
  // Words come in the order they were said, so the ones inside a clip are found by halving
  // instead of reading every word for every clip (a thousand clips times twenty thousand words).
  const middles = spoken.map(wordMiddle);
  const inOrder = middles.every((middle, i) => i === 0 || middle >= middles[i - 1]);
  const firstFrom = (ms: number) => {
    if (!inOrder) return 0;
    let low = 0;
    let high = middles.length;
    while (low < high) {
      const half = (low + high) >> 1;
      if (middles[half] < ms) low = half + 1;
      else high = half;
    }
    return low;
  };
  clips.forEach((clip, index) => {
    const from = offsets[index];
    const length = offsets[index + 1] - from;
    const at = (sourceMs: number) => from + Math.min(Math.max(sourceMs - clip.startMs, 0), length);
    const first = cues.length;
    // Phrases first: speech between two pauses or up to the end of a sentence.
    type Piece = { startMs: number; endMs: number; text: string };
    const phrases: Piece[][] = [];
    let phrase: Piece[] = [];
    for (let w = firstFrom(clip.startMs); w < spoken.length; w++) {
      const word = spoken[w];
      const middle = middles[w];
      if (inOrder && middle >= clip.endMs) break;
      if (middle < clip.startMs || middle >= clip.endMs) continue;
      const text = word.t.trim();
      if (!text) continue;
      const startMs = at(word.s);
      const last = phrase[phrase.length - 1];
      if (last && (startMs - last.endMs > BREAK_PAUSE_MS || endsSentence(last.text))) {
        phrases.push(phrase);
        phrase = [];
      }
      phrase.push({ startMs, endMs: Math.max(at(word.e), startMs), text });
    }
    if (phrase.length) phrases.push(phrase);
    // A phrase too long for one caption is divided into even parts, at a comma
    // where there is one, so no caption is left with a single stray word.
    for (const pieces of phrases) {
      const chars = pieces.reduce((n, piece) => n + piece.text.length + 1, -1);
      const parts = Math.max(Math.ceil(chars / MAX_CHARS), Math.ceil((pieces[pieces.length - 1].endMs - pieces[0].startMs) / MAX_CUE_MS));
      const target = chars / parts;
      let open: Piece | null = null;
      const close = () => {
        if (open) cues.push(open);
        open = null;
      };
      pieces.forEach((piece, i) => {
        if (open) {
          const length = open.text.length + 1 + piece.text.length;
          const rest = pieces.slice(i).reduce((n, p) => n + p.text.length + 1, -1);
          const full = length > MAX_CHARS || piece.endMs - open.startMs > MAX_CUE_MS;
          // Past the even share, or at a comma close to it, as long as what follows is not a stray word.
          const even = open.text.length >= target || (/[,;:]$/.test(open.text) && open.text.length >= target * 0.6);
          if (full || (even && rest >= Math.min(12, target * 0.5))) close();
        }
        if (open) open = { startMs: open.startMs, endMs: Math.max(open.endMs, piece.endMs), text: `${open.text} ${piece.text}` };
        else open = { ...piece };
      });
      close();
    }
    // Let each caption stay a moment, but never into the next one or past the cut.
    for (let i = first; i < cues.length; i++) {
      const limit = i + 1 < cues.length ? cues[i + 1].startMs : from + length;
      const wanted = Math.max(cues[i].endMs + HOLD_MS, cues[i].startMs + MIN_CUE_MS);
      cues[i].endMs = Math.max(cues[i].startMs, Math.min(wanted, limit));
    }
  });
  return cues.filter((cue) => cue.endMs - cue.startMs >= 50);
}

/** The caption on screen at `ms`, if any. Cues are sorted and do not overlap. */
export function cueAt(cues: readonly Cue[], ms: number): Cue | undefined {
  let low = 0;
  let high = cues.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (ms < cues[middle].startMs) high = middle - 1;
    else if (ms >= cues[middle].endMs) low = middle + 1;
    else return cues[middle];
  }
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");
function clock(ms: number, separator: string) {
  const t = Math.max(0, Math.round(ms));
  return `${pad(Math.floor(t / 3600000))}:${pad(Math.floor(t / 60000) % 60)}:${pad(Math.floor(t / 1000) % 60)}${separator}${pad(t % 1000, 3)}`;
}

export const toSrt = (cues: readonly Cue[]) =>
  cues.map((cue, i) => `${i + 1}\n${clock(cue.startMs, ",")} --> ${clock(cue.endMs, ",")}\n${cue.text}\n`).join("\n");

export const toVtt = (cues: readonly Cue[]) =>
  `WEBVTT\n\n${cues.map((cue) => `${clock(cue.startMs, ".")} --> ${clock(cue.endMs, ".")}\n${cue.text.replace(/-->/g, "→")}\n`).join("\n")}`;

/** Caption height as a share of the picture height. The preview uses the same numbers. */
export const CAPTION_SIZE: Record<CaptionStyle["size"], number> = { small: 0.045, medium: 0.06, large: 0.08 };
/** Distance from the edge of the picture, as a share of its height. */
export const CAPTION_MARGIN = 0.06;

/** An ASS subtitle file for FFmpeg to burn in: white text on a dark box. */
export function toAss(cues: readonly Cue[], style: CaptionStyle, width: number, height: number): string {
  const size = Math.max(10, Math.round(height * CAPTION_SIZE[style.size]));
  const time = (ms: number) => {
    const t = Math.max(0, Math.round(ms / 10));
    return `${Math.floor(t / 360000)}:${pad(Math.floor(t / 6000) % 60)}:${pad(Math.floor(t / 100) % 60)}.${pad(t % 100)}`;
  };
  const clean = (text: string) => text.replace(/[{}\\]/g, "").replace(/\s+/g, " ");
  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${width}`,
    `PlayResY: ${height}`,
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    // BorderStyle 3 draws a box behind the text in the outline colour (60% black).
    `Style: Default,Arial,${size},&H00FFFFFF,&H00FFFFFF,&H66000000,&H66000000,0,0,0,0,100,100,0,0,3,${Math.max(2, Math.round(size * 0.22))},0,${style.position === "top" ? 8 : 2},${Math.round(width * 0.05)},${Math.round(width * 0.05)},${Math.round(height * CAPTION_MARGIN)},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...cues.map((cue) => `Dialogue: 0,${time(cue.startMs)},${time(cue.endMs)},Default,,0,0,0,,${clean(cue.text)}`),
    "",
  ].join("\n");
}
