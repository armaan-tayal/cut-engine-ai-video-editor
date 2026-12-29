// Media library and background indexing: loudness, shot changes, the
// transcript and who is speaking. Each kind of index has one row in `media_index`; the browser
// polls the small status and fetches the data once it is there.
import { fork, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { IndexKind, IndexStatus, MediaInfo, Word } from "@shared/schema";
import { groupVoices, speakerPhrases, speakerSpans, type SpeakersData } from "@shared/speakers";
import { LEVEL_FLOOR_DB, type Range } from "@shared/timeline";
import { db, dirs } from "./db";

export const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB ?? 8192) * 1024 * 1024;
export const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".webm", ".mkv"]);
const BUCKET_MS = 50;
const ANALYSIS_RATE = 8000;
const WHISPER_MODEL = process.env.WHISPER_MODEL ?? "onnx-community/whisper-base_timestamped";
const WHISPER_LANGUAGE = process.env.WHISPER_LANGUAGE ?? "english";
/** Tells voices apart for the speaker labels. `SPEAKER_MODEL=off` turns the labels off. */
const SPEAKER_MODEL = process.env.SPEAKER_MODEL ?? "onnx-community/wespeaker-voxceleb-resnet34-LM";
const KINDS: IndexKind[] = ["levels", "transcript", "scenes", "speakers"];
const toByte = (levelDb: number) => ((levelDb - LEVEL_FLOOR_DB) / -LEVEL_FLOOR_DB) * 255;

export type MediaRecord = {
  id: string;
  name: string;
  path: string;
  sizeBytes: number;
  durationMs: number;
  width: number;
  height: number;
  fpsNum: number;
  fpsDen: number;
  hasAudio: boolean;
  sample: boolean;
};

/** Child processes working on a file, so deleting the file can stop them. */
const active = new Map<string, Set<ChildProcess>>();
const track = (mediaId: string, child: ChildProcess) => {
  const set = active.get(mediaId) ?? new Set();
  active.set(mediaId, set.add(child));
  child.on("close", () => set.delete(child));
  return child;
};

/** Run a command to completion and return its stdout. */
export function run(
  command: string,
  args: string[],
  onSpawn?: (child: ChildProcess) => void,
  /** `stderr`: resolve with what the program logged instead of what it printed. */
  options: { cwd?: string; stderr?: boolean } = {},
) {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], cwd: options.cwd });
    onSpawn?.(child);
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err = (err + d).slice(-4000)));
    child.on("error", (e) =>
      reject(new Error(`Could not start ${command}. Is FFmpeg installed and on PATH? (${e.message})`)),
    );
    child.on("close", (code) =>
      code === 0
        ? resolve(options.stderr ? err : out)
        : reject(new Error(err.trim().slice(-2000) || `${command} exited with code ${code}`)),
    );
  });
}

const toRecord = (row: any): MediaRecord => ({
  id: row.id,
  name: row.name,
  path: row.path,
  sizeBytes: row.size_bytes,
  durationMs: row.duration_ms,
  width: row.width,
  height: row.height,
  fpsNum: row.fps_num,
  fpsDen: row.fps_den,
  hasAudio: !!row.has_audio,
  sample: !!row.sample,
});
export function getMedia(id: string): MediaRecord | undefined {
  const row = db.prepare("SELECT * FROM media WHERE id = ?").get(id);
  return row ? toRecord(row) : undefined;
}
export function mediaInfo(record: MediaRecord): MediaInfo {
  const rows = db
    .prepare("SELECT kind, status, progress, version, note, error FROM media_index WHERE media_id = ?")
    .all(record.id) as any[];
  const index = {} as Record<IndexKind, IndexStatus>;
  for (const kind of KINDS) index[kind] = { status: "pending", progress: 0, version: 0 };
  for (const { kind, note, error, ...status } of rows)
    index[kind as IndexKind] = { ...status, ...(note && { note }), ...(error && { error }) };
  const { path: _path, fpsNum, fpsDen, ...rest } = record;
  return { ...rest, fps: fpsNum / fpsDen, index };
}
export const posterPath = (id: string) => path.join(dirs.media, `${id}.jpg`);
/** Stored JSON for one index, or undefined if nothing has been saved yet. */
export const getIndexData = (mediaId: string, kind: string) =>
  (db.prepare("SELECT data FROM media_index WHERE media_id = ? AND kind = ?").get(mediaId, kind) as any)?.data as
    | string
    | undefined;

/** Update one index row. A change of status clears the note unless a new one is given. */
function setIndex(mediaId: string, kind: IndexKind, patch: Partial<IndexStatus> & { data?: unknown }) {
  const sets: string[] = [];
  const params: Record<string, unknown> = { mediaId, kind };
  const set = (column: string, value: unknown) => {
    sets.push(`${column} = @${column}`);
    params[column] = value;
  };
  if (patch.status) {
    set("status", patch.status);
    set("error", patch.error ?? null);
  }
  if (patch.status || patch.note !== undefined) set("note", patch.note ?? null);
  if (patch.progress !== undefined) set("progress", patch.progress);
  if (patch.data !== undefined) {
    set("data", JSON.stringify(patch.data));
    sets.push("version = version + 1");
  }
  db.prepare(`UPDATE media_index SET ${sets.join(", ")} WHERE media_id = @mediaId AND kind = @kind`).run(params);
}

/** Read stream facts with ffprobe, save the record and start indexing. */
export async function registerMedia(filePath: string, name: string, sample = false) {
  const probe = JSON.parse(
    await run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", filePath]).catch(
      (error: Error) => {
        // Keep the "FFmpeg is missing" message; replace raw decoder output.
        throw error.message.startsWith("Could not start")
          ? error
          : new Error("That file could not be read as a video. Try an MP4 or MOV file.");
      },
    ),
  );
  const streams: any[] = probe.streams ?? [];
  const video = streams.find((s) => s.codec_type === "video" && !s.disposition?.attached_pic);
  const durationMs = Math.round(Number(probe.format?.duration ?? video?.duration) * 1000);
  if (!video || !Number.isFinite(durationMs) || durationMs < 200)
    throw new Error("No playable video stream was found in that file.");
  let [fpsNum, fpsDen] = String(video.avg_frame_rate).split("/").map(Number);
  if (!(fpsNum / fpsDen >= 1 && fpsNum / fpsDen <= 120)) [fpsNum, fpsDen] = [30, 1];
  const rotation = Number(video.side_data_list?.find((d: any) => "rotation" in d)?.rotation ?? 0);
  const sideways = Math.abs(rotation) % 180 === 90;
  const record: MediaRecord = {
    id: randomUUID(),
    name,
    path: filePath,
    sizeBytes: fs.statSync(filePath).size,
    durationMs,
    width: sideways ? video.height : video.width,
    height: sideways ? video.width : video.height,
    fpsNum,
    fpsDen,
    hasAudio: streams.some((s) => s.codec_type === "audio"),
    sample,
  };
  db.transaction(() => {
    db.prepare(
      `INSERT INTO media (id, name, path, size_bytes, duration_ms, width, height, fps_num, fps_den, has_audio, sample, created_at)
       VALUES (@id, @name, @path, @sizeBytes, @durationMs, @width, @height, @fpsNum, @fpsDen, @hasAudio, @sample, @now)`,
    ).run({ ...record, hasAudio: +record.hasAudio, sample: +sample, now: Date.now() });
    for (const kind of KINDS)
      db.prepare("INSERT INTO media_index (media_id, kind, status) VALUES (?, ?, 'pending')").run(record.id, kind);
  })();
  enqueueIndexing(record);
  return record;
}

export function deleteMedia(id: string) {
  const record = getMedia(id);
  if (!record) return;
  active.get(id)?.forEach((child) => child.kill("SIGKILL"));
  db.prepare("DELETE FROM media WHERE id = ?").run(id);
  fs.rm(record.path, { force: true }, () => {});
  fs.rm(posterPath(id), { force: true }, () => {});
}

// ---------------------------------------------------------------- indexing

// Two lanes so a long transcript never holds up the waveform of the next
// upload: FFmpeg work in one, speech recognition in the other. Each lane
// works on `INDEX_WORKERS` files at a time; the rest wait in line.
const INDEX_WORKERS = Math.max(1, Number(process.env.INDEX_WORKERS) || 1);
function lane(limit: number) {
  let busy = 0;
  const waiting: (() => void)[] = [];
  return async (work: () => Promise<void>) => {
    if (busy < limit) busy++;
    else await new Promise<void>((go) => waiting.push(go));
    try {
      await work();
    } finally {
      const next = waiting.shift();
      next ? next() : busy--;
    }
  };
}
const lanes = { ffmpeg: lane(INDEX_WORKERS), speech: lane(INDEX_WORKERS) };
/** Files in line or being worked on, so a retry cannot queue a file twice. */
const queued = new Set<string>();

function enqueueIndexing(record: MediaRecord) {
  if (queued.has(record.id)) return;
  queued.add(record.id);
  const step = (kind: IndexKind, work: (record: MediaRecord) => Promise<void>) => async () => {
    const row = db.prepare("SELECT status FROM media_index WHERE media_id = ? AND kind = ?").get(record.id, kind) as any;
    if (!row || row.status === "ready" || row.status === "skipped" || row.status === "failed") return; // deleted, or settled before a restart
    setIndex(record.id, kind, { status: "running" });
    try {
      await work(record);
    } catch (error) {
      if (!getMedia(record.id)) return; // deleted while running
      console.error(`${kind} indexing failed for ${record.name}:`, error);
      setIndex(record.id, kind, { status: "failed", error: error instanceof Error ? error.message : String(error) });
    }
  };
  let levelsReady = () => {};
  const levelsDone = new Promise<void>((resolve) => (levelsReady = resolve));
  const picture = lanes.ffmpeg(async () => {
    await step("levels", indexLevels)().finally(levelsReady);
    await makePoster(record);
    await step("scenes", indexScenes)();
  });
  const speech = lanes.speech(async () => {
    await levelsDone;
    await step("transcript", indexTranscript)();
    await step("speakers", indexSpeakers)();
  });
  void Promise.allSettled([picture, speech]).then(() => queued.delete(record.id));
}

/**
 * Run the analysis again for whatever failed. Steps that were skipped are
 * looked at again too, because a step is skipped when the one before it failed.
 */
export function retryIndexing(mediaId: string) {
  const record = getMedia(mediaId);
  if (!record) return;
  const failed = db.prepare("SELECT COUNT(*) AS n FROM media_index WHERE media_id = ? AND status = 'failed'").get(mediaId) as { n: number };
  if (failed.n && !queued.has(mediaId)) {
    db.prepare(
      "UPDATE media_index SET status = 'pending', progress = 0, error = NULL, note = NULL WHERE media_id = ? AND status IN ('failed', 'skipped')",
    ).run(mediaId);
    enqueueIndexing(record);
  }
  return mediaInfo(record);
}

/** Stop the analysis programs when the server is shut down; the work goes on at the next start. */
export function stopIndexing() {
  active.forEach((set) => set.forEach((child) => child.kill("SIGKILL")));
}

/** Continue whatever a previous run of the server left unfinished. */
export function resumeIndexing() {
  // Files added before a kind of index existed get it now.
  for (const kind of KINDS)
    db.prepare("INSERT OR IGNORE INTO media_index (media_id, kind, status) SELECT id, ?, 'pending' FROM media").run(kind);
  const rows = db
    .prepare("SELECT DISTINCT media_id FROM media_index WHERE status IN ('pending', 'running')")
    .all() as { media_id: string }[];
  for (const { media_id } of rows) {
    const record = getMedia(media_id);
    if (record) enqueueIndexing(record);
  }
}

async function makePoster(record: MediaRecord) {
  if (fs.existsSync(posterPath(record.id)) || !getMedia(record.id)) return;
  const at = Math.min(1, record.durationMs / 10000);
  await run(
    "ffmpeg",
    ["-nostdin", "-v", "error", "-y", "-ss", String(at), "-i", record.path, "-frames:v", "1",
      "-vf", "scale=480:-2", "-q:v", "5", posterPath(record.id)],
    (child) => track(record.id, child),
  ).catch((error) => console.error("poster failed:", error.message));
}

/** Save progress at most once a second; SQLite writes are cheap but not free. */
function progressReporter(mediaId: string, kind: IndexKind) {
  let last = 0;
  return (progress: number) => {
    if (Date.now() - last < 1000) return;
    last = Date.now();
    setIndex(mediaId, kind, { progress: Math.min(1, progress) });
  };
}

/** Decode the audio once at low quality and keep one peak level per bucket. */
async function indexLevels(record: MediaRecord) {
  const buckets = Math.ceil(record.durationMs / BUCKET_MS);
  const levels = Buffer.alloc(buckets); // zero = silence
  const report = progressReporter(record.id, "levels");
  if (record.hasAudio)
    await new Promise<void>((resolve, reject) => {
      const child = track(
        record.id,
        spawn(
          "ffmpeg",
          ["-nostdin", "-v", "error", "-i", record.path, "-map", "0:a:0", "-vn",
            "-ac", "1", "-ar", String(ANALYSIS_RATE), "-f", "s16le", "-"],
          { stdio: ["ignore", "pipe", "ignore"] },
        ),
      );
      const samplesPerBucket = (ANALYSIS_RATE * BUCKET_MS) / 1000;
      let carry: Buffer | null = null;
      let sample = 0;
      let peak = 0;
      const flush = () => {
        const bucket = Math.ceil(sample / samplesPerBucket) - 1;
        if (bucket >= 0 && bucket < buckets)
          levels[bucket] = Math.round(toByte(Math.max(peak ? 20 * Math.log10(peak / 32768) : LEVEL_FLOOR_DB, LEVEL_FLOOR_DB)));
        peak = 0;
      };
      child.stdout!.on("data", (chunk: Buffer) => {
        const data = carry ? Buffer.concat([carry, chunk]) : chunk;
        const usable = data.length - (data.length % 2);
        for (let i = 0; i < usable; i += 2) {
          peak = Math.max(peak, Math.abs(data.readInt16LE(i)));
          if (++sample % samplesPerBucket === 0) flush();
        }
        carry = usable < data.length ? data.subarray(usable) : null;
        report(sample / samplesPerBucket / buckets);
      });
      child.on("error", reject);
      child.on("close", (code) => {
        if (sample % samplesPerBucket) flush();
        code === 0 ? resolve() : reject(new Error("The audio track could not be decoded."));
      });
    });
  setIndex(record.id, "levels", {
    status: "ready",
    progress: 1,
    data: { bucketMs: BUCKET_MS, levels: levels.toString("base64") },
  });
}

/**
 * Shot changes. FFmpeg scores how much each sampled frame differs from the
 * one before; a new scene starts where the score jumps.
 */
async function indexScenes(record: MediaRecord) {
  const SAMPLE_FPS = 5;
  const THRESHOLD = 0.35;
  const MIN_SCENE_MS = 1000;
  const cuts: number[] = [];
  const report = progressReporter(record.id, "scenes");
  await new Promise<void>((resolve, reject) => {
    const child = track(
      record.id,
      spawn(
        "ffmpeg",
        ["-nostdin", "-v", "error", "-i", record.path, "-map", "0:v:0", "-an", "-sn",
          "-vf", `fps=${SAMPLE_FPS},scale=160:-2,select='gte(scene,0)',metadata=print:file=-`,
          "-f", "null", "-"],
        { stdio: ["ignore", "pipe", "ignore"] },
      ),
    );
    let rest = "";
    let timeMs = 0;
    child.stdout!.on("data", (chunk) => {
      const lines = (rest + chunk).split("\n");
      rest = lines.pop()!;
      for (const line of lines) {
        const time = /pts_time:([\d.]+)/.exec(line);
        if (time) timeMs = Math.round(Number(time[1]) * 1000);
        const score = /lavfi\.scene_score=([\d.]+)/.exec(line);
        if (score && Number(score[1]) >= THRESHOLD && timeMs - (cuts[cuts.length - 1] ?? 0) >= MIN_SCENE_MS)
          cuts.push(timeMs);
      }
      report(timeMs / record.durationMs);
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error("The picture could not be analysed."))));
  });
  setIndex(record.id, "scenes", { status: "ready", progress: 1, data: { cuts } });
}

/**
 * Cut the audio into pieces of at most 28 seconds, breaking in pauses, so
 * each piece fits one pass of the speech model and no word is cut in half.
 * Stretches with no sound at all are skipped.
 */
export function planSpeechSegments(levels: Uint8Array, bucketMs: number, durationMs: number): Range[] {
  const quiet = toByte(-45);
  const maxBuckets = Math.floor(28000 / bucketMs);
  const minBuckets = Math.floor(12000 / bucketMs);
  const segments: Range[] = [];
  let start = 0;
  while (start < levels.length) {
    while (start < levels.length && levels[start] < quiet) start++;
    if (start >= levels.length) break;
    let end = Math.min(start + maxBuckets, levels.length);
    if (end < levels.length) {
      // Break in the longest pause of the allowed window, keeping at most half
      // a second of it; with no pause, break at the quietest bucket.
      let best = -1;
      let bestLength = 0;
      let quietest = start + minBuckets;
      for (let i = start + minBuckets, runStart = -1; i <= end; i++) {
        if (i < end && levels[i] < levels[quietest]) quietest = i;
        const isQuiet = i < end && levels[i] < quiet;
        if (isQuiet && runStart < 0) runStart = i;
        if (!isQuiet && runStart >= 0) {
          if (i - runStart > bestLength) [best, bestLength] = [Math.min(Math.floor((runStart + i) / 2), runStart + Math.round(500 / bucketMs)), i - runStart];
          runStart = -1;
        }
      }
      end = best >= 0 ? best : quietest;
    }
    // Leave a little room before the first sound so its attack is not lost.
    segments.push({ startMs: Math.max(0, start * bucketMs - 150), endMs: Math.min(end * bucketMs, durationMs) });
    start = end;
  }
  return segments;
}

/**
 * The speech model is vague about where a word before a pause ends: it may
 * stretch the word over the pause, or end it almost as soon as it starts.
 * Move such ends to where the sound actually stops.
 */
function tightenWords(words: Word[], levels: Uint8Array, bucketMs: number): Word[] {
  const quiet = toByte(-45);
  const loud = (bucket: number) => (levels[bucket] ?? 0) >= quiet;
  return words.map((word, i) => {
    if (word.e - word.s >= 700) {
      let last = Math.floor(word.e / bucketMs);
      const first = Math.floor(word.s / bucketMs) + 2;
      while (last > first && !loud(last)) last--;
      return { ...word, e: Math.min(word.e, (last + 1) * bucketMs + 100) };
    }
    const limit = Math.min(words[i + 1]?.s ?? Infinity, word.s + 1000);
    if (word.e - word.s < 150 && limit - word.e > 200) {
      let last = Math.floor(word.e / bucketMs);
      while ((last + 2) * bucketMs <= limit && loud(last + 1)) last++;
      return { ...word, e: Math.max(word.e, Math.min(limit, (last + 1) * bucketMs)) };
    }
    return word;
  });
}

type WorkerMessage =
  | { type: "note"; note: string }
  | { type: "segment"; index: number; words: Word[] }
  | { type: "done" }
  | { type: "error"; message: string };

async function indexTranscript(record: MediaRecord) {
  const levelsRow = getIndexData(record.id, "levels");
  if (!record.hasAudio || !levelsRow) {
    setIndex(record.id, "transcript", { status: "skipped", progress: 1, data: { words: [] } });
    return;
  }
  const { bucketMs, levels: encoded } = JSON.parse(levelsRow);
  const levels = new Uint8Array(Buffer.from(encoded, "base64"));
  const segments = planSpeechSegments(levels, bucketMs, record.durationMs);
  // Pick up after the last piece saved before a restart.
  const saved = JSON.parse(getIndexData(record.id, "transcript") ?? "null") as { words: Word[]; done?: number } | null;
  let done = Math.min(saved?.done ?? 0, segments.length);
  const words: Word[] = done ? (saved?.words ?? []) : [];
  if (done < segments.length)
    await new Promise<void>((resolve, reject) => {
      // The same program starts again in worker mode; see server/index.ts.
      const child = track(record.id, fork(process.argv[1], ["--transcribe-worker"], { stdio: ["ignore", "inherit", "inherit", "ipc"] }));
      let finished = false;
      child.on("message", (message: WorkerMessage) => {
        if (message.type === "note") setIndex(record.id, "transcript", { note: message.note });
        else if (message.type === "segment") {
          words.push(...tightenWords(message.words, levels, bucketMs));
          done = message.index + 1;
          setIndex(record.id, "transcript", {
            progress: done / segments.length,
            note: "Transcribing speech",
            data: { words, done },
          });
        } else if (message.type === "done") {
          finished = true;
          resolve();
        } else reject(new Error(message.message));
      });
      child.on("error", reject);
      child.on("close", () => finished || reject(new Error("The speech model stopped unexpectedly.")));
      child.send({
        file: record.path,
        segments: segments.slice(done),
        firstIndex: done,
        model: WHISPER_MODEL,
        language: WHISPER_LANGUAGE,
        cacheDir: dirs.models,
      });
    });
  setIndex(record.id, "transcript", { status: "ready", progress: 1, data: { words } });
}

type VoiceMessage =
  | { type: "note"; note: string }
  | { type: "print"; index: number; print: number[] | null }
  | { type: "done" }
  | { type: "error"; message: string };

/** Who is speaking: one voice print per phrase of the transcript, then phrases with like voices grouped. */
async function indexSpeakers(record: MediaRecord) {
  const words = (JSON.parse(getIndexData(record.id, "transcript") ?? "null") as { words: Word[] } | null)?.words ?? [];
  const transcript = db.prepare("SELECT status FROM media_index WHERE media_id = ? AND kind = 'transcript'").get(record.id) as any;
  if (SPEAKER_MODEL === "off" || !words.length || transcript?.status !== "ready") {
    setIndex(record.id, "speakers", { status: "skipped", progress: 1, data: { count: 0, spans: [] } satisfies SpeakersData });
    return;
  }
  const phrases = speakerPhrases(words);
  const prints: (number[] | null)[] = phrases.map(() => null);
  await new Promise<void>((resolve, reject) => {
    const child = track(record.id, fork(process.argv[1], ["--transcribe-worker"], { stdio: ["ignore", "inherit", "inherit", "ipc"] }));
    let finished = false;
    let heard = 0;
    child.on("message", (message: VoiceMessage) => {
      if (message.type === "note") setIndex(record.id, "speakers", { note: message.note });
      else if (message.type === "print") {
        prints[message.index] = message.print;
        // Often enough to show progress, seldom enough not to keep the database busy.
        if (++heard % 8 === 0) setIndex(record.id, "speakers", { progress: heard / phrases.length, note: "Telling the voices apart" });
      } else if (message.type === "done") {
        finished = true;
        resolve();
      } else reject(new Error(message.message));
    });
    child.on("error", reject);
    child.on("close", () => finished || reject(new Error("The voice model stopped unexpectedly.")));
    child.send({
      type: "voices",
      file: record.path,
      phrases: phrases.map(({ startMs, endMs }) => ({ startMs, endMs })),
      model: SPEAKER_MODEL,
      cacheDir: dirs.models,
    });
  });
  const { count, speakers } = groupVoices(phrases, prints);
  setIndex(record.id, "speakers", { status: "ready", progress: 1, data: { count, spans: speakerSpans(phrases, speakers) } satisfies SpeakersData });
}

// ------------------------------------------------------------- sample clip

let samplePromise: Promise<MediaRecord> | undefined;
/** A 46-second clip: five test-pattern shots under a two-person conversation. */
export function sampleMedia(): Promise<MediaRecord> {
  const existing = db.prepare("SELECT * FROM media WHERE sample = 1").get();
  if (existing && fs.existsSync((existing as any).path)) return Promise.resolve(toRecord(existing));
  samplePromise ??= (async () => {
    const file = path.join(dirs.media, `sample-${randomUUID().slice(0, 8)}.mp4`);
    const shots = ["testsrc2", "mandelbrot", "smptehdbars", "testsrc", "rgbtestsrc"];
    const lengths = [9, 9, 9, 10, 9];
    await run("ffmpeg", [
      "-nostdin", "-v", "error", "-y",
      ...shots.flatMap((shot, i) => ["-f", "lavfi", "-t", String(lengths[i]), "-i", `${shot}=size=1280x720:rate=30`]),
      "-i", path.resolve("server/assets/sample-speech.ogg"),
      "-filter_complex", `${shots.map((_, i) => `[${i}:v]`).join("")}concat=n=${shots.length}:v=1:a=0,format=yuv420p[v]`,
      "-map", "[v]", "-map", `${shots.length}:a`,
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-g", "30",
      "-c:a", "aac", "-b:a", "128k", "-ar", "48000", "-shortest", "-movflags", "+faststart", file,
    ]);
    return registerMedia(file, "sample-conversation.mp4", true);
  })();
  samplePromise.finally(() => (samplePromise = undefined)).catch(() => {});
  return samplePromise;
}
