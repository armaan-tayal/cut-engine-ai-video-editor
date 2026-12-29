// Resumable uploads. The browser sends a file in chunks, each one stating the
// byte offset it starts at. The size of the partial file on disk is the only
// source of truth, so an upload can continue after a dropped connection, a
// page reload or a server restart.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { Readable } from "node:stream";
import type { AssetKind, UploadStatus, UploadTarget } from "@shared/schema";
import { AUDIO_EXTENSIONS, registerAsset } from "./assets";
import { db, dirs } from "./db";
import { MAX_UPLOAD_BYTES, VIDEO_EXTENSIONS, registerMedia } from "./media";
import { createProject } from "./projects";

/** An error with the HTTP status the route should answer with. */
export class UploadError extends Error {
  constructor(public status: number, message: string, public received?: number) {
    super(message);
  }
}
type Row = { id: string; name: string; size_bytes: number; path: string; project_id: string | null; kind: AssetKind | null };
const busy = new Set<string>();
const sizeOnDisk = (file: string) => (fs.existsSync(file) ? fs.statSync(file).size : 0);
const status = (row: Row, projectId?: string): UploadStatus => ({
  id: row.id,
  received: sizeOnDisk(row.path),
  sizeBytes: row.size_bytes,
  ...(projectId && { projectId }),
});

// Abandoned uploads are dropped after a week.
for (const row of db.prepare("SELECT * FROM uploads WHERE created_at < ?").all(Date.now() - 7 * 864e5) as Row[]) {
  fs.rmSync(row.path, { force: true });
  db.prepare("DELETE FROM uploads WHERE id = ?").run(row.id);
}

/**
 * Start an upload, or find the unfinished one for the same file. Without a
 * `target` the finished file opens a new project; with one it goes into that
 * project's library.
 */
export function startUpload(name: string, sizeBytes: number, fingerprint: string, target?: UploadTarget): UploadStatus {
  const extension = path.extname(name).toLowerCase();
  if (target) {
    if (target.kind === "broll" ? !VIDEO_EXTENSIONS.has(extension) : !AUDIO_EXTENSIONS.has(extension))
      throw new UploadError(415, target.kind === "broll" ? "Use an MP4, MOV, M4V, WebM or MKV file." : "Use an MP3, M4A, AAC, WAV, OGG, Opus or FLAC file.");
    if (!db.prepare("SELECT 1 FROM projects WHERE id = ?").get(target.projectId)) throw new UploadError(404, "That project no longer exists.");
  } else if (!VIDEO_EXTENSIONS.has(extension)) throw new UploadError(415, "Use an MP4, MOV, M4V, WebM or MKV file.");
  if (sizeBytes > MAX_UPLOAD_BYTES) throw new UploadError(413, "That file is larger than this server accepts.");
  const key = `${fingerprint}:${sizeBytes}` + (target ? `:${target.kind}:${target.projectId}` : "");
  const existing = db.prepare("SELECT * FROM uploads WHERE fingerprint = ?").get(key) as Row | undefined;
  if (existing) return status(existing);
  const id = randomUUID();
  const row: Row = {
    id, name: path.basename(name), size_bytes: sizeBytes, path: path.join(dirs.uploads, id + extension),
    project_id: target?.projectId ?? null, kind: target?.kind ?? null,
  };
  fs.writeFileSync(row.path, "");
  db.prepare("INSERT INTO uploads (id, fingerprint, name, size_bytes, path, project_id, kind, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
    id, key, row.name, sizeBytes, row.path, row.project_id, row.kind, Date.now(),
  );
  return status(row);
}

export function getUpload(id: string) {
  const row = db.prepare("SELECT * FROM uploads WHERE id = ?").get(id) as Row | undefined;
  return row && status(row);
}

/** Append a chunk that starts at `offset`. The last chunk turns the upload into a project. */
export async function appendChunk(id: string, offset: number, body: Readable): Promise<UploadStatus> {
  const row = db.prepare("SELECT * FROM uploads WHERE id = ?").get(id) as Row | undefined;
  if (!row) throw new UploadError(404, "That upload no longer exists. Choose the file again.");
  if (busy.has(id)) throw new UploadError(409, "Another chunk of this upload is still arriving.");
  const received = sizeOnDisk(row.path);
  if (offset !== received) throw new UploadError(409, "The chunk does not start where the upload stopped.", received);
  busy.add(id);
  try {
    let written = received;
    await pipeline(
      body,
      async function* (source) {
        for await (const chunk of source) {
          written += chunk.length;
          if (written > row.size_bytes) throw new UploadError(413, "More data arrived than the file size announced.");
          yield chunk;
        }
      },
      fs.createWriteStream(row.path, { flags: "r+", start: received }),
    );
    if (written < row.size_bytes) return status(row);
    // Complete: move it into the library and open a project on it, or add it to the project it was meant for.
    const finalPath = path.join(row.project_id ? dirs.assets : dirs.media, path.basename(row.path));
    fs.renameSync(row.path, finalPath);
    db.prepare("DELETE FROM uploads WHERE id = ?").run(id);
    try {
      if (row.project_id && row.kind) {
        const asset = await registerAsset(row.project_id, row.kind, finalPath, row.name);
        return { id, received: row.size_bytes, sizeBytes: row.size_bytes, assetId: asset.id };
      }
      const media = await registerMedia(finalPath, row.name);
      return { id, received: row.size_bytes, sizeBytes: row.size_bytes, projectId: createProject(media).id };
    } catch (error) {
      fs.rmSync(finalPath, { force: true });
      throw new UploadError(422, error instanceof Error ? error.message : "That file could not be read.");
    }
  } finally {
    busy.delete(id);
  }
}
