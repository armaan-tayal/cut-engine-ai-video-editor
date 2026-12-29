// Tests for the parts of the server that hold state: the edit log, resumable
// uploads and the way audio is cut up for the speech model. They run against
// a throwaway data folder.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import { StaleRevisionError, currentClips, durationOf } from "@shared/timeline";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cut-engine-test-"));
process.env.MEDIA_DIR = dataDir;
const { db, dirs } = await import("./db");
const { planSpeechSegments, getMedia } = await import("./media");
const projects = await import("./projects");
const uploads = await import("./uploads");
after(() => {
  db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

function addMedia(id: string, durationMs = 60000) {
  const file = path.join(dirs.media, `${id}.mp4`);
  fs.writeFileSync(file, "not a real video");
  db.prepare(
    `INSERT INTO media (id, name, path, size_bytes, duration_ms, width, height, fps_num, fps_den, has_audio, sample, created_at)
     VALUES (?, 'talk.mp4', ?, 16, ?, 1280, 720, 30, 1, 1, 0, 0)`,
  ).run(id, file, durationMs);
  return getMedia(id)!;
}

test("a project is rebuilt from its edit log after a restart", () => {
  const project = projects.createProject(addMedia("m1"));
  assert.equal(project.name, "talk");
  const edit = (revision: number, label: string, atMs: number) =>
    projects.applyProjectEdit(project.id, { baseRevision: revision, label, operations: [{ type: "split", atMs }] })!;
  edit(0, "Split 1", 10000);
  edit(1, "Split 2", 20000);
  const third = edit(2, "Split 3", 30000);
  // Undo twice, then edit: the two undone steps are replaced.
  projects.moveProjectCursor(project.id, third.revision, 1);
  const replaced = projects.applyProjectEdit(project.id, {
    baseRevision: third.revision + 1,
    label: "Removed the opening",
    operations: [{ type: "remove_ranges", ranges: [{ startMs: 0, endMs: 5000 }] }],
  })!;
  const undone = projects.moveProjectCursor(project.id, replaced.revision, 1)!;
  const before = projects.getProject(project.id)!;

  projects.dropTimelineCache();
  const after = projects.getProject(project.id)!;
  assert.deepEqual(after.timeline.entries, before.timeline.entries);
  assert.deepEqual(after.timeline.entries.map((entry) => entry.label), ["Imported video", "Split 1", "Removed the opening"]);
  assert.equal(after.timeline.cursor, 1);
  assert.equal(durationOf(currentClips(after.timeline)), 60000);
  assert.equal(after.project.editCount, 2);

  // Redo after the restart reaches the same clips, with the same ids.
  projects.moveProjectCursor(project.id, after.timeline.revision, 2);
  assert.equal(projects.getProject(project.id)!.project.durationMs, 55000);
  assert.ok(undone.revision > replaced.revision);
});

test("an edit planned against an old revision is refused and changes nothing", () => {
  const project = projects.createProject(addMedia("m2"));
  projects.applyProjectEdit(project.id, { baseRevision: 0, label: "Split", operations: [{ type: "split", atMs: 1000 }] });
  assert.throws(
    () => projects.applyProjectEdit(project.id, { baseRevision: 0, label: "Late", operations: [{ type: "split", atMs: 2000 }] }),
    StaleRevisionError,
  );
  assert.throws(() => projects.moveProjectCursor(project.id, 0, 0), StaleRevisionError);
  assert.equal(projects.getProject(project.id)!.timeline.entries.length, 2);
});

test("deleting the last project of a video deletes the video", () => {
  const media = addMedia("m3");
  const first = projects.createProject(media);
  const second = projects.createProject(media, "Second cut");
  projects.deleteProject(first.id);
  assert.ok(getMedia("m3"));
  projects.deleteProject(second.id);
  assert.equal(getMedia("m3"), undefined);
  assert.equal(projects.getProject(second.id), undefined);
});

test("an upload continues from the bytes already on disk", async () => {
  const data = Buffer.alloc(3000, 7);
  const started = uploads.startUpload("clip.mp4", data.length, "clip.mp4:1");
  assert.equal(started.received, 0);
  const part = await uploads.appendChunk(started.id, 0, Readable.from([data.subarray(0, 1000)]));
  assert.equal(part.received, 1000);

  // Choosing the same file again finds the same upload.
  const resumed = uploads.startUpload("clip.mp4", data.length, "clip.mp4:1");
  assert.deepEqual(resumed, { id: started.id, received: 1000, sizeBytes: 3000 });
  // A chunk that starts at the wrong byte is refused and says where to continue.
  await assert.rejects(uploads.appendChunk(started.id, 500, Readable.from([data.subarray(500, 900)])), { status: 409, received: 1000 });
  await assert.rejects(uploads.appendChunk(started.id, 1000, Readable.from([Buffer.alloc(5000)])), { status: 413 });

  // The last byte completes it. These bytes are not a video, so it is rejected and cleaned up.
  const offset = uploads.getUpload(started.id)!.received;
  await assert.rejects(uploads.appendChunk(started.id, offset, Readable.from([data.subarray(offset)])), { status: 422 });
  assert.equal(uploads.getUpload(started.id), undefined);
  assert.deepEqual(fs.readdirSync(dirs.uploads), []);
  assert.throws(() => uploads.startUpload("notes.txt", 10, "x"), { status: 415 });
});

test("speech is cut into pieces of at most 28 seconds, at pauses", () => {
  const bucketMs = 50;
  const levels = new Uint8Array(70000 / bucketMs).fill(200);
  const quiet = (fromMs: number, toMs: number) => levels.fill(0, fromMs / bucketMs, toMs / bucketMs);
  quiet(0, 2000); // silence before the first word
  quiet(20000, 21000); // a pause
  quiet(50000, 70000); // nothing at the end
  const segments = planSpeechSegments(levels, bucketMs, 70000);
  assert.deepEqual(segments[0], { startMs: 1850, endMs: 20500 });
  assert.equal(segments[1].startMs, 20850);
  assert.ok(segments.every((segment) => segment.endMs - segment.startMs <= 28200));
  assert.ok(segments[segments.length - 1].endMs <= 50500);
  assert.deepEqual(planSpeechSegments(new Uint8Array(1000), bucketMs, 50000), []);
});

test("steps that name a clip made after an undo still load after a restart", () => {
  const project = projects.createProject(addMedia("m-ids"));
  let revision = 0;
  const edit = (label: string, operation: import("@shared/timeline").Operation) =>
    (revision = projects.applyProjectEdit(project.id, { baseRevision: revision, label, operations: [operation] })!.revision);
  edit("Split", { type: "split", atMs: 10000 });
  edit("Split again", { type: "split", atMs: 20000 });
  revision = projects.moveProjectCursor(project.id, revision, 0)!.revision;
  edit("Split elsewhere", { type: "split", atMs: 30000 });
  const made = currentClips(projects.getProject(project.id)!.timeline)[1].id;
  edit("Deleted the second half", { type: "delete", clipId: made });
  const before = projects.getProject(project.id)!.timeline;

  projects.dropTimelineCache();
  const after = projects.getProject(project.id)!.timeline;
  assert.deepEqual(after.entries, before.entries);
  assert.deepEqual(currentClips(after), [{ id: "c1", startMs: 0, endMs: 30000 }]);
});

// ---- the AI planner, with the model replaced by canned answers

const planner = await import("./planner");

function addTalk(id: string) {
  const media = addMedia(id, 20000);
  const levels = Buffer.alloc(400, 200);
  for (const [from, to] of [[0, 1000], [2000, 4000], [6000, 8000], [10000, 20000]]) levels.fill(0, from / 50, to / 50);
  const word = (t: string, s: number, e: number) => ({ t, s, e });
  const words = [
    word("Hello", 1100, 1500), word("there.", 1500, 2000),
    word("This", 4200, 4500), word("is", 4500, 4800), word("the", 4800, 5100), word("point.", 5100, 6000),
    word("And", 8150, 8500), word("this", 8500, 9000), word("is", 9000, 9400), word("extra.", 9400, 10000),
  ];
  const put = db.prepare("INSERT OR REPLACE INTO media_index (media_id, kind, status, progress, version, data) VALUES (?, ?, 'ready', 1, 1, ?)");
  put.run(id, "levels", JSON.stringify({ bucketMs: 50, levels: levels.toString("base64") }));
  put.run(id, "transcript", JSON.stringify({ words }));
  put.run(id, "scenes", JSON.stringify({ cuts: [] }));
  return projects.createProject(getMedia(id)!);
}
const answers = (...replies: string[]) => {
  const seen: string[] = [];
  const ask: import("./planner").Ask = async (_system, turns) => {
    seen.push(turns[turns.length - 1].content);
    return replies[Math.min(seen.length, replies.length) - 1];
  };
  return { ask, seen };
};

test("a plan from the model is checked, applied as one AI edit, and survives a restart", async () => {
  const project = addTalk("talk1");
  const good = JSON.stringify({ summary: "Removes the extra sentence.", targetSeconds: null, cuts: [{ from: 6, to: 9, reason: "Not needed" }] });
  // The answer may come wrapped in prose or a code fence.
  const { ask, seen } = answers("Here is the plan:\n```json\n" + good + "\n```");
  const plan = (await planner.planForProject(project.id, "Remove the extra sentence", undefined, ask))!;
  assert.match(seen[0], /6:And 7:this 8:is 9:extra\./);
  assert.equal(plan.source, "ai");
  assert.equal(plan.label, "AI: Remove the extra sentence");
  assert.deepEqual(plan.cuts.map((cut) => [cut.kind, cut.startMs, cut.endMs, cut.text]), [["words", 6200, 20000, "And this is extra."]]);
  // Planning alone changes nothing.
  const before = projects.getProject(project.id)!;
  assert.equal(before.timeline.revision, 0);

  const { planOperation } = await import("@shared/plan");
  const operation = planOperation(currentClips(before.timeline), plan.cuts)!;
  const applied = projects.applyProjectEdit(project.id, { baseRevision: 0, label: plan.label, operations: [operation], by: "ai" })!;
  projects.dropTimelineCache();
  const reloaded = projects.getProject(project.id)!;
  assert.equal(reloaded.timeline.entries.length, 2);
  assert.equal(reloaded.timeline.entries[1].by, "ai");
  assert.equal(reloaded.timeline.entries[0].by, undefined);
  assert.equal(durationOf(currentClips(reloaded.timeline)), 6200);
  // One undo restores exactly what was there.
  projects.moveProjectCursor(project.id, applied.revision, 0);
  assert.deepEqual(currentClips(projects.getProject(project.id)!.timeline), currentClips(before.timeline));
  assert.equal(planner.plannerInfo().runs, 1);
});

test("the planner is told who is speaking once the voices have been compared", async () => {
  const project = addTalk("talk-voices");
  const reply = JSON.stringify({ summary: "Removes what the second speaker says.", targetSeconds: null, cuts: [{ from: 2, to: 5, reason: "Speaker 2" }] });
  const first = answers(reply);
  await planner.planForProject(project.id, "Remove everything the second speaker says", undefined, first.ask);
  assert.doesNotMatch(first.seen[0], /Speaker \d:/);
  db.prepare("INSERT OR REPLACE INTO media_index (media_id, kind, status, progress, version, data) VALUES ('talk-voices', 'speakers', 'ready', 1, 1, ?)").run(
    JSON.stringify({ count: 2, spans: [{ from: 0, to: 1, speaker: 1 }, { from: 2, to: 5, speaker: 2 }, { from: 6, to: 9, speaker: 1 }] }),
  );
  const second = answers(reply);
  const plan = (await planner.planForProject(project.id, "Remove everything the second speaker says", undefined, second.ask))!;
  assert.match(second.seen[0], /Speaker 1: 0:Hello 1:there\./);
  assert.match(second.seen[0], /Speaker 2: 2:This 3:is 4:the 5:point\./);
  assert.match(second.seen[0], /Speaker 1: .*6:And 7:this 8:is 9:extra\./);
  assert.deepEqual(plan.cuts.map((cut) => cut.text), ["This is the point."]);
  // Speakers made for another transcript are ignored rather than shown on the wrong words.
  db.prepare("UPDATE media_index SET data = ? WHERE media_id = 'talk-voices' AND kind = 'speakers'").run(
    JSON.stringify({ count: 2, spans: [{ from: 0, to: 1, speaker: 1 }, { from: 2, to: 30, speaker: 2 }] }),
  );
  const third = answers(reply);
  await planner.planForProject(project.id, "Remove everything the second speaker says", undefined, third.ask);
  assert.doesNotMatch(third.seen[0], /Speaker \d:/);
});

test("a broken answer from the model fails with a clear message and leaves the timeline alone", async () => {
  const project = addTalk("talk2");
  const failing = async (...replies: string[]) => {
    const { ask, seen } = answers(...replies);
    await assert.rejects(planner.planForProject(project.id, "Remove the extra sentence", undefined, ask), (error: any) => {
      assert.ok(error instanceof planner.PlannerError);
      assert.equal(error.status, 424);
      assert.match(error.message, /Nothing was changed/);
      return true;
    });
    return seen;
  };
  // Not JSON at all: asked once more, told why, then given up.
  const seen = await failing("I would remove the last sentence.");
  assert.equal(seen.length, 2);
  assert.match(seen[1], /cannot be used/);
  await failing('{"summary": "x", "cuts": "all of it"}'); // wrong shape
  await failing('{"summary": "x", "targetSeconds": null, "cuts": [{"from": 3, "to": 99, "reason": "x"}]}'); // words that do not exist
  await failing('{"summary": "x", "targetSeconds": null, "cuts": [{"gap": "P7", "reason": "x"}]}'); // a pause that does not exist
  await failing('{"summary": "x", "targetSeconds": null, "cuts": [{"from": 0, "to": 9, "reason": "x"}]}'); // would remove everything
  // A broken first answer followed by a good one is accepted.
  const fixed = answers("Sure.", '{"summary": "Removes the greeting.", "targetSeconds": null, "cuts": [{"from": 0, "to": 1, "reason": "x"}]}');
  const plan = (await planner.planForProject(project.id, "Remove the greeting", undefined, fixed.ask))!;
  assert.equal(plan.cuts.length, 1);
  // The model being unreachable is reported the same way.
  await assert.rejects(planner.planForProject(project.id, "Remove the greeting", undefined, async () => { throw new Error("socket hang up"); }), { status: 424 });
  // An account without credits is named as such, because trying again will not help.
  const broke = Object.assign(new Error("402 insufficient_credits_error"), { status: 402 });
  await assert.rejects(planner.planForProject(project.id, "Remove the greeting", undefined, async () => { throw broke; }), { status: 424, message: /out of credits\. Nothing was changed/ });
  assert.match(planner.refusal(Object.assign(new Error("x"), { status: 429 })), /slow down/);
  assert.match(planner.refusal(Object.assign(new Error("x"), { status: 401 })), /key/);

  const detail = projects.getProject(project.id)!;
  assert.equal(detail.timeline.revision, 0);
  assert.deepEqual(currentClips(detail.timeline), [{ id: "c1", startMs: 0, endMs: 20000 }]);
  assert.equal(await planner.planForProject("no-such-project", "Remove the greeting", undefined, fixed.ask), undefined);
});

test("a plan that misses the length asked for is sent back once with the numbers", async () => {
  const project = addTalk("talk3");
  const first = '{"summary": "Cuts the greeting.", "targetSeconds": 2, "cuts": [{"from": 0, "to": 1, "reason": "x"}]}';
  const second = '{"summary": "Keeps only the point.", "targetSeconds": 2, "cuts": [{"from": 0, "to": 1, "reason": "x"}, {"from": 6, "to": 9, "reason": "x"}]}';
  const { ask, seen } = answers(first, second);
  const plan = (await planner.planForProject(project.id, "Cut this to 2 seconds", undefined, ask))!;
  assert.equal(seen.length, 2);
  assert.match(seen[1], /seconds too long for the 2 seconds asked for/);
  assert.equal(plan.summary, "Keeps only the point.");
  assert.equal(plan.cuts.length, 2);
});

test("the planner is shown the described B-roll clips and its placements become one AI edit with the cuts", async () => {
  const project = addTalk("talk4");
  const clip = (id: string, name: string, description: string) =>
    db.prepare(
      `INSERT INTO assets (id, project_id, kind, name, path, size_bytes, duration_ms, loudness_lufs, width, height, description, created_at)
       VALUES (?, ?, 'broll', ?, ?, 10, 8000, 0, 640, 360, ?, ?)`,
    ).run(id, project.id, name, path.join(dirs.assets, `${id}.mp4`), description, Date.now());
  clip("3f0c0a52-7d1e-4b55-9a53-0d0f3a3c9b11", "blank.mp4", ""); // no description: not offered
  clip("7a1d3c44-0b1f-4e0a-8f0e-2f6f0c1f7c22", "city.mp4", "A city street at night");
  const reply = JSON.stringify({
    summary: "Removes the extra sentence and shows the city over the point.",
    targetSeconds: null,
    cuts: [{ from: 6, to: 9, reason: "Not needed" }],
    placements: [{ from: 2, to: 5, clip: "B1", reason: "The point is about the city" }],
  });
  const { ask, seen } = answers(reply);
  const plan = (await planner.planForProject(project.id, "Remove the extra sentence and add B-roll", undefined, ask))!;
  assert.match(seen[0], /B-roll clips:\nB1 \(8\.0s\): A city street at night\n\nInstruction/);
  assert.doesNotMatch(seen[0], /blank/);
  assert.deepEqual(plan.placements!.map((p) => [p.id, p.assetId, p.name, p.startMs, p.endMs]), [["b1", "7a1d3c44-0b1f-4e0a-8f0e-2f6f0c1f7c22", "city.mp4", 4200, 6000]]);

  const { planOperation, placementOperations } = await import("@shared/plan");
  const { currentExtras } = await import("@shared/timeline");
  const before = projects.getProject(project.id)!;
  const operations = [planOperation(currentClips(before.timeline), plan.cuts)!, ...placementOperations(plan.placements!)];
  const applied = projects.applyProjectEdit(project.id, { baseRevision: 0, label: plan.label, operations, by: "ai" })!;
  projects.dropTimelineCache();
  const reloaded = projects.getProject(project.id)!;
  assert.equal(reloaded.timeline.entries.length, 2);
  assert.equal(reloaded.timeline.entries[1].by, "ai");
  assert.deepEqual(currentExtras(reloaded.timeline).overlays.map((o) => [o.assetId, o.startMs, o.endMs, o.offsetMs]), [["7a1d3c44-0b1f-4e0a-8f0e-2f6f0c1f7c22", 4200, 6000, 0]]);
  // Asked again with the B-roll in place: the model is told which words are taken, and a
  // suggestion over them is left out with a note instead of being offered.
  const again = answers(JSON.stringify({ summary: "Shows the city over the point.", targetSeconds: null, cuts: [], placements: [{ from: 2, to: 5, clip: "B1", reason: "x" }] }));
  const second = (await planner.planForProject(project.id, "Add B-roll", undefined, again.ask))!;
  assert.match(again.seen[0], /Words that already have B-roll: 2 to 5\n\nInstruction/);
  assert.equal(second.placements, undefined);
  assert.match(second.note!, /^1 B-roll suggestion was left out/);
  assert.equal(plan.note, undefined);
  // One undo takes away the cut and the B-roll together.
  projects.moveProjectCursor(project.id, applied.revision, 0);
  const undone = projects.getProject(project.id)!.timeline;
  assert.deepEqual(currentExtras(undone).overlays, []);
  assert.equal(durationOf(currentClips(undone)), 20000);
  // With no described clip the model is told there are none, and a clip it invents is refused.
  const bare = addTalk("talk5");
  const none = answers(reply);
  await assert.rejects(planner.planForProject(bare.id, "Add B-roll", undefined, none.ask), { status: 424 });
  assert.match(none.seen[0], /B-roll clips:\nnone/);
});

test("an export burns in captions and cleans up the sound without changing its length", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const file = path.join(dirs.media, "real.mp4");
  try {
    execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25:duration=4",
      "-f", "lavfi", "-i", "sine=frequency=300:duration=4", "-af", "volume=0.1", "-pix_fmt", "yuv420p", "-shortest", file]);
  } catch {
    return t.skip("FFmpeg is not installed");
  }
  db.prepare(
    `INSERT INTO media (id, name, path, size_bytes, duration_ms, width, height, fps_num, fps_den, has_audio, sample, created_at)
     VALUES ('real', 'real.mp4', ?, 1, 4000, 320, 180, 25, 1, 1, 0, 0)`,
  ).run(file);
  db.prepare("INSERT INTO media_index (media_id, kind, status, data) VALUES ('real', 'transcript', 'ready', ?)").run(
    JSON.stringify({ words: [{ t: "One.", s: 200, e: 700 }, { t: "Two.", s: 2600, e: 3100 }] }),
  );
  const render = await import("./render");
  const queued = render.enqueueRender({
    mediaId: "real",
    clips: [{ startMs: 0, endMs: 1010 }, { startMs: 2500, endMs: 3500 }],
    captions: { size: "medium", position: "bottom" },
    audio: { denoise: true, normalize: true },
  });
  assert.ok(typeof queued !== "string", String(queued));
  const started = queued.job;
  let job = render.getJob(started.id)!;
  for (let i = 0; i < 300 && (job.status === "queued" || job.status === "rendering"); i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    job = render.getJob(started.id)!;
  }
  assert.equal(job.status, "done", job.error);
  assert.equal(job.captionCount, 2);
  assert.equal(job.denoised, true);
  assert.equal(job.loudness?.toLufs, -16);
  // 25 + 25 frames: both streams are exactly two seconds long.
  assert.equal(job.outputDurationMs, 2000);
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", render.getJobFile(started.id)!.path]).toString());
  for (const stream of probe.streams) assert.ok(Math.abs(Number(stream.duration) - 2) < 0.03, `${stream.codec_type} ${stream.duration}`);
});

test("music joins a project's library, is mixed into exports, and goes when the project goes", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const tone = path.join(dataDir, "bed.wav");
  const video = path.join(dirs.media, "mute.mp4");
  try {
    execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5", tone]);
    execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=25:duration=4", "-pix_fmt", "yuv420p", video]);
  } catch {
    return t.skip("FFmpeg is not installed");
  }
  db.prepare(
    `INSERT INTO media (id, name, path, size_bytes, duration_ms, width, height, fps_num, fps_den, has_audio, sample, created_at)
     VALUES ('mute', 'mute.mp4', ?, 1, 4000, 320, 180, 25, 1, 0, 0, 0)`,
  ).run(video);
  const project = projects.createProject(getMedia("mute")!);
  const data = fs.readFileSync(tone);
  const target = { projectId: project.id, kind: "music" as const };
  assert.throws(() => uploads.startUpload("bed.mp4", data.length, "bed:1", target), { status: 415 });
  assert.throws(() => uploads.startUpload("bed.wav", data.length, "bed:1", { ...target, projectId: "gone" }), { status: 404 });
  const started = uploads.startUpload("bed.wav", data.length, "bed:1", target);
  const finished = await uploads.appendChunk(started.id, 0, Readable.from([data]));
  assert.ok(finished.assetId && !finished.projectId);
  const [asset] = projects.getProject(project.id)!.assets;
  assert.deepEqual({ id: asset.id, kind: asset.kind, name: asset.name, durationMs: asset.durationMs }, { id: finished.assetId, kind: "music", name: "bed.wav", durationMs: 1500 });
  assert.ok(asset.loudnessLufs < 0 && asset.loudnessLufs > -40, String(asset.loudnessLufs));

  // Bytes that are not audio are refused and leave nothing behind.
  const junk = uploads.startUpload("junk.mp3", 2000, "junk:1", target);
  await assert.rejects(uploads.appendChunk(junk.id, 0, Readable.from([Buffer.alloc(2000, 7)])), { status: 422 });
  assert.equal(projects.getProject(project.id)!.assets.length, 1);
  assert.equal(fs.readdirSync(dirs.assets).length, 1);

  // A silent video gets the music as its soundtrack: repeated to the full length, at -16 LUFS.
  const render = await import("./render");
  const job = async (request: Parameters<typeof render.enqueueRender>[0]) => {
    const queued = render.enqueueRender(request);
    assert.ok(typeof queued !== "string", String(queued));
    const started = queued.job;
    let job = render.getJob(started.id)!;
    for (let i = 0; i < 300 && (job.status === "queued" || job.status === "rendering"); i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      job = render.getJob(started.id)!;
    }
    assert.equal(job.status, "done", job.error);
    return { job, file: render.getJobFile(started.id)!.path };
  };
  const music = { assetId: asset.id, volumeDb: -14, duck: true };
  const made = await job({ mediaId: "mute", clips: [{ startMs: 0, endMs: 4000 }], music });
  assert.deepEqual(made.job.music, { ducked: false });
  const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", made.file]).toString());
  assert.deepEqual(probe.streams.map((s: any) => s.codec_type).sort(), ["audio", "video"]);
  for (const stream of probe.streams) assert.ok(Math.abs(Number(stream.duration) - 4) < 0.03, `${stream.codec_type} ${stream.duration}`);
  const { measureLoudness, getAsset } = await import("./assets");
  assert.ok(Math.abs((await measureLoudness(made.file)) + 16) < 1.5);

  // Removed from the library: the export simply has no music. Deleting the project removes the files.
  const second = uploads.startUpload("bed2.wav", data.length, "bed2:1", target);
  const kept = (await uploads.appendChunk(second.id, 0, Readable.from([data]))).assetId!;
  (await import("./assets")).deleteAsset(asset.id);
  const without = await job({ mediaId: "mute", clips: [{ startMs: 0, endMs: 4000 }], music });
  assert.equal(without.job.music, undefined);
  const keptPath = getAsset(kept)!.path;
  projects.deleteProject(project.id);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(getAsset(kept), undefined);
  assert.equal(fs.existsSync(keptPath), false);
});
