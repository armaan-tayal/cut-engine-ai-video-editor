import type { Express, Request, Response } from "express";
import type { Server } from "node:http";
import fs from "node:fs";
import {
  assetUpdateSchema, cursorRequestSchema, renameSchema, renderRequestSchema, uploadRequestSchema,
} from "@shared/schema";
import { buildCaptions, outputOffsets, toSrt, toVtt } from "@shared/captions";
import { StaleRevisionError, TimelineError, currentClips, editSchema, packTimeline } from "@shared/timeline";
import { assetInfo, assetPosterPath, deleteAsset, describeAsset, getAsset } from "./assets";
import { getIndexData, getMedia, mediaInfo, posterPath, retryIndexing, sampleMedia } from "./media";
import {
  applyProjectEdit, createProject, deleteProject, getProject, listProjects, moveProjectCursor, placedAssetId, renameProject,
} from "./projects";
import { planRequestSchema } from "@shared/plan";
import { PlannerError, planForProject, plannerInfo } from "./planner";
import { cancelJob, enqueueRender, getJob, getJobFile, projectJobs } from "./render";
import { UploadError, appendChunk, getUpload, startUpload } from "./uploads";

const id = (req: Request) => String(req.params.id);
const notFound = (res: Response, what: string) => res.status(404).json({ message: `${what} not found.` });

/** Run a timeline change and turn engine errors into HTTP answers. */
function answerEdit(res: Response, change: () => { revision: number; cursor: number } | undefined) {
  try {
    const result = change();
    result ? res.json(result) : notFound(res, "Project");
  } catch (error) {
    if (!(error instanceof TimelineError)) throw error;
    res.status(error instanceof StaleRevisionError ? 409 : 422).json({ message: error.message });
  }
}

export async function registerRoutes(httpServer: Server, app: Express): Promise<Server> {
  // ---- projects
  app.get("/api/projects", (_req, res) => res.json(listProjects()));

  app.post("/api/projects/sample", async (_req, res) => {
    try {
      res.status(201).json(createProject(await sampleMedia(), "Sample conversation"));
    } catch (error) {
      console.error("sample clip failed:", error);
      res.status(500).json({ message: "The sample clip could not be created. Check that FFmpeg is installed." });
    }
  });

  app.get("/api/projects/:id", (req, res) => {
    const detail = getProject(id(req));
    detail ? res.json({ ...detail, timeline: packTimeline(detail.timeline) }) : notFound(res, "Project");
  });

  app.patch("/api/projects/:id", (req, res) => {
    const parsed = renameSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Give the project a name of 1 to 80 characters." });
    const project = renameProject(id(req), parsed.data.name);
    project ? res.json(project) : notFound(res, "Project");
  });

  app.delete("/api/projects/:id", (req, res) => {
    deleteProject(id(req));
    res.status(204).end();
  });

  app.post("/api/projects/:id/edits", (req, res) => {
    const parsed = editSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "The edit is not valid." });
    // Music and B-roll can only come from this project's own library.
    const mine = (assetId: string, kind: string) => {
      const asset = getAsset(assetId);
      return asset?.projectId === id(req) && asset.kind === kind ? asset : undefined;
    };
    for (const op of parsed.data.operations) {
      if (op.type === "set_music" && op.assetId && !mine(op.assetId, "music"))
        return res.status(422).json({ message: "That music file is no longer in this project." });
      if (op.type !== "add_overlay" && op.type !== "move_overlay") continue;
      const assetId = op.type === "add_overlay" ? op.assetId : placedAssetId(id(req), op.overlayId);
      // An unknown placement is reported by the timeline itself.
      if (!assetId) continue;
      const asset = mine(assetId, "broll");
      if (!asset) return res.status(422).json({ message: "That B-roll clip is no longer in this project." });
      if (op.offsetMs + op.endMs - op.startMs > asset.durationMs)
        return res.status(422).json({ message: "That is longer than the B-roll clip itself." });
    }
    answerEdit(res, () => applyProjectEdit(id(req), parsed.data));
  });

  app.post("/api/projects/:id/cursor", (req, res) => {
    const parsed = cursorRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "The request is not valid." });
    answerEdit(res, () => moveProjectCursor(id(req), parsed.data.baseRevision, parsed.data.cursor));
  });

  // ---- AI planner. A plan is only a proposal; applying it is an ordinary edit.
  app.get("/api/planner", (_req, res) => res.json(plannerInfo()));

  app.post("/api/projects/:id/plans", async (req, res) => {
    const parsed = planRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Write an instruction of 3 to 500 characters." });
    // Stop paying for the model if the browser gives up.
    const abort = new AbortController();
    res.on("close", () => !res.writableEnded && abort.abort());
    try {
      const plan = await planForProject(id(req), parsed.data.instruction, abort.signal);
      plan ? res.json(plan) : notFound(res, "Project");
    } catch (error) {
      if (!(error instanceof PlannerError)) throw error;
      if (!res.destroyed) res.status(error.status).json({ message: error.message });
    }
  });

  // ---- uploads
  app.post("/api/uploads", (req, res) => {
    const parsed = uploadRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "The upload request is not valid." });
    try {
      res.json(startUpload(parsed.data.name, parsed.data.sizeBytes, parsed.data.fingerprint, parsed.data.target));
    } catch (error) {
      if (!(error instanceof UploadError)) throw error;
      res.status(error.status).json({ message: error.message });
    }
  });

  app.get("/api/uploads/:id", (req, res) => {
    const upload = getUpload(id(req));
    upload ? res.json(upload) : notFound(res, "Upload");
  });

  // The chunk is the raw request body, so it streams straight to disk.
  app.patch("/api/uploads/:id", async (req, res) => {
    try {
      res.json(await appendChunk(id(req), Number(req.query.offset), req));
    } catch (error) {
      if (res.headersSent || res.destroyed) return;
      if (error instanceof UploadError)
        return res.status(error.status).json({ message: error.message, received: error.received });
      // The connection dropped mid-chunk; the browser asks where to resume.
      res.status(400).json({ message: "The chunk did not arrive completely." });
    }
  });

  // ---- project library (music and B-roll)
  app.get("/api/assets/:id/poster", (req, res) => {
    const asset = getAsset(id(req));
    asset && fs.existsSync(assetPosterPath(asset)) ? res.sendFile(assetPosterPath(asset), { dotfiles: "allow" }) : res.status(404).end();
  });

  app.patch("/api/assets/:id", (req, res) => {
    const parsed = assetUpdateSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "Keep the description under 200 characters." });
    const asset = describeAsset(id(req), parsed.data.description);
    asset ? res.json(assetInfo(asset)) : notFound(res, "File");
  });

  app.get("/api/assets/:id/file", (req, res) => {
    const asset = getAsset(id(req));
    asset ? res.sendFile(asset.path, { dotfiles: "allow" }) : res.status(404).end();
  });

  // Steps in the history that used the file simply play without it afterwards.
  app.delete("/api/assets/:id", (req, res) => {
    deleteAsset(id(req));
    res.status(204).end();
  });

  // ---- media
  // Captions of the current cut as a file, timed to match an export of it.
  app.get("/api/projects/:id/captions.:format", (req, res) => {
    const detail = getProject(id(req));
    const media = detail && getMedia(detail.media.id);
    const format = String(req.params.format);
    if (!detail || !media || (format !== "srt" && format !== "vtt")) return notFound(res, "Captions");
    const words = JSON.parse(getIndexData(media.id, "transcript") ?? "{}").words;
    if (!words?.length) return res.status(409).json({ message: "This video has no transcript yet, so there are no captions." });
    const clips = currentClips(detail.timeline);
    const cues = buildCaptions(words, clips, outputOffsets(clips, media.fpsNum, media.fpsDen));
    res
      .attachment(`${detail.project.name.replace(/[^\w .-]+/g, "_")}.${format}`)
      .type(format === "srt" ? "application/x-subrip" : "text/vtt")
      .send(format === "srt" ? toSrt(cues) : toVtt(cues));
  });

  app.get("/api/media/:id", (req, res) => {
    const record = getMedia(id(req));
    record ? res.json(mediaInfo(record)) : notFound(res, "Video");
  });

  app.get("/api/media/:id/index/:kind", (req, res) => {
    const data = getIndexData(id(req), String(req.params.kind));
    data ? res.type("json").send(data) : notFound(res, "Index");
  });

  // Run again whatever part of the analysis failed.
  app.post("/api/media/:id/reindex", (req, res) => {
    const info = retryIndexing(id(req));
    info ? res.json(info) : notFound(res, "Video");
  });

  // Range requests are handled by sendFile, so the browser can seek.
  app.get("/api/media/:id/file", (req, res) => {
    const record = getMedia(id(req));
    record ? res.sendFile(record.path, { dotfiles: "allow" }) : res.status(404).end();
  });

  app.get("/api/media/:id/poster", (req, res) => {
    const file = posterPath(id(req));
    fs.existsSync(file) ? res.sendFile(file, { dotfiles: "allow", maxAge: "1d" }) : res.status(404).end();
  });

  // ---- renders
  app.post("/api/renders", (req, res) => {
    const parsed = renderRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ message: "The render request is not valid." });
    const result = enqueueRender(parsed.data);
    // 202 for a new job, 200 for one this project already had of the same cut.
    typeof result === "string" ? res.status(409).json({ message: result }) : res.status(result.reused ? 200 : 202).json(result.job);
  });

  // The latest exports of a project, newest first: how the browser finds an
  // export again after a reload or a restart of the server.
  app.get("/api/projects/:id/renders", (req, res) => res.json(projectJobs(id(req))));

  app.get("/api/renders/:id", (req, res) => {
    const job = getJob(id(req));
    job ? res.json(job) : notFound(res, "Render");
  });

  app.delete("/api/renders/:id", (req, res) => {
    cancelJob(id(req));
    res.status(204).end();
  });

  app.get("/api/renders/:id/file", (req, res) => {
    const file = getJobFile(id(req));
    file ? res.download(file.path, file.name, { dotfiles: "allow" }) : res.status(404).end();
  });

  return httpServer;
}
