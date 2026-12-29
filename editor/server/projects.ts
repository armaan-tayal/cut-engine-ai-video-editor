// Projects and their edit log. The log is the version history: replaying it
// with the shared engine rebuilds the timeline, so the server never trusts a
// timeline sent by the browser, only edits.
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { ProjectState, ProjectSummary } from "@shared/schema";
import {
  StaleRevisionError, applyEdit, createTimeline, currentClips, currentExtras, durationOf, jumpTo,
  type Edit, type TimelineState,
} from "@shared/timeline";
import { assetInfo, deleteAssetFiles, listAssets } from "./assets";
import { db } from "./db";
import { deleteMedia, getMedia, mediaInfo, type MediaRecord } from "./media";
import { deleteProjectRenders } from "./render";

const SUMMARY = `
  SELECT p.*, m.duration_ms AS source_duration_ms,
    (SELECT COUNT(*) FROM edits e WHERE e.project_id = p.id) AS edit_count
  FROM projects p JOIN media m ON m.id = p.media_id`;
const toSummary = (row: any): ProjectSummary => ({
  id: row.id,
  name: row.name,
  mediaId: row.media_id,
  durationMs: row.duration_ms,
  sourceDurationMs: row.source_duration_ms,
  editCount: row.edit_count,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

/** Timelines of open projects, so an edit costs one insert instead of a replay. */
const cache = new Map<string, TimelineState>();
/** Forget the cached timelines, as a restart would. Used by the tests. */
export const dropTimelineCache = () => cache.clear();

function loadTimeline(projectId: string): TimelineState | undefined {
  const cached = cache.get(projectId);
  if (cached) return cached;
  const row = db.prepare(SUMMARY + " WHERE p.id = ?").get(projectId) as any;
  if (!row) return;
  let state = createTimeline(row.source_duration_ms);
  const edits = db
    .prepare("SELECT label, operations, author FROM edits WHERE project_id = ? ORDER BY seq")
    .all(projectId) as { label: string; operations: string; author: string | null }[];
  for (const edit of edits)
    state = applyEdit(state, {
      baseRevision: state.revision,
      label: edit.label,
      operations: JSON.parse(edit.operations),
      ...(edit.author === "ai" && { by: "ai" as const }),
    });
  state = { ...state, cursor: Math.min(row.cursor, state.entries.length - 1) };
  cache.set(projectId, state);
  return state;
}

export function createProject(media: MediaRecord, name = path.parse(media.name).name): ProjectSummary {
  const id = randomUUID();
  const now = Date.now();
  db.prepare(
    "INSERT INTO projects (id, name, media_id, cursor, duration_ms, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?, ?)",
  ).run(id, name.slice(0, 80), media.id, media.durationMs, now, now);
  return getSummary(id)!;
}

const getSummary = (id: string) => {
  const row = db.prepare(SUMMARY + " WHERE p.id = ?").get(id);
  return row ? toSummary(row) : undefined;
};
export const listProjects = () => (db.prepare(SUMMARY + " ORDER BY p.updated_at DESC").all() as any[]).map(toSummary);

export function getProject(id: string): ProjectState | undefined {
  const project = getSummary(id);
  const timeline = loadTimeline(id);
  const media = project && getMedia(project.mediaId);
  return project && timeline && media ? { project, media: mediaInfo(media), timeline, assets: listAssets(id).map(assetInfo) } : undefined;
}

function saveCursor(id: string, state: TimelineState) {
  db.prepare("UPDATE projects SET cursor = ?, duration_ms = ?, updated_at = ? WHERE id = ?").run(
    state.cursor, durationOf(currentClips(state)), Date.now(), id,
  );
  cache.set(id, state);
}

/** The library file behind a B-roll placement on the current timeline. */
export function placedAssetId(id: string, overlayId: string) {
  const state = loadTimeline(id);
  return state && currentExtras(state).overlays.find((o) => o.id === overlayId)?.assetId;
}

/** Apply one edit. Throws TimelineError (invalid) or StaleRevisionError (out of date). */
export function applyProjectEdit(id: string, edit: Edit) {
  const state = loadTimeline(id);
  if (!state) return;
  const next = applyEdit(state, edit);
  db.transaction(() => {
    // An edit made after undo replaces the steps that were undone.
    db.prepare("DELETE FROM edits WHERE project_id = ? AND seq > ?").run(id, state.cursor);
    db.prepare("INSERT INTO edits (project_id, seq, label, operations, author, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
      id, next.cursor, edit.label, JSON.stringify(edit.operations), edit.by ?? null, Date.now(),
    );
    saveCursor(id, next);
  })();
  return { revision: next.revision, cursor: next.cursor };
}

/** Undo, redo or jump: move to another point in the history. */
export function moveProjectCursor(id: string, baseRevision: number, cursor: number) {
  const state = loadTimeline(id);
  if (!state) return;
  if (baseRevision !== state.revision) throw new StaleRevisionError("The timeline changed since this step was requested.");
  const next = jumpTo(state, cursor);
  if (next !== state) saveCursor(id, next);
  return { revision: next.revision, cursor: next.cursor };
}

export function renameProject(id: string, name: string) {
  db.prepare("UPDATE projects SET name = ?, updated_at = ? WHERE id = ?").run(name, Date.now(), id);
  return getSummary(id);
}

/** Delete a project, and its video too once no other project uses it. */
export function deleteProject(id: string) {
  const project = getSummary(id);
  if (!project) return;
  deleteAssetFiles(id);
  deleteProjectRenders(id);
  db.prepare("DELETE FROM projects WHERE id = ?").run(id);
  cache.delete(id);
  const others = db.prepare("SELECT COUNT(*) AS n FROM projects WHERE media_id = ?").get(project.mediaId) as { n: number };
  if (!others.n) deleteMedia(project.mediaId);
}
