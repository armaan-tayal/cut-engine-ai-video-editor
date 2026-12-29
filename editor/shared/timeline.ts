// Non-destructive timeline engine. Pure functions only: the browser applies
// edits with them, the server replays the same edits to keep the saved copy,
// and the AI planner emits the same Operation objects that the UI emits.
import { z } from "zod";

/** Shortest clip the engine will keep, about one frame at 24 fps. */
export const MIN_CLIP_MS = 50;
/** Audio levels are stored one byte per bucket: 0 = -96 dBFS, 255 = 0 dBFS. */
export const LEVEL_FLOOR_DB = -96;

const ms = z.number().int().nonnegative();
export const rangeSchema = z.object({ startMs: ms, endMs: ms });
export const captionStyleSchema = z.object({
  size: z.enum(["small", "medium", "large"]),
  position: z.enum(["bottom", "top"]),
});
export const audioCleanupSchema = z.object({
  /** Take out steady background noise (hiss, hum, room tone). */
  denoise: z.boolean(),
  /** Bring the whole export to one loudness (-16 LUFS). */
  normalize: z.boolean(),
});
export const musicSchema = z.object({
  /** Music file from the project's library that plays under the whole edit; null for none. */
  assetId: z.string().uuid().nullable(),
  /** Level of the music against the speech, in dB (0 = as loud as the speech). */
  volumeDb: z.number().int().min(-40).max(0),
  /** Lower the music further while someone is speaking. */
  duck: z.boolean(),
});
/** Shortest B-roll placement. */
export const MIN_OVERLAY_MS = 500;
/**
 * Where a B-roll clip covers the picture. `startMs` and `endMs` are times in
 * the source video, so a placement stays on the words it was put over when
 * cuts are made around it. `offsetMs` is where in the B-roll file it starts.
 */
const overlaySpan = { startMs: ms, endMs: ms, offsetMs: ms };
export const overlaySchema = z.object({ id: z.string().min(1), assetId: z.string().uuid(), ...overlaySpan });
export const operationSchema = z.discriminatedUnion("type", [
  /** Cut the clip under `atMs` (timeline time) into two clips. */
  z.object({ type: z.literal("split"), atMs: ms }),
  /** Remove a clip; later clips move left to close the gap. */
  z.object({ type: z.literal("delete"), clipId: z.string().min(1) }),
  /** Set the part of the source a clip shows (source time). */
  z.object({
    type: z.literal("trim"),
    clipId: z.string().min(1),
    startMs: ms,
    endMs: ms,
  }),
  /** Remove sorted, non-overlapping spans given in timeline time. */
  z.object({
    type: z.literal("remove_ranges"),
    ranges: z.array(rangeSchema).min(1),
  }),
  /** Captions made from the transcript: shown in the preview and burned into the export. */
  z.object({ type: z.literal("set_captions"), on: z.boolean(), ...captionStyleSchema.shape }),
  /** Sound cleanup applied when exporting. */
  z.object({ type: z.literal("set_audio"), ...audioCleanupSchema.shape }),
  /** Music bed mixed under the edit when exporting, and played along in the preview. */
  z.object({ type: z.literal("set_music"), ...musicSchema.shape }),
  /** Put a B-roll clip from the project's library over the picture; the sound of the main video goes on. */
  z.object({ type: z.literal("add_overlay"), assetId: z.string().uuid(), ...overlaySpan }),
  /** Move or resize a B-roll placement. */
  z.object({ type: z.literal("move_overlay"), overlayId: z.string().min(1), ...overlaySpan }),
  z.object({ type: z.literal("remove_overlay"), overlayId: z.string().min(1) }),
]);
export const editSchema = z.object({
  /** Revision the edit was planned against. A mismatch rejects the edit. */
  baseRevision: ms,
  label: z.string().min(1).max(120),
  /** Applied in order, each one seeing the result of the one before. */
  operations: z.array(operationSchema).min(1).max(200),
  /** Set when the edit applies a plan made by the AI planner. */
  by: z.literal("ai").optional(),
});

export type Range = z.infer<typeof rangeSchema>;
/** A clip shows source[startMs, endMs). Clips play back to back in order. */
export type Clip = Range & { id: string };
export type Operation = z.infer<typeof operationSchema>;
export type Edit = z.infer<typeof editSchema>;
export type CaptionStyle = z.infer<typeof captionStyleSchema>;
export type AudioCleanup = z.infer<typeof audioCleanupSchema>;
/** Everything about the edit that is not a cut. Part of every history step, so it undoes like one. */
export type Music = z.infer<typeof musicSchema>;
export type Overlay = z.infer<typeof overlaySchema>;
export type Extras = {
  captions: CaptionStyle & { on: boolean };
  audio: AudioCleanup;
  music: Music;
  /** B-roll placements, sorted by start, never overlapping. */
  overlays: readonly Overlay[];
};
export const DEFAULT_EXTRAS: Extras = {
  captions: { on: false, size: "medium", position: "bottom" },
  audio: { denoise: false, normalize: false },
  music: { assetId: null, volumeDb: -14, duck: true },
  overlays: [],
};
export type HistoryEntry = {
  label: string;
  operations: Operation[];
  clips: readonly Clip[];
  extras: Extras;
  by?: "ai";
  /**
   * The number the next new clip or B-roll placement gets if the history goes on from this step.
   * Kept per step, so that an edit made after undo hands out the same ids as a replay of the steps
   * that survive it. Later steps name clips and placements by id; they must not change on a restart.
   */
  nextId: number;
};
export type TimelineState = {
  sourceDurationMs: number;
  entries: readonly HistoryEntry[];
  /** Index of the entry currently shown. */
  cursor: number;
  /** Increases on every change, including undo and redo. */
  revision: number;
  /** `nextId` of the last step. */
  nextId: number;
};

export class TimelineError extends Error {}
/** The edit was planned against an older revision than the current one. */
export class StaleRevisionError extends TimelineError {}
const fail = (message: string): never => {
  throw new TimelineError(message);
};

export function createTimeline(sourceDurationMs: number): TimelineState {
  if (!Number.isSafeInteger(sourceDurationMs) || sourceDurationMs < MIN_CLIP_MS)
    fail("The source is too short to edit.");
  return {
    sourceDurationMs,
    entries: [
      {
        label: "Imported video",
        operations: [],
        clips: [{ id: "c1", startMs: 0, endMs: sourceDurationMs }],
        extras: DEFAULT_EXTRAS,
        nextId: 2,
      },
    ],
    cursor: 0,
    revision: 0,
    nextId: 2,
  };
}

export const currentClips = (state: TimelineState) =>
  state.entries[state.cursor].clips;
export const currentExtras = (state: TimelineState): Extras => ({ ...DEFAULT_EXTRAS, ...state.entries[state.cursor].extras });
export const durationOf = (clips: readonly Range[]) =>
  clips.reduce((total, c) => total + c.endMs - c.startMs, 0);

/** Timeline start time of every clip, plus the total duration as last item. */
export function clipOffsets(clips: readonly Range[]): number[] {
  const offsets = [0];
  for (const c of clips) offsets.push(offsets[offsets.length - 1] + c.endMs - c.startMs);
  return offsets;
}

/** Map a timeline time to the clip under it and the matching source time. */
export function locate(clips: readonly Clip[], timelineMs: number) {
  const offsets = clipOffsets(clips);
  const t = Math.min(Math.max(timelineMs, 0), offsets[clips.length]);
  let index = clips.length - 1;
  for (let i = 0; i < clips.length; i++)
    if (t < offsets[i + 1]) {
      index = i;
      break;
    }
  return {
    index,
    clip: clips[index],
    clipStartMs: offsets[index],
    sourceMs: clips[index].startMs + (t - offsets[index]),
  };
}

function applyOperation(
  clips: readonly Clip[],
  op: Operation,
  sourceDurationMs: number,
  newId: () => string,
): Clip[] {
  const indexOf = (clipId: string) => {
    const i = clips.findIndex((c) => c.id === clipId);
    return i < 0 ? fail("That clip no longer exists.") : i;
  };
  switch (op.type) {
    case "split": {
      const { index, clip, sourceMs } = locate(clips, op.atMs);
      if (
        op.atMs >= durationOf(clips) ||
        sourceMs - clip.startMs < MIN_CLIP_MS ||
        clip.endMs - sourceMs < MIN_CLIP_MS
      )
        fail("Move the playhead further inside a clip to split it.");
      return [
        ...clips.slice(0, index),
        { ...clip, endMs: sourceMs },
        { id: newId(), startMs: sourceMs, endMs: clip.endMs },
        ...clips.slice(index + 1),
      ];
    }
    case "delete": {
      const index = indexOf(op.clipId);
      if (clips.length === 1) fail("The timeline needs at least one clip.");
      return clips.filter((_, i) => i !== index);
    }
    case "trim": {
      const index = indexOf(op.clipId);
      if (op.startMs < 0 || op.endMs > sourceDurationMs || op.endMs - op.startMs < MIN_CLIP_MS)
        fail("That trim is outside the source video or too short.");
      return clips.map((c, i) =>
        i === index ? { ...c, startMs: op.startMs, endMs: op.endMs } : c,
      );
    }
    case "remove_ranges": {
      const offsets = clipOffsets(clips);
      let previousEnd = 0;
      for (const r of op.ranges) {
        if (r.startMs < previousEnd || r.endMs <= r.startMs || r.endMs > offsets[clips.length])
          fail("Removal ranges must be sorted, separate and inside the timeline.");
        previousEnd = r.endMs;
      }
      const next: Clip[] = [];
      let r = 0;
      clips.forEach((clip, i) => {
        const clipStart = offsets[i];
        const clipEnd = offsets[i + 1];
        let position = clipStart;
        let first = true;
        const keep = (until: number) => {
          // Pieces shorter than one frame are dropped with the removal.
          if (until - position >= MIN_CLIP_MS) {
            next.push({
              id: first ? clip.id : newId(),
              startMs: clip.startMs + (position - clipStart),
              endMs: clip.startMs + (until - clipStart),
            });
            first = false;
          }
        };
        while (r < op.ranges.length && op.ranges[r].startMs < clipEnd) {
          keep(Math.max(op.ranges[r].startMs, position));
          position = Math.max(position, Math.min(op.ranges[r].endMs, clipEnd));
          if (op.ranges[r].endMs > clipEnd) break; // continues into next clip
          r++;
        }
        keep(clipEnd);
      });
      if (!next.length) fail("That would remove the whole timeline.");
      return next;
    }
    default:
      return [...clips];
  }
}

const EXTRAS_OPERATIONS = new Set<Operation["type"]>(["set_captions", "set_audio", "set_music", "add_overlay", "move_overlay", "remove_overlay"]);

/** The placements after adding or changing one. Throws if it does not fit. */
function placeOverlay(overlays: readonly Overlay[], overlay: Overlay, sourceDurationMs: number): Overlay[] {
  if (overlay.endMs > sourceDurationMs || overlay.endMs - overlay.startMs < MIN_OVERLAY_MS)
    fail("B-roll has to be at least half a second long and inside the video.");
  const others = overlays.filter((o) => o.id !== overlay.id);
  if (others.some((o) => overlay.startMs < o.endMs && o.startMs < overlay.endMs))
    fail("Two B-roll clips cannot cover the same moment. Move or shorten one of them.");
  return [...others, overlay].sort((a, b) => a.startMs - b.startMs);
}

/** Captions, sound settings and B-roll after an operation; cuts leave them as they are. */
function applyToExtras(extras: Extras, op: Operation, sourceDurationMs: number, newId: () => string): Extras {
  if (op.type === "add_overlay") {
    const { type, ...overlay } = op;
    return { ...extras, overlays: placeOverlay(extras.overlays, { id: newId(), ...overlay }, sourceDurationMs) };
  }
  if (op.type === "move_overlay") {
    const { type, overlayId, ...span } = op;
    const overlay = extras.overlays.find((o) => o.id === overlayId) ?? fail("That B-roll clip is no longer on the timeline.");
    return { ...extras, overlays: placeOverlay(extras.overlays, { ...overlay, ...span }, sourceDurationMs) };
  }
  if (op.type === "remove_overlay") {
    if (!extras.overlays.some((o) => o.id === op.overlayId)) fail("That B-roll clip is no longer on the timeline.");
    return { ...extras, overlays: extras.overlays.filter((o) => o.id !== op.overlayId) };
  }
  if (op.type === "set_captions") {
    const { type, ...captions } = op;
    return { ...extras, captions };
  }
  if (op.type === "set_audio") {
    const { type, ...audio } = op;
    return { ...extras, audio };
  }
  if (op.type === "set_music") {
    const { type, ...music } = op;
    return { ...extras, music };
  }
  return extras;
}

/** Apply every operation or none. Throws TimelineError and leaves state as is. */
export function applyEdit(state: TimelineState, edit: Edit): TimelineState {
  if (edit.baseRevision !== state.revision)
    throw new StaleRevisionError("The timeline changed since this edit was planned.");
  let nextId = state.entries[state.cursor].nextId;
  const newId = () => `c${nextId++}`;
  const newOverlayId = () => `o${nextId++}`;
  let clips = currentClips(state);
  let extras = currentExtras(state);
  for (const op of edit.operations) {
    if (EXTRAS_OPERATIONS.has(op.type)) extras = applyToExtras(extras, op, state.sourceDurationMs, newOverlayId);
    else clips = applyOperation(clips, op, state.sourceDurationMs, newId);
  }
  return {
    ...state,
    entries: [
      ...state.entries.slice(0, state.cursor + 1),
      { label: edit.label, operations: edit.operations, clips, extras, ...(edit.by && { by: edit.by }), nextId },
    ],
    cursor: state.cursor + 1,
    revision: state.revision + 1,
    nextId,
  };
}

/**
 * A timeline as it travels from the server to the browser: the steps without
 * their results. The browser works the results out again with this same
 * engine, so what is sent grows with the number of steps instead of with
 * steps times clips (22 MB for a thousand steps on a thousand clips otherwise).
 */
export type TimelineWire = {
  sourceDurationMs: number;
  cursor: number;
  revision: number;
  steps: { label: string; operations: Operation[]; by?: "ai" }[];
};
export const packTimeline = (state: TimelineState): TimelineWire => ({
  sourceDurationMs: state.sourceDurationMs,
  cursor: state.cursor,
  revision: state.revision,
  steps: state.entries.slice(1).map(({ label, operations, by }) => ({ label, operations, ...(by && { by }) })),
});
export function unpackTimeline(wire: TimelineWire): TimelineState {
  let state = createTimeline(wire.sourceDurationMs);
  for (const step of wire.steps) state = applyEdit(state, { baseRevision: state.revision, ...step });
  return { ...state, cursor: Math.min(wire.cursor, state.entries.length - 1), revision: wire.revision };
}

/** Move to any point in history. Undo and redo are jumps of one step. */
export function jumpTo(state: TimelineState, cursor: number): TimelineState {
  if (cursor === state.cursor || cursor < 0 || cursor >= state.entries.length)
    return state;
  return { ...state, cursor, revision: state.revision + 1 };
}
export const undo = (state: TimelineState) => jumpTo(state, state.cursor - 1);
export const redo = (state: TimelineState) => jumpTo(state, state.cursor + 1);

/**
 * Find quiet spans in the source. `levels` holds one byte per bucket (see
 * LEVEL_FLOOR_DB). A span must stay under the threshold for `minSilenceMs`;
 * `paddingMs` of it is kept on each side so words are not clipped, except at
 * the very start and end of the file.
 */
export function detectSilences(
  levels: ArrayLike<number>,
  bucketMs: number,
  options: { thresholdDb: number; minSilenceMs: number; paddingMs: number },
  sourceDurationMs: number,
): Range[] {
  const threshold = ((options.thresholdDb - LEVEL_FLOOR_DB) / -LEVEL_FLOOR_DB) * 255;
  const found: Range[] = [];
  let runStart = -1;
  for (let i = 0; i <= levels.length; i++) {
    const quiet = i < levels.length && levels[i] < threshold;
    if (quiet && runStart < 0) runStart = i;
    if (!quiet && runStart >= 0) {
      const rawStart = runStart * bucketMs;
      const rawEnd = Math.min(i * bucketMs, sourceDurationMs);
      runStart = -1;
      if (rawEnd - rawStart < options.minSilenceMs) continue;
      const startMs = rawStart === 0 ? 0 : rawStart + options.paddingMs;
      const endMs = i === levels.length ? sourceDurationMs : rawEnd - options.paddingMs;
      if (endMs - startMs >= MIN_CLIP_MS) found.push({ startMs, endMs });
    }
  }
  return found;
}

/** Project source-time spans onto the current timeline, merged and sorted. */
export function sourceRangesToTimeline(
  clips: readonly Clip[],
  sourceRanges: readonly Range[],
): Range[] {
  const offsets = clipOffsets(clips);
  const out: Range[] = [];
  clips.forEach((clip, i) => {
    for (const r of sourceRanges) {
      const startMs = Math.max(r.startMs, clip.startMs);
      const endMs = Math.min(r.endMs, clip.endMs);
      if (endMs <= startMs) continue;
      const span = {
        startMs: offsets[i] + startMs - clip.startMs,
        endMs: offsets[i] + endMs - clip.startMs,
      };
      const last = out[out.length - 1];
      if (last && span.startMs <= last.endMs) last.endMs = Math.max(last.endMs, span.endMs);
      else out.push(span);
    }
  });
  return out;
}

/** One unbroken stretch of B-roll on the timeline. A placement with cuts inside it has several. */
export type OverlayPiece = Range & {
  overlayId: string;
  assetId: string;
  /** Where in the B-roll file this stretch starts: the file plays on through the cuts, it does not skip. */
  assetStartMs: number;
};

/** The placements as they fall on the current timeline, in playing order. Fully cut placements drop out. */
export function overlayPieces(clips: readonly Clip[], overlays: readonly Overlay[]): OverlayPiece[] {
  const offsets = clipOffsets(clips);
  const pieces: OverlayPiece[] = [];
  for (const overlay of overlays) {
    let played = 0;
    clips.forEach((clip, i) => {
      const startMs = Math.max(overlay.startMs, clip.startMs);
      const endMs = Math.min(overlay.endMs, clip.endMs);
      if (endMs <= startMs) return;
      const at = offsets[i] + startMs - clip.startMs;
      const last = pieces[pieces.length - 1];
      // Two clips that follow each other without a gap in the source play as one stretch.
      if (last && last.overlayId === overlay.id && last.endMs === at && played > 0 && clips[i - 1]?.endMs === clip.startMs) last.endMs = at + endMs - startMs;
      else pieces.push({ overlayId: overlay.id, assetId: overlay.assetId, startMs: at, endMs: at + endMs - startMs, assetStartMs: overlay.offsetMs + played });
      played += endMs - startMs;
    });
  }
  return pieces.sort((a, b) => a.startMs - b.startMs);
}

/** Timeline time at which a source moment plays, or null if it was cut. */
export function sourceToTimeline(clips: readonly Clip[], sourceMs: number): number | null {
  let offset = 0;
  for (const clip of clips) {
    if (sourceMs >= clip.startMs && sourceMs < clip.endMs) return offset + sourceMs - clip.startMs;
    offset += clip.endMs - clip.startMs;
  }
  return null;
}
