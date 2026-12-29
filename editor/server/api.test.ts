// Tests of the server through its HTTP interface, the way the browser uses
// it: a real upload, real edits and a real export on a spare port, against a
// throwaway data folder. The video has no sound, so no speech model is needed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cut-engine-api-"));
process.env.MEDIA_DIR = dataDir;
const { db, dirs } = await import("./db");
const { buildApp } = await import("./http");
const render = await import("./render");

let base = "";
let close = () => {};
before(async () => {
  const { httpServer } = await buildApp({ quiet: true });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
  close = () => httpServer.close();
});
after(() => {
  close();
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const call = async (method: string, url: string, body?: unknown) => {
  const raw = body instanceof Uint8Array || typeof body === "string";
  const response = await fetch(base + url, {
    method,
    ...(body !== undefined && { body: raw ? (body as BodyInit) : JSON.stringify(body) }),
    headers: body === undefined ? {} : { "content-type": raw && typeof body !== "string" ? "application/octet-stream" : "application/json" },
  });
  const type = response.headers.get("content-type") ?? "";
  return { status: response.status, type, json: type.includes("json") ? ((await response.json()) as any) : undefined, response };
};
const until = async <T>(read: () => Promise<T>, settled: (value: T) => boolean, what: string) => {
  for (let i = 0; i < 400; i++) {
    const value = await read();
    if (settled(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
};
const unfinished = (job: { status: string }) => job.status === "queued" || job.status === "rendering";
const probe = (file: string) =>
  JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", file]).toString()).streams as {
    codec_type: string;
    duration: string;
  }[];

/** A 320×180 test picture at 25 frames a second, without sound. */
function makeVideo(file: string, seconds: number, extra: string[] = []) {
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", `testsrc2=size=320x180:rate=25:duration=${seconds}`, "-pix_fmt", "yuv420p", ...extra, file]);
}
let ffmpeg = true;
try {
  execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
} catch {
  ffmpeg = false;
}

test("mistakes are answered in JSON with a message, never with the page", async () => {
  const cases: [string, string, unknown, number][] = [
    ["GET", "/api/nothing-here", undefined, 404],
    ["POST", "/api/projects/unknown/nothing", {}, 404],
    ["GET", "/api/projects/00000000-0000-4000-8000-000000000000", undefined, 404],
    ["PATCH", "/api/projects/00000000-0000-4000-8000-000000000000", { name: "" }, 400],
    ["POST", "/api/projects/00000000-0000-4000-8000-000000000000/edits", { operations: "split" }, 400],
    ["POST", "/api/projects/00000000-0000-4000-8000-000000000000/edits", { baseRevision: 0, label: "Split", operations: [{ type: "split", atMs: 5 }] }, 404],
    ["POST", "/api/projects/00000000-0000-4000-8000-000000000000/plans", { instruction: "a" }, 400],
    ["POST", "/api/uploads", { name: "notes.txt", sizeBytes: 10, fingerprint: "notes" }, 415],
    ["GET", "/api/uploads/unknown", undefined, 404],
    ["POST", "/api/renders", { mediaId: "nope" }, 400],
    ["POST", "/api/renders", { mediaId: "00000000-0000-4000-8000-000000000000", clips: [{ startMs: 0, endMs: 1000 }] }, 409],
    ["GET", "/api/renders/unknown", undefined, 404],
    ["POST", "/api/media/unknown/reindex", undefined, 404],
    ["POST", "/api/projects/x/edits", "{ this is not json", 400],
  ];
  for (const [method, url, body, status] of cases) {
    const answer = await call(method, url, body);
    assert.equal(answer.status, status, `${method} ${url}`);
    assert.ok(answer.type.includes("application/json"), `${method} ${url} answered ${answer.type}`);
    assert.ok(typeof answer.json.message === "string" && answer.json.message.length > 8, `${method} ${url} has no message`);
  }
  // Deleting what is not there is not an error.
  assert.equal((await call("DELETE", "/api/projects/unknown")).status, 204);
  assert.equal((await call("DELETE", "/api/renders/unknown")).status, 204);
  assert.deepEqual((await call("GET", "/api/projects")).json, []);
});

test("upload, edit, undo, export, download and delete, all over HTTP", async (t) => {
  if (!ffmpeg) return t.skip("FFmpeg is not installed");
  const source = path.join(dataDir, "source.mp4");
  makeVideo(source, 4);
  const data = fs.readFileSync(source);

  // Upload in two chunks; a chunk at the wrong place is refused and says where to go on.
  const upload = (await call("POST", "/api/uploads", { name: "walk.mp4", sizeBytes: data.length, fingerprint: "walk" })).json;
  const half = Math.floor(data.length / 2);
  assert.equal((await call("PATCH", `/api/uploads/${upload.id}?offset=0`, data.subarray(0, half))).json.received, half);
  const wrong = await call("PATCH", `/api/uploads/${upload.id}?offset=5`, data.subarray(5, 50));
  assert.equal(wrong.status, 409);
  assert.equal(wrong.json.received, half);
  assert.equal((await call("GET", `/api/uploads/${upload.id}`)).json.received, half);
  const { projectId } = (await call("PATCH", `/api/uploads/${upload.id}?offset=${half}`, data.subarray(half))).json;
  assert.ok(projectId);

  const detail = (await call("GET", `/api/projects/${projectId}`)).json;
  assert.equal(detail.project.name, "walk");
  assert.equal(detail.media.durationMs, 4000);
  assert.equal(detail.media.hasAudio, false);
  const mediaId: string = detail.media.id;

  // The analysis runs in the background and settles on its own.
  const media = await until(
    async () => (await call("GET", `/api/media/${mediaId}`)).json,
    (info) => Object.values(info.index).every((index: any) => index.status !== "pending" && index.status !== "running"),
    "the analysis",
  );
  assert.deepEqual(
    Object.fromEntries(Object.entries(media.index).map(([kind, index]: [string, any]) => [kind, index.status])),
    { levels: "ready", scenes: "ready", transcript: "skipped", speakers: "skipped" },
  );
  assert.equal((await call("GET", `/api/media/${mediaId}/index/scenes`)).status, 200);
  assert.equal((await call("GET", `/api/media/${mediaId}/poster`)).status, 200);
  // The browser seeks with range requests.
  const range = await fetch(`${base}/api/media/${mediaId}/file`, { headers: { range: "bytes=0-99" } });
  assert.equal(range.status, 206);
  assert.equal((await range.arrayBuffer()).byteLength, 100);
  // Nothing failed, so asking for the analysis again changes nothing.
  assert.equal((await call("POST", `/api/media/${mediaId}/reindex`)).json.index.levels.status, "ready");

  // Edits: a split, a removal, an edit against an old revision, an impossible edit, undo.
  const edits = `/api/projects/${projectId}/edits`;
  assert.deepEqual((await call("POST", edits, { baseRevision: 0, label: "Split", operations: [{ type: "split", atMs: 1000 }] })).json, { revision: 1, cursor: 1 });
  const removed = await call("POST", edits, { baseRevision: 1, label: "Removed a second", operations: [{ type: "remove_ranges", ranges: [{ startMs: 2000, endMs: 3000 }] }] });
  assert.deepEqual(removed.json, { revision: 2, cursor: 2 });
  assert.equal((await call("POST", edits, { baseRevision: 1, label: "Late", operations: [{ type: "split", atMs: 500 }] })).status, 409);
  assert.equal((await call("POST", edits, { baseRevision: 2, label: "Outside", operations: [{ type: "split", atMs: 999999 }] })).status, 422);
  assert.equal((await call("POST", edits, { baseRevision: 2, label: "Music", operations: [{ type: "set_music", assetId: "00000000-0000-4000-8000-000000000000", volumeDb: -14, duck: true }] })).status, 422);
  const undone = (await call("POST", `/api/projects/${projectId}/cursor`, { baseRevision: 2, cursor: 1 })).json;
  assert.deepEqual(undone, { revision: 3, cursor: 1 });
  assert.deepEqual((await call("POST", `/api/projects/${projectId}/cursor`, { baseRevision: 3, cursor: 2 })).json, { revision: 4, cursor: 2 });
  const edited = (await call("GET", `/api/projects/${projectId}`)).json;
  assert.equal(edited.project.durationMs, 3000);
  assert.equal(edited.project.editCount, 2);
  assert.equal((await call("PATCH", `/api/projects/${projectId}`, { name: "A walk" })).json.name, "A walk");
  // No transcript, so no caption file.
  assert.equal((await call("GET", `/api/projects/${projectId}/captions.srt`)).status, 409);

  // Export the cut and download it.
  const request = { mediaId, projectId, clips: [{ startMs: 0, endMs: 1000 }, { startMs: 1000, endMs: 2000 }, { startMs: 3000, endMs: 4000 }] };
  const started = await call("POST", "/api/renders", request);
  assert.equal(started.status, 202);
  const job = await until(async () => (await call("GET", `/api/renders/${started.json.id}`)).json, (job) => !unfinished(job), "the export");
  assert.equal(job.status, "done", job.error);
  assert.equal(job.outputDurationMs, 3000);
  assert.equal(job.projectId, projectId);
  const download = await fetch(`${base}/api/renders/${job.id}/file`);
  assert.equal(download.status, 200);
  assert.match(download.headers.get("content-disposition") ?? "", /attachment; filename="walk-edit\.mp4"/);
  const file = path.join(dataDir, "download.mp4");
  fs.writeFileSync(file, Buffer.from(await download.arrayBuffer()));
  const streams = probe(file);
  assert.deepEqual(streams.map((stream) => stream.codec_type), ["video"]);
  assert.ok(Math.abs(Number(streams[0].duration) - 3) < 0.03, streams[0].duration);

  // The same cut again gives the finished export back; `fresh` renders anew; a waiting one can be cancelled.
  const again = await call("POST", "/api/renders", request);
  assert.equal(again.status, 200);
  assert.equal(again.json.id, job.id);
  const fresh = await call("POST", "/api/renders", { ...request, fresh: true });
  assert.equal(fresh.status, 202);
  assert.notEqual(fresh.json.id, job.id);
  assert.equal((await call("DELETE", `/api/renders/${fresh.json.id}`)).status, 204);
  assert.equal((await call("GET", `/api/renders/${fresh.json.id}`)).json.status, "cancelled");
  assert.equal((await call("GET", `/api/renders/${fresh.json.id}/file`)).status, 404);
  const listed = (await call("GET", `/api/projects/${projectId}/renders`)).json;
  assert.deepEqual(listed.map((job: any) => job.status), ["cancelled", "done"]);
  // A different cut is a different export.
  const other = await call("POST", "/api/renders", { ...request, clips: request.clips.slice(0, 1) });
  assert.equal(other.status, 202);
  await until(async () => (await call("GET", `/api/renders/${other.json.id}`)).json, (job) => !unfinished(job), "the second export");

  // Deleting the project takes its video, its exports and their files with it.
  assert.equal((await call("DELETE", `/api/projects/${projectId}`)).status, 204);
  assert.equal((await call("GET", `/api/projects/${projectId}`)).status, 404);
  assert.equal((await call("GET", `/api/media/${mediaId}`)).status, 404);
  assert.equal((await call("GET", `/api/renders/${job.id}`)).status, 404);
  assert.deepEqual(fs.readdirSync(dirs.renders), []);
  await until(async () => fs.readdirSync(dirs.media), (files) => files.length === 0, "the video file to be removed");
});

test("an export interrupted by a restart goes on and keeps the segments it had finished", async (t) => {
  if (!ffmpeg) return t.skip("FFmpeg is not installed");
  const file = path.join(dirs.media, "long.mp4");
  makeVideo(file, 6);
  db.prepare(
    `INSERT INTO media (id, name, path, size_bytes, duration_ms, width, height, fps_num, fps_den, has_audio, sample, created_at)
     VALUES ('long', 'long.mp4', ?, 1, 6000, 320, 180, 25, 1, 0, 0, 0)`,
  ).run(file);
  // What a server stopped in the middle of a render leaves behind: a job on
  // record as rendering, one whole segment and one half-written file. The
  // whole segment is made one second long although its clip is two, so the
  // length of the result shows whether it was kept or encoded again.
  const id = "11111111-1111-4111-8111-111111111111";
  const request = { mediaId: "long", clips: [{ startMs: 0, endMs: 2000 }, { startMs: 3000, endMs: 5000 }] };
  const job = { id, status: "rendering", progress: 0.33, clipCount: 2, outputDurationMs: 4000, fileName: "long-edit.mp4", createdAt: Date.now() - 5000 };
  db.prepare("INSERT INTO renders (id, project_id, fingerprint, request, job, status, created_at) VALUES (?, NULL, 'x', ?, ?, 'rendering', ?)").run(
    id, JSON.stringify(request), JSON.stringify(job), job.createdAt,
  );
  const segments = path.join(dirs.renders, `segments-${id}`);
  fs.mkdirSync(segments);
  makeVideo(path.join(segments, "seg-00000.mov"), 1, ["-c:v", "libx264", "-preset", "veryfast"]);
  fs.writeFileSync(path.join(segments, "part-1.mov"), "half a file");
  // Left over from jobs nobody knows any more.
  fs.writeFileSync(path.join(dirs.renders, "22222222-2222-4222-8222-222222222222.mp4"), "orphan");
  fs.mkdirSync(path.join(dirs.renders, "segments-22222222-2222-4222-8222-222222222222"));

  render.resumeRenders();
  assert.deepEqual(fs.readdirSync(dirs.renders).sort(), [`segments-${id}`]);
  const done = await until(async () => (await call("GET", `/api/renders/${id}`)).json, (job) => !unfinished(job), "the resumed export");
  assert.equal(done.status, "done", done.error);
  const streams = probe(path.join(dirs.renders, `${id}.mp4`));
  assert.ok(Math.abs(Number(streams[0].duration) - 3) < 0.03, `expected the kept 1 s segment plus 2 s, got ${streams[0].duration}`);
  assert.equal(fs.existsSync(segments), false);
  assert.equal((db.prepare("SELECT status FROM renders WHERE id = ?").get(id) as any).status, "done");
});

test("a failed export says why", async (t) => {
  if (!ffmpeg) return t.skip("FFmpeg is not installed");
  const file = path.join(dirs.media, "gone.mp4");
  makeVideo(file, 2);
  db.prepare(
    `INSERT INTO media (id, name, path, size_bytes, duration_ms, width, height, fps_num, fps_den, has_audio, sample, created_at)
     VALUES ('33333333-3333-4333-8333-333333333333', 'gone.mp4', ?, 1, 2000, 320, 180, 25, 1, 0, 0, 0)`,
  ).run(file);
  fs.rmSync(file);
  const started = await call("POST", "/api/renders", { mediaId: "33333333-3333-4333-8333-333333333333", clips: [{ startMs: 0, endMs: 1000 }] });
  assert.equal(started.status, 202);
  const job = await until(async () => (await call("GET", `/api/renders/${started.json.id}`)).json, (job) => !unfinished(job), "the failing export");
  assert.equal(job.status, "failed");
  assert.match(job.error, /no longer on the server/);
  assert.equal((await call("GET", `/api/renders/${job.id}/file`)).status, 404);
});
