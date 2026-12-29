// Render queue. Jobs are rows in the `renders` table, so they outlive the
// process: after a restart, waiting and half-finished jobs go on. Inside a
// job the clips are encoded in parallel.
import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildCaptions, toAss } from "@shared/captions";
import type { RenderJob, RenderRequest, Word } from "@shared/schema";
import { getAsset } from "./assets";
import { db, dirs } from "./db";
import { getIndexData, getMedia, run, type MediaRecord } from "./media";

/** Loudness every export is brought to when "Even out loudness" is on. Common for online video. */
const TARGET_LUFS = -16;
/**
 * Steady background noise: cut the rumble below speech, then spectral noise
 * reduction that follows the noise floor. The noise filter hands the sound
 * back 1199 samples (25 ms at 48 kHz) late, so that much is cut off the front
 * again to keep sound and picture together.
 */
const DENOISE = "highpass=f=70,afftdn=nr=12:nf=-45:tn=1,atrim=start_sample=1199,asetpts=N/SR/TB";

/**
 * Music under speech: the speech (brought to the target loudness first) works
 * a compressor on the music. Words push it down by about 10 dB within 30 ms;
 * it comes back over 0.7 s, so it does not jump up in every short pause.
 */
const DUCK = "sidechaincompress=threshold=0.03:ratio=8:attack=30:release=700";
/** Keeps speech plus music under full scale without changing anything quieter. */
const LIMIT = "alimiter=limit=0.89:attack=5:release=50:level=false:latency=true";

/** Clips of one export encoded at the same time. */
const RENDER_WORKERS = Math.max(1, Number(process.env.RENDER_WORKERS) || Math.min(4, os.availableParallelism()));
/** Exports running at the same time; the rest wait in line. */
const RENDER_JOBS = Math.max(1, Number(process.env.RENDER_JOBS) || 1);
/** Finished exports are kept this long, then the file and its record are removed. */
const KEEP_MS = Math.max(0.01, Number(process.env.RENDER_KEEP_HOURS) || 24) * 3600_000;
const WAITING_LIMIT = 3;

type Job = RenderJob & { cancelled: boolean; procs: Set<ChildProcess> };
/** Every job on record. The database row is written on each change, so this is only a cache of it. */
const jobs = new Map<string, Job>();
const requests = new Map<string, Omit<RenderRequest, "fresh">>();
const outPath = (id: string) => path.join(dirs.renders, `${id}.mp4`);
const segmentDir = (id: string) => path.join(dirs.renders, `segments-${id}`);
const unfinished = (job: RenderJob) => job.status === "queued" || job.status === "rendering";

const publicJob = ({ cancelled, procs, ...job }: Job): RenderJob => job;
function save(job: Job) {
  if (!unfinished(job)) job.finishedAt ??= Date.now();
  db.prepare("UPDATE renders SET job = ?, status = ?, finished_at = ? WHERE id = ?").run(
    JSON.stringify(publicJob(job)), job.status, job.finishedAt ?? null, job.id,
  );
}
export const getJob = (id: string) => {
  const job = jobs.get(id);
  return job && publicJob(job);
};
export const getJobFile = (id: string) => {
  const job = jobs.get(id);
  return job?.status === "done" && fs.existsSync(outPath(id)) ? { path: outPath(id), name: job.fileName } : undefined;
};
/** The newest exports of a project, newest first. */
export const projectJobs = (projectId: string) =>
  Array.from(jobs.values())
    .filter((job) => job.projectId === projectId)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 5)
    .map(publicJob);

let running = 0;
/** Start waiting jobs, oldest first, while there is a free place. */
function pump() {
  while (running < RENDER_JOBS) {
    const job = Array.from(jobs.values())
      .filter((j) => j.status === "queued")
      .sort((a, b) => a.createdAt - b.createdAt)[0];
    const request = job && requests.get(job.id);
    const source = request && getMedia(request.mediaId);
    if (!job) return;
    if (!request || !source) {
      job.status = "failed";
      job.error = "That video is no longer on the server. Import it again.";
      save(job);
      continue;
    }
    running++;
    job.status = "rendering";
    save(job);
    void render(job, source, request).finally(() => {
      running--;
      requests.delete(job.id);
      pump();
    });
  }
}

/**
 * Validate a render request against its source and queue it. A project that
 * already has an export of exactly this cut, finished or on its way, gets
 * that one back instead, unless a fresh render is asked for.
 */
export function enqueueRender({ fresh, ...request }: RenderRequest): { job: RenderJob; reused: boolean } | string {
  const { mediaId, clips, projectId } = request;
  const fingerprint = createHash("sha1").update(JSON.stringify(request)).digest("hex");
  if (projectId && !fresh) {
    const same = (db.prepare("SELECT id FROM renders WHERE project_id = ? AND fingerprint = ? ORDER BY created_at DESC").all(projectId, fingerprint) as { id: string }[])
      .map(({ id }) => jobs.get(id))
      .find((job) => job && (unfinished(job) || getJobFile(job.id)));
    if (same) return { job: publicJob(same), reused: true };
  }
  const source = getMedia(mediaId);
  if (!source) return "That video is no longer on the server. Import it again.";
  if (clips.some((c) => c.endMs <= c.startMs || c.endMs > source.durationMs))
    return "A clip points outside the source video.";
  if (Array.from(jobs.values()).filter(unfinished).length >= WAITING_LIMIT)
    return "Three renders are already waiting. Try again when one finishes.";
  const id = randomUUID();
  const job: Job = {
    id,
    status: "queued",
    progress: 0,
    clipCount: clips.length,
    outputDurationMs: 0,
    fileName: `${path.parse(source.name).name}-edit.mp4`,
    ...(projectId && { projectId }),
    createdAt: Date.now(),
    cancelled: false,
    procs: new Set(),
  };
  db.prepare("INSERT INTO renders (id, project_id, fingerprint, request, job, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
    id, projectId ?? null, fingerprint, JSON.stringify(request), JSON.stringify(publicJob(job)), job.status, job.createdAt,
  );
  jobs.set(id, job);
  requests.set(id, request);
  pump();
  return { job: publicJob(job), reused: false };
}

export function cancelJob(id: string) {
  const job = jobs.get(id);
  if (!job || !unfinished(job)) return;
  job.cancelled = true;
  job.status = "cancelled";
  save(job);
  job.procs.forEach((p) => p.kill("SIGKILL"));
  // A job that never started has nothing running to clean up after it.
  fs.rmSync(segmentDir(id), { recursive: true, force: true });
}

function forget(job: Job) {
  cancelJob(job.id);
  jobs.delete(job.id);
  requests.delete(job.id);
  db.prepare("DELETE FROM renders WHERE id = ?").run(job.id);
  fs.rmSync(outPath(job.id), { force: true });
  fs.rmSync(segmentDir(job.id), { recursive: true, force: true });
}
/** Exports of a deleted project go with it. */
export const deleteProjectRenders = (projectId: string) =>
  Array.from(jobs.values()).filter((job) => job.projectId === projectId).forEach(forget);

/** Remove exports past their keeping time, and files no job on record owns. */
/**
 * Unfinished files carry the name of the server run that writes them. If a
 * server is killed outright, an FFmpeg it started can live on for a while;
 * the next run then writes beside it, never into the same file.
 */
const RUN = `${process.pid}-${Date.now().toString(36)}`;
const OUT = `out-${RUN}.mp4`;

function tidy() {
  const now = Date.now();
  jobs.forEach((job) => {
    if (!unfinished(job) && now - (job.finishedAt ?? job.createdAt) > KEEP_MS) forget(job);
  });
  for (const name of fs.readdirSync(dirs.renders)) {
    const id = /^(?:segments-)?([0-9a-f-]{36})/.exec(name)?.[1];
    const job = id && jobs.get(id);
    const wanted = job && (name.startsWith("segments-") ? unfinished(job) : name === `${id}.mp4` && job.status === "done");
    if (!wanted) fs.rmSync(path.join(dirs.renders, name), { recursive: true, force: true });
  }
}

/**
 * Called once when the server starts. Jobs that were waiting or half done
 * when it stopped go back in line; segments that were finished are kept, so
 * only the rest is encoded again.
 */
export function resumeRenders() {
  const rows = db.prepare("SELECT id, request, job FROM renders ORDER BY created_at").all() as { id: string; request: string; job: string }[];
  for (const row of rows) {
    const job: Job = { ...(JSON.parse(row.job) as RenderJob), cancelled: false, procs: new Set() };
    if (job.status === "done" && !fs.existsSync(outPath(job.id))) {
      db.prepare("DELETE FROM renders WHERE id = ?").run(job.id);
      continue;
    }
    jobs.set(job.id, job);
    if (!unfinished(job)) continue;
    job.status = "queued";
    requests.set(job.id, JSON.parse(row.request));
    save(job);
  }
  tidy();
  setInterval(tidy, 600_000).unref();
  pump();
}

/** Why a render failed, in words for the person waiting for it; the raw FFmpeg output stays in the server log. */
function failureText(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  if (text.startsWith("Could not start")) return text;
  if (/No space left on device|ENOSPC/i.test(text)) return "The server's disk is full, so the export could not be written. Free some space and export again.";
  if (/No such file or directory|ENOENT/i.test(text)) return "A file this export needs is no longer on the server. Reload the project and export again.";
  return `The export failed while encoding. Try again; if it keeps failing, the server log has the details. (${text.split("\n").pop()!.slice(0, 160)})`;
}

/** Stop the encoders of running jobs when the server is shut down; the jobs go on at the next start. */
export function stopRenders() {
  jobs.forEach((job) => job.procs.forEach((p) => p.kill("SIGKILL")));
}

/**
 * Encode every clip as its own segment on a small worker pool, then join the
 * segments without re-encoding the picture. Each segment is cut to a whole
 * number of frames with audio of exactly the same length, so sound and
 * picture cannot drift apart however many cuts there are.
 */
async function render(job: Job, source: MediaRecord, { clips, captions, audio, music, overlays }: Omit<RenderRequest, "fresh">) {
  if (job.cancelled) return;
  const denoise = !!audio?.denoise && source.hasAudio;
  const normalize = !!audio?.normalize && source.hasAudio;
  // A music file that was removed from the library since is left out.
  const bed = music && getAsset(music.assetId);
  const measure = normalize || (!!bed && source.hasAudio);
  const dir = segmentDir(job.id);
  // Counted again from the start when a job goes on after a restart.
  job.captionCount = job.brollCount = undefined;
  const trackProc = (child: ChildProcess) => {
    job.procs.add(child);
    child.on("close", () => job.procs.delete(child));
  };
  try {
    fs.mkdirSync(dir, { recursive: true });
    // Segments are written under another name and renamed when complete, so
    // every `seg-` file found here after a restart is whole and is kept.
    for (const name of fs.readdirSync(dir)) {
      if (name.startsWith("seg-")) continue;
      try {
        fs.rmSync(path.join(dir, name), { force: true });
      } catch {
        // Still held open by an FFmpeg that outlived a server that was killed. It is under another name; leave it.
      }
    }
    const { fpsNum, fpsDen } = source;
    const segments = clips.map((clip, i) => {
      const frames = Math.max(1, Math.round((((clip.endMs - clip.startMs) / 1000) * fpsNum) / fpsDen));
      return { clip, frames, seconds: (frames * fpsDen) / fpsNum, file: `seg-${String(i).padStart(5, "0")}.mov` };
    });
    job.outputDurationMs = Math.round(segments.reduce((t, s) => t + s.seconds, 0) * 1000);
    // Captions are drawn while each clip is encoded, timed from the start of
    // that clip, so they sit on exactly the frames their words are spoken in.
    const words: Word[] = captions ? JSON.parse(getIndexData(source.id, "transcript") ?? "{}").words ?? [] : [];
    const subtitles = segments.map(({ clip, seconds }, i) => {
      const cues = words.length ? buildCaptions(words, [clip], [0, Math.round(seconds * 1000)]) : [];
      if (!cues.length) return "";
      const name = `cap-${String(i).padStart(5, "0")}.ass`;
      fs.writeFileSync(path.join(dir, name), toAss(cues, captions!, source.width, source.height));
      job.captionCount = (job.captionCount ?? 0) + cues.length;
      return `,ass=${name}`;
    });
    if (captions) job.captionCount ??= 0;
    // B-roll: for every clip, the stretches of it a placement covers and where
    // in the B-roll file each one starts. A placement plays on across the cuts
    // inside it. Files removed from the library since are left out.
    const [width, height] = [source.width, source.height].map((side) => Math.floor(side / 2) * 2);
    const played = new Map<string, number>();
    const covers = segments.map(({ clip }) =>
      (overlays ?? []).flatMap((overlay) => {
        const asset = getAsset(overlay.assetId);
        const startMs = Math.max(overlay.startMs, clip.startMs);
        const endMs = Math.min(overlay.endMs, clip.endMs);
        if (asset?.kind !== "broll" || endMs <= startMs) return [];
        const before = played.get(overlay.id) ?? 0;
        played.set(overlay.id, before + endMs - startMs);
        return [{ file: asset.path, from: (startMs - clip.startMs) / 1000, to: (endMs - clip.startMs) / 1000, at: (overlay.offsetMs + before) / 1000 }];
      }),
    );
    if (played.size) job.brollCount = played.size;
    const steps = segments.length + 1 + +measure;
    let next = 0;
    let done = 0;
    const worker = async () => {
      while (next < segments.length && !job.cancelled) {
        const index = next++;
        const { clip, frames, seconds, file } = segments[index];
        if (fs.existsSync(path.join(dir, file))) {
          job.progress = ++done / steps;
          continue;
        }
        const part = `part-${index}-${RUN}.mov`;
        // start_time=0: a cut that lands between two source frames must still
        // begin at zero, or every such join would add one frame of delay.
        const fps = `fps=${fpsNum}/${fpsDen}:start_time=0`;
        const finish = `tpad=stop_mode=clone:stop_duration=1${subtitles[index]}`;
        // B-roll fills the frame (scaled up and cropped, never stretched) and
        // goes under the captions. Before its first and after its last frame
        // the main picture shows.
        const graph = [
          `[0:v:0]${fps},scale=${width}:${height},setsar=1,format=yuv420p[p0]`,
          ...covers[index].map(
            ({ from, to }, n) =>
              `[${n + 1}:v:0]${fps},scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,format=yuv420p,` +
              `setpts=PTS+${from}/TB[b${n}];[p${n}][b${n}]overlay=eof_action=pass:enable='gte(t,${from})*lt(t,${to})'[p${n + 1}]`,
          ),
          `[p${covers[index].length}]${finish}[picture]`,
        ].join(";");
        await run(
          "ffmpeg",
          [
            "-nostdin", "-v", "error", "-y",
            "-ss", String(clip.startMs / 1000), "-t", String((clip.endMs - clip.startMs) / 1000),
            "-i", path.resolve(source.path),
            ...covers[index].flatMap(({ file, from, to, at }) => ["-ss", String(at), "-t", String(to - from + 0.2), "-i", path.resolve(file)]),
            ...(covers[index].length
              ? ["-filter_complex", graph, "-map", "[picture]"]
              : ["-map", "0:v:0", "-vf", `${fps},scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p,${finish}`]),
            "-sn", "-dn",
            "-frames:v", String(frames),
            "-c:v", "libx264", "-preset", "veryfast", "-crf", "20",
            ...(source.hasAudio
              ? ["-map", "0:a:0", "-af", `aresample=48000,apad,atrim=end=${seconds}`, "-ac", "2", "-c:a", "pcm_s16le"]
              : ["-an"]),
            part,
          ],
          trackProc,
          { cwd: dir }, // the caption file is named without its folder, so no path needs escaping in the filter
        );
        if (job.cancelled) return;
        fs.renameSync(path.join(dir, part), path.join(dir, file));
        job.progress = ++done / steps;
        save(job);
      }
    };
    await Promise.all(Array.from({ length: Math.min(RENDER_WORKERS, segments.length) }, worker));
    if (job.cancelled) return;
    fs.writeFileSync(path.join(dir, "list.txt"), segments.map((s) => `file '${s.file}'\n`).join(""));
    const input = ["-nostdin", "-y", "-f", "concat", "-safe", "0", "-i", path.join(dir, "list.txt")];
    const filters = denoise ? [DENOISE] : [];
    /** Loudness the speech has in the export, in LUFS; the music is set against it. */
    let speechLufs = TARGET_LUFS;
    if (measure) {
      // Measure the whole edit first, then apply one fixed gain: speech keeps
      // its natural ups and downs instead of being pumped up between words.
      const target = `loudnorm=I=${TARGET_LUFS}:TP=-1.5:LRA=11`;
      const log = await run(
        "ffmpeg",
        [...input, "-hide_banner", "-nostats", "-v", "info", "-vn", "-af", [...filters, `${target}:print_format=json`].join(","), "-f", "null", "-"],
        trackProc,
        { stderr: true },
      );
      job.progress = ++done / steps;
      save(job);
      const measured = JSON.parse(log.slice(log.lastIndexOf("{"), log.lastIndexOf("}") + 1) || "{}");
      const number = (key: string) => Number(measured[key]);
      // Silence measures as -inf and cannot be made louder; leave it alone.
      const audible = ["input_i", "input_tp", "input_lra", "input_thresh", "target_offset"].every((key) => Number.isFinite(number(key)));
      if (audible && normalize) {
        filters.push(
          `${target}:measured_I=${measured.input_i}:measured_TP=${measured.input_tp}:measured_LRA=${measured.input_lra}` +
            `:measured_thresh=${measured.input_thresh}:offset=${measured.target_offset}:linear=true`,
          "aresample=48000", // loudnorm works at 192 kHz
        );
        job.loudness = { fromLufs: number("input_i"), toLufs: TARGET_LUFS };
      } else if (audible) speechLufs = number("input_i");
    }
    if (job.cancelled) return;
    job.denoised = denoise || undefined;
    const seconds = job.outputDurationMs / 1000;
    let sound: string[];
    if (bed) {
      // The music starts with the edit, repeats if it is shorter, fades in and
      // out, and sits `volumeDb` under the speech. A video without sound of
      // its own gets the music at the normal level instead.
      const level = source.hasAudio ? speechLufs + music.volumeDb : TARGET_LUFS;
      const fadeOut = Math.min(2, seconds / 4);
      const stereo = "aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo";
      const track =
        `[1:a:0]${stereo},volume=${(level - bed.loudnessLufs).toFixed(2)}dB,atrim=end=${seconds},` +
        `afade=t=in:d=${Math.min(0.5, seconds / 4)},afade=t=out:st=${seconds - fadeOut}:d=${fadeOut}`;
      const duck = music.duck && source.hasAudio;
      const speech = `[0:a:0]${[...filters, stereo].join(",")}`;
      const graph = !source.hasAudio
        ? `${track},${LIMIT},apad[out]`
        : duck
          ? `${speech},asplit[speech][key];[key]volume=${(TARGET_LUFS - speechLufs).toFixed(2)}dB[level];${track}[music];` +
            `[music][level]${DUCK}[ducked];[speech][ducked]amix=inputs=2:duration=first:normalize=0,${LIMIT},apad[out]`
          : `${speech}[speech];${track}[music];[speech][music]amix=inputs=2:duration=first:normalize=0,${LIMIT},apad[out]`;
      input.push("-stream_loop", "-1", "-i", bed.path);
      sound = ["-filter_complex", graph, "-map", "0:v:0", "-map", "[out]", "-t", String(seconds), "-c:a", "aac", "-b:a", "160k"];
      job.music = { ducked: duck };
    } else if (!source.hasAudio) sound = [];
    // The cleanup filters hold some sound back and pad the end; cut it to the picture's length again.
    else sound = [...(filters.length ? ["-af", [...filters, "apad"].join(","), "-t", String(seconds)] : []), "-c:a", "aac", "-b:a", "160k"];
    await run("ffmpeg", [...input, "-v", "error", "-c:v", "copy", ...sound, "-movflags", "+faststart", path.join(dir, OUT)], trackProc);
    if (job.cancelled) return;
    // Moved into place only when complete: a file under the job's name is always a whole export.
    fs.renameSync(path.join(dir, OUT), outPath(job.id));
    job.progress = 1;
    job.status = "done";
    save(job);
  } catch (error) {
    if (!job.cancelled) {
      job.status = "failed";
      job.error = failureText(error);
      save(job);
      console.error("render failed:", error);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    if (job.status !== "done") fs.rmSync(outPath(job.id), { force: true });
  }
}
