// Shapes shared by the browser and the server.
import { z } from "zod";
import { audioCleanupSchema, captionStyleSchema, musicSchema, overlaySchema, rangeSchema, type TimelineState, type TimelineWire } from "./timeline";

export type IndexKind = "levels" | "transcript" | "scenes" | "speakers";
export type IndexStatus = {
  status: "pending" | "running" | "ready" | "failed" | "skipped";
  /** 0 to 1. */
  progress: number;
  /** Goes up whenever more data is available, so the browser knows to refetch. */
  version: number;
  /** What the indexer is doing right now, in plain words. */
  note?: string;
  error?: string;
};

export type MediaInfo = {
  id: string;
  name: string;
  sizeBytes: number;
  durationMs: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  sample: boolean;
  index: Record<IndexKind, IndexStatus>;
};

/** One loudness byte per bucket, base64 (see LEVEL_FLOOR_DB). */
export type LevelsData = { bucketMs: number; levels: string };
/** A spoken word: text, start and end in source milliseconds. */
export type Word = { t: string; s: number; e: number };
export type TranscriptData = { words: Word[] };
/**
 * The moment that decides whether a word is on the timeline. The speech model
 * often stretches the last word before applause or a pause over all of it, so
 * the reported middle can lie seconds after the word was said; this uses the
 * middle of the time the word can really have taken.
 */
export const wordMiddle = (word: Word) => Math.round(word.s + Math.min(word.e - word.s, 150 + 60 * letters(word)) / 2);
const letters = (word: Word) => word.t.replace(/[^A-Za-z0-9\u00C0-\uFFFF]/g, "").length;

/**
 * The words with impossible lengths put right. A word next to applause or a
 * long pause is often reported as lasting all of it. If such a word runs
 * straight into the next one it was said at the end of that time, otherwise
 * at the start.
 */
export function spokenWords(words: readonly Word[]): Word[] {
  // Asked for on every edit by the captions and the transcript. Worked out once per
  // transcript: neither the transcript nor the answer is ever changed in place.
  let spoken = spokenCache.get(words);
  if (!spoken) spokenCache.set(words, (spoken = correctLengths(words)));
  return spoken;
}
const spokenCache = new WeakMap<readonly Word[], Word[]>();
function correctLengths(words: readonly Word[]): Word[] {
  return words.map((word, i) => {
    const longest = 400 + 120 * letters(word);
    if (word.e - word.s <= longest) return word;
    const previous = words[i - 1];
    const next = words[i + 1];
    const joinsNext = !!next && next.s - word.e < 150;
    const joinsPrevious = !!previous && word.s - previous.e < 150;
    return joinsNext && !joinsPrevious ? { ...word, s: word.e - (150 + 60 * letters(word)) } : { ...word, e: word.s + longest };
  });
}
/** Source times at which a new shot starts. */
export type ScenesData = { cuts: number[] };

export type ProjectSummary = {
  id: string;
  name: string;
  mediaId: string;
  /** Length of the edited timeline. */
  durationMs: number;
  sourceDurationMs: number;
  editCount: number;
  createdAt: number;
  updatedAt: number;
};
/** An extra file in a project's library: music now, B-roll clips later. */
export const assetKindSchema = z.enum(["music", "broll"]);
export type AssetKind = z.infer<typeof assetKindSchema>;
export type AssetInfo = {
  id: string;
  kind: AssetKind;
  name: string;
  sizeBytes: number;
  durationMs: number;
  /** Loudness of the whole file in LUFS, measured when it was added. 0 for B-roll, whose sound is not used. */
  loudnessLufs: number;
  /** Picture size of a B-roll clip; 0 for music. */
  width: number;
  height: number;
  /** What a B-roll clip shows, in the user's words. The planner matches it against the transcript. */
  description: string;
};
export const assetUpdateSchema = z.object({ description: z.string().trim().max(200) });
/** A project as the server holds it, with the result of every step worked out. */
export type ProjectState = { project: ProjectSummary; media: MediaInfo; timeline: TimelineState; assets: AssetInfo[] };
/** A project as it is sent to the browser: see `TimelineWire`. */
export type ProjectDetail = Omit<ProjectState, "timeline"> & { timeline: TimelineWire };

export const cursorRequestSchema = z.object({
  baseRevision: z.number().int().nonnegative(),
  cursor: z.number().int().nonnegative(),
});
export const renameSchema = z.object({ name: z.string().trim().min(1).max(80) });

export const uploadRequestSchema = z.object({
  name: z.string().min(1).max(255),
  sizeBytes: z.number().int().positive(),
  /** Any stable description of the file; the same value resumes the same upload. */
  fingerprint: z.string().min(1).max(400),
  /** Add the file to this project's library instead of opening a new project on it. */
  target: z.object({ projectId: z.string().uuid(), kind: assetKindSchema }).optional(),
});
export type UploadTarget = NonNullable<z.infer<typeof uploadRequestSchema>["target"]>;
export type UploadStatus = {
  id: string;
  received: number;
  sizeBytes: number;
  /** Set once the last byte arrived and the file was accepted. */
  projectId?: string;
  /** Set instead when the file went into a project's library. */
  assetId?: string;
};

export const renderRequestSchema = z.object({
  mediaId: z.string().uuid(),
  /** Source spans to join, in playback order. */
  clips: z.array(rangeSchema).min(1).max(5000),
  /** Burn captions into the picture, in this style. */
  captions: captionStyleSchema.optional(),
  /** Sound cleanup for the whole export. */
  audio: audioCleanupSchema.optional(),
  /** Music bed under the whole export. */
  music: musicSchema.extend({ assetId: z.string().uuid() }).optional(),
  /** B-roll placements, in source time. */
  overlays: z.array(overlaySchema).max(500).optional(),
  /** The project this export is of, so it can be found again after a reload or a restart. */
  projectId: z.string().uuid().optional(),
  /** Render again even if this project already has an export of exactly this cut. */
  fresh: z.boolean().optional(),
});
export type RenderRequest = z.infer<typeof renderRequestSchema>;

export type RenderJob = {
  id: string;
  status: "queued" | "rendering" | "done" | "failed" | "cancelled";
  /** 0 to 1. */
  progress: number;
  clipCount: number;
  outputDurationMs: number;
  fileName: string;
  error?: string;
  projectId?: string;
  createdAt: number;
  finishedAt?: number;
  /** What the export contains besides the cuts. */
  captionCount?: number;
  denoised?: boolean;
  /** How many B-roll placements are in the picture. */
  brollCount?: number;
  /** Set when a music bed was mixed in; `ducked` when it was lowered under speech. */
  music?: { ducked: boolean };
  /** Loudness of the edit before and after evening it out, in LUFS. */
  loudness?: { fromLufs: number; toLufs: number };
};
