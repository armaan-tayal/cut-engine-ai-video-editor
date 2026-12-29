// A project's library of extra files: music beds and B-roll clips. A file is
// checked once, when it arrives. Music has its loudness measured then, so
// every export can set it against the speech without listening to it again;
// B-roll gets a still picture for the library.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import type { AssetInfo, AssetKind } from "@shared/schema";
import path from "node:path";
import { db } from "./db";
import { run } from "./media";

export const AUDIO_EXTENSIONS = new Set([".mp3", ".m4a", ".aac", ".wav", ".ogg", ".oga", ".opus", ".flac"]);
export type AssetRecord = AssetInfo & { projectId: string; path: string };

const toRecord = (row: any): AssetRecord => ({
  id: row.id,
  projectId: row.project_id,
  kind: row.kind,
  name: row.name,
  path: row.path,
  sizeBytes: row.size_bytes,
  durationMs: row.duration_ms,
  loudnessLufs: row.loudness_lufs,
  width: row.width,
  height: row.height,
  description: row.description,
});
/** Still picture of a B-roll clip, next to its file. */
export const assetPosterPath = (record: AssetRecord) => path.join(path.dirname(record.path), `${record.id}.jpg`);
export const assetInfo = ({ projectId, path, ...info }: AssetRecord): AssetInfo => info;

export function getAsset(id: string): AssetRecord | undefined {
  const row = db.prepare("SELECT * FROM assets WHERE id = ?").get(id);
  return row ? toRecord(row) : undefined;
}
export const listAssets = (projectId: string) =>
  (db.prepare("SELECT * FROM assets WHERE project_id = ? ORDER BY created_at, rowid").all(projectId) as any[]).map(toRecord);

/** Loudness of a whole file in LUFS (EBU R 128), or NaN if it is silent. */
export async function measureLoudness(filePath: string) {
  const log = await run(
    "ffmpeg",
    ["-nostdin", "-hide_banner", "-nostats", "-v", "info", "-i", filePath, "-vn", "-map", "0:a:0", "-af", "ebur128=framelog=quiet", "-f", "null", "-"],
    undefined,
    { stderr: true },
  );
  const found = /Integrated loudness:\s*I:\s*(-?[\d.]+) LUFS/.exec(log);
  // Digital silence reports -70 LUFS, the bottom of the scale.
  return found && Number(found[1]) > -69 ? Number(found[1]) : NaN;
}

/** Check a finished upload and add it to the project's library. Throws with a message for the user. */
export async function registerAsset(projectId: string, kind: AssetKind, filePath: string, name: string): Promise<AssetRecord> {
  const unreadable = () =>
    new Error(kind === "broll" ? "That file could not be read as a video. Try an MP4 or MOV file." : "That file could not be read as audio. Try an MP3, M4A or WAV file.");
  const probe = JSON.parse(
    await run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", filePath]).catch((error: Error) => {
      throw error.message.startsWith("Could not start") ? error : unreadable();
    }),
  );
  const streams: any[] = probe.streams ?? [];
  const stream = streams.find((s) => (kind === "broll" ? s.codec_type === "video" && !s.disposition?.attached_pic : s.codec_type === "audio"));
  // A video's own length counts, not that of a longer sound track next to it.
  const length = kind === "broll" ? Math.min(...[stream?.duration, probe.format?.duration].map(Number).filter(Number.isFinite)) : Number(probe.format?.duration ?? stream?.duration);
  const durationMs = Math.floor(length * 1000);
  if (!stream || !Number.isFinite(durationMs)) throw unreadable();
  if (durationMs < 1000) throw new Error(kind === "broll" ? "That clip is shorter than one second." : "That music file is shorter than one second.");
  let loudnessLufs = 0;
  let [width, height] = [0, 0];
  if (kind === "music") {
    loudnessLufs = await measureLoudness(filePath).catch(() => {
      throw unreadable();
    });
    if (!Number.isFinite(loudnessLufs)) throw new Error("That file is silent, so there is no music in it.");
  } else {
    const rotation = Number(stream.side_data_list?.find((d: any) => "rotation" in d)?.rotation ?? 0);
    [width, height] = Math.abs(rotation) % 180 === 90 ? [stream.height, stream.width] : [stream.width, stream.height];
  }
  const record: AssetRecord = {
    id: randomUUID(), projectId, kind, name, path: filePath, sizeBytes: fs.statSync(filePath).size, durationMs, loudnessLufs, width, height, description: "",
  };
  if (kind === "broll")
    await run("ffmpeg", [
      "-nostdin", "-v", "error", "-y", "-ss", String(Math.min(1, durationMs / 4000)), "-i", filePath, "-frames:v", "1",
      "-vf", "scale=320:-2", "-q:v", "5", assetPosterPath(record),
    ]).catch(() => {
      throw unreadable();
    });
  // The project may have been deleted while the file was still arriving.
  if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) {
    fs.rmSync(assetPosterPath(record), { force: true });
    throw new Error("That project no longer exists.");
  }
  db.prepare(
    `INSERT INTO assets (id, project_id, kind, name, path, size_bytes, duration_ms, loudness_lufs, width, height, description, created_at)
     VALUES (@id, @projectId, @kind, @name, @path, @sizeBytes, @durationMs, @loudnessLufs, @width, @height, @description, @now)`,
  ).run({ ...record, now: Date.now() });
  return record;
}

export function describeAsset(id: string, description: string) {
  db.prepare("UPDATE assets SET description = ? WHERE id = ?").run(description, id);
  return getAsset(id);
}

export function deleteAsset(id: string) {
  const record = getAsset(id);
  if (!record) return;
  db.prepare("DELETE FROM assets WHERE id = ?").run(id);
  for (const file of [record.path, assetPosterPath(record)]) fs.rm(file, { force: true }, () => {});
}
/** Remove the files of a project's library; the rows go with the project. */
export function deleteAssetFiles(projectId: string) {
  for (const asset of listAssets(projectId)) for (const file of [asset.path, assetPosterPath(asset)]) fs.rm(file, { force: true }, () => {});
}
