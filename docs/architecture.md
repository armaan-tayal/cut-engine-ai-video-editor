# EditScribe: architecture

One Node.js program serves the page, keeps the projects and runs the background work. There is no separate queue service, no cloud storage and no account system: everything lives in one folder (`MEDIA_DIR`).

![Architecture](architecture.svg)

```mermaid
flowchart LR
  subgraph Browser
    UI[React pages<br/>home, editor]
    ENG1[Timeline engine<br/>shared/timeline.ts]
    UI --> ENG1
  end

  subgraph Server[Node.js server, one process]
    API[HTTP API<br/>http.ts, routes.ts]
    PRJ[Projects and edit log<br/>projects.ts]
    ENG2[Timeline engine<br/>same code]
    UPL[Resumable uploads<br/>uploads.ts]
    IDX[Indexing, two lanes<br/>media.ts]
    PLN[AI edit planner<br/>planner.ts, shared/plan.ts]
    RND[Export queue<br/>render.ts]
    API --> PRJ --> ENG2
    API --> UPL --> IDX
    API --> PLN
    API --> RND
  end

  subgraph Children[Child processes]
    FF1[FFmpeg / ffprobe<br/>levels, poster, shots]
    SPW[Speech worker<br/>Whisper + voice model, ONNX]
    FF2[FFmpeg<br/>one per clip, then join and mix]
  end

  subgraph Disk[MEDIA_DIR]
    DB[(SQLite<br/>cut-engine.db)]
    FILES[media/ uploads/ assets/<br/>renders/ models/]
  end

  LLM[Model service<br/>Anthropic or OpenAI]

  UI -- edits, uploads in chunks,<br/>status every second --> API
  IDX --> FF1
  IDX --> SPW
  RND --> FF2
  PLN -- outline of words and pauses --> LLM
  LLM -- cuts as word numbers --> PLN
  PRJ --> DB
  IDX --> DB
  RND --> DB
  UPL --> FILES
  FF2 --> FILES
```

## The parts

| Part | Files | What it does |
| --- | --- | --- |
| Timeline engine | `shared/timeline.ts` | Pure functions. A timeline is a list of steps; each step is a list of operations (`split`, `trim`, `delete`, `remove_ranges`, captions, sound, music, B-roll). The same code runs in the browser (so an edit shows at once) and on the server (which checks and stores it). The source video is never changed. |
| Projects | `server/projects.ts` | Stores every step as a row in `edits`. Opening a project replays the rows. Undo and redo move a cursor. An edit names the revision it was made against; a stale one is refused with 409 and the browser reloads the project. |
| Uploads | `server/uploads.ts`, `client/src/lib/upload.ts` | 8 MB chunks, each acknowledged. After a dropped connection or a reload the browser asks how much arrived and carries on. |
| Indexing | `server/media.ts`, `server/transcribe-worker.ts`, `shared/speakers.ts` | Four indexes per video: audio levels, shot changes, word-level transcript, speakers. FFmpeg work runs in one lane, speech in another, so a long transcript never delays a waveform. The transcript is saved piece by piece and resumes after a restart. |
| Planner | `server/planner.ts`, `shared/plan.ts` | Gives the model a numbered outline of the words, pauses and sounds still on the timeline. The model answers with cuts as word numbers and pause ids, never as times. The answer is checked, cut edges are moved into pauses, and the browser shows the plan for review. Applying it is one ordinary edit, so one undo takes it back. |
| Captions | `shared/captions.ts` | Built from the transcript and the current clips every time, never stored, so they always follow the cut. One set of cues feeds the preview, SRT/VTT and the burn-in. |
| Export | `server/render.ts` | A job is a row in `renders`. Each clip is encoded to its own segment (`RENDER_WORKERS` at once), then the segments are joined and the sound is cleaned, levelled and mixed with music in one pass. Segments and the final file are renamed into place only when whole, so after a restart finished segments are kept and the job goes on. |
| HTTP | `server/http.ts`, `server/routes.ts` | JSON in, JSON out. Every request body is checked with zod. Unknown `/api/...` paths answer 404 in JSON. |
| Pages | `client/src/pages`, `client/src/components` | Project list with upload; editor with player, timeline, transcript, AI edit, silences, captions, sound, B-roll and history. |

## Data

`cut-engine.db` (SQLite, WAL mode):

| Table | Holds |
| --- | --- |
| `media` | One row per uploaded video: path, size, frame rate, duration |
| `media_index` | One row per video and index kind: status, progress, error, data |
| `projects` | Name, video, undo cursor |
| `edits` | The steps of each project, in order |
| `uploads` | Uploads under way, for resuming |
| `assets` | Music and B-roll files of a project |
| `renders` | Export jobs: request, state, fingerprint of the request |
| `planner_runs` | Latency and outcome of each planner call |

Folders next to it: `media/` (uploaded videos and posters), `uploads/` (chunks under way), `assets/` (music and B-roll), `renders/` (segments and finished exports), `models/` (speech and voice models, downloaded once).

## Life of an edit

1. A key press or click builds an edit: `{ baseRevision, label, operations }`.
2. The browser applies it with the engine and draws the result in the same frame.
3. The edit is sent to `POST /api/projects/:id/edits`. Edits go out one at a time, in order.
4. The server applies the same edit with the same engine and stores the step. If the revision does not match (another tab changed the project), it answers 409 and the browser reloads the saved state and says so.

A project is sent to the browser as its steps only; the browser works out the clips of every step again. A project with 1,000 steps on 1,000 clips is about 80 KB on the wire instead of 22 MB.

## Life of an export

1. `POST /api/renders` with the clips and settings. The same request from the same project gets the existing job back (200) unless `fresh` is set; a new job answers 202.
2. Each clip: FFmpeg seeks, decodes, burns captions and B-roll if asked, writes `part-…mov`, which is renamed to `seg-00012.mov` when complete.
3. All segments: joined without re-encoding the picture; the sound gets noise reduction, loudness and music in one pass; the result is renamed to `<job>.mp4`.
4. The browser asks `GET /api/renders/:id` twice a second and offers the download when it says `done`.
5. A restart in between: the job is read from the table, finished segments are kept, the rest is encoded.

## Why these choices

- One process and SQLite: nothing to install besides Node.js and FFmpeg, and a project folder can be copied or backed up as files.
- Operations instead of saved states: undo, redo, history, the AI planner and saving all use the same thing, and an AI edit cannot do anything a person could not.
- Speech and voices run on the machine: no audio leaves it, and no key is needed for anything except the planner.
- Status by polling instead of WebSocket: one request a second per open editor is cheap, and it works through any proxy.
