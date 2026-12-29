// One SQLite file holds every record; media files live next to it on disk.
// Nothing here knows about Express, so the same store can back a worker.
import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

export const DATA_DIR = path.resolve(process.env.MEDIA_DIR ?? "media-data");
export const dirs = {
  media: path.join(DATA_DIR, "media"),
  uploads: path.join(DATA_DIR, "uploads"),
  renders: path.join(DATA_DIR, "renders"),
  models: path.join(DATA_DIR, "models"),
  assets: path.join(DATA_DIR, "assets"),
};
for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });

export const db = new Database(path.join(DATA_DIR, "cut-engine.db"));
db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");
db.exec(`
  CREATE TABLE IF NOT EXISTS media (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    fps_num INTEGER NOT NULL,
    fps_den INTEGER NOT NULL,
    has_audio INTEGER NOT NULL,
    sample INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );
  -- One row per kind of analysis ("levels", "transcript", "scenes") per file.
  CREATE TABLE IF NOT EXISTS media_index (
    media_id TEXT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    status TEXT NOT NULL,
    progress REAL NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 0,
    note TEXT,
    error TEXT,
    data TEXT,
    PRIMARY KEY (media_id, kind)
  );
  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    media_id TEXT NOT NULL REFERENCES media(id),
    cursor INTEGER NOT NULL DEFAULT 0,
    duration_ms INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  -- The edit log is the version history: replaying it rebuilds the timeline.
  CREATE TABLE IF NOT EXISTS edits (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    label TEXT NOT NULL,
    operations TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, seq)
  );
  -- Extra files of a project: music beds and B-roll clips.
  CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    name TEXT NOT NULL,
    path TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    loudness_lufs REAL NOT NULL,
    created_at INTEGER NOT NULL
  );
  -- Exports. The request is kept so a job the server was stopped in the middle of can go on.
  CREATE TABLE IF NOT EXISTS renders (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    fingerprint TEXT NOT NULL,
    request TEXT NOT NULL,
    job TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    finished_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    fingerprint TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    size_bytes INTEGER NOT NULL,
    received INTEGER NOT NULL DEFAULT 0,
    path TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`);
// Added in 0.4: who made an edit ("ai" for applied AI plans).
if (!(db.prepare("PRAGMA table_info(edits)").all() as { name: string }[]).some((column) => column.name === "author"))
  db.exec("ALTER TABLE edits ADD COLUMN author TEXT");
// Added in 0.7: B-roll clips have a picture size and a description.
if (!(db.prepare("PRAGMA table_info(assets)").all() as { name: string }[]).some((column) => column.name === "description"))
  db.exec(
    "ALTER TABLE assets ADD COLUMN width INTEGER NOT NULL DEFAULT 0; ALTER TABLE assets ADD COLUMN height INTEGER NOT NULL DEFAULT 0;" +
      " ALTER TABLE assets ADD COLUMN description TEXT NOT NULL DEFAULT ''",
  );
// Added in 0.6: an upload can be meant for a project's library instead of a new project.
if (!(db.prepare("PRAGMA table_info(uploads)").all() as { name: string }[]).some((column) => column.name === "project_id"))
  db.exec("ALTER TABLE uploads ADD COLUMN project_id TEXT; ALTER TABLE uploads ADD COLUMN kind TEXT");
