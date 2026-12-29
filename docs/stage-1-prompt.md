# Stage 1 prompt: Cut Engine timeline editor

```text
Build Stage 1 of "Cut Engine", a browser-based video editor. Stage 1 is the manual editing core only: no AI, no accounts, no database. Everything must run locally with `npm install` and `npm run dev`.

1. Tech Stack & Architecture
- Frontend: React 18 + TypeScript + Vite, Tailwind CSS, shadcn/ui components, TanStack Query for server state.
- Backend: Node.js 20 + Express + TypeScript. FFmpeg and ffprobe are called as child processes and must be on PATH.
- Shared: one pure TypeScript module (`shared/timeline.ts`) used by both client and server. No React, no Node APIs, no I/O inside it. Validate all operations with zod.
- Storage: uploaded files and render output go in a local `media-data/` folder. Media and job records are kept in memory. No external database or auth required.
- The source video is never modified. A timeline is only a list of clips, each pointing at a [startMs, endMs) range of the source.

2. Core Modules
a) Timeline engine (shared/timeline.ts)
- State: sourceDurationMs, a list of history entries (label + full clip list), a cursor, and a revision number.
- Operations, each a plain JSON object: split {atMs}, delete {clipId}, trim {clipId, startMs, endMs}, remove_ranges {ranges}.
- applyEdit(state, {baseRevision, label, operations}) applies all operations atomically: if any one is invalid, nothing changes and a readable error is thrown. Reject edits whose baseRevision is stale.
- All edits ripple: later clips close the gap. Minimum clip length 50 ms.
- undo, redo, jumpTo(index). A new edit made after undo discards the redo branch.
- detectSilences(levels, bucketMs, {thresholdDb, minSilenceMs, paddingMs}) returns source ranges; sourceRangesToTimeline maps them onto the current clips.
- Unit tests with node:test covering every operation, invalid input, undo/redo branching, silence detection, and a run of 500 edits plus 500 undos that must finish in under one second.

b) Media service (server)
- POST /api/media?name=<file name>: streamed raw-body upload (no multipart buffering in memory), extension allow-list (mp4, mov, m4v, webm, mkv), size limit from MAX_UPLOAD_MB. Probe with ffprobe and return id, duration, width, height, fps, hasAudio.
- Audio analysis runs in the background after upload: decode to 8 kHz mono PCM and store one loudness value (dB) per 50 ms. The client polls GET /api/media/:id until analysis is ready.
- POST /api/media/sample generates a 32-second test clip with FFmpeg (test pattern plus tone bursts separated by pauses) so the app can be tried without a file.
- GET /api/media/:id/file serves the source with HTTP range support.

c) Render service (server)
- POST /api/renders {mediaId, clips} queues a job; GET /api/renders/:id reports status and progress; DELETE cancels; GET /api/renders/:id/file downloads the MP4 as an attachment.
- Each clip is encoded as its own segment on a small worker pool (RENDER_WORKERS), cut to a whole number of frames with audio of exactly the same length, then the segments are joined without re-encoding the picture. Output: H.264 + AAC MP4 with faststart.
- The exported file must have no audio/video drift and no frame gaps at joins, however many cuts there are.

3. UI Layout & Polish
- Import screen: drag-and-drop or file picker with an upload progress bar, inline error messages, and a button that opens the test clip.
- Editor screen, desktop: header (file name, undo, redo, shortcuts, start over, Export MP4); video preview with transport controls and timecode; right panel with two tabs, Silences and History; full-width timeline along the bottom. On phones the same sections stack vertically.
- Timeline: one video track drawn to scale with the audio waveform inside each clip, a time ruler, a draggable playhead, click to select a clip, drag the edges of the selected clip to trim, zoom slider with Fit, and auto-scroll while playing.
- Preview plays the edited result, not the source: playback skips removed ranges in real time using a single <video> element.
- Silences tab: sliders for threshold (dB), minimum length (ms) and padding (ms). Matching ranges are highlighted in red on the timeline as the sliders move. One button removes them all as a single undo step.
- History tab: every edit listed with its label and resulting duration; clicking an entry jumps to that state.
- Keyboard: Space play/pause, S split, Q/W trim start/end to playhead, Delete remove clip, arrows step one frame (Shift: one second), Up/Down previous/next cut, Ctrl+Z undo, Ctrl+Shift+Z redo.
- Export dialog: progress bar, cancel, download link when finished.
- Visual style: dark theme only, warm charcoal surfaces, one rose accent colour, no gradients, no emoji. Every icon-only button has a tooltip and an aria-label.

4. Acceptance Checks
- `npm test` passes, including the 500-edit performance test.
- With the test clip: split twice, trim a clip by dragging, delete a clip, remove silences, undo and redo each step, jump around in History. The total duration shown is correct after every step.
- Export the result. ffprobe reports video and audio durations within one frame of the timeline duration, and consecutive video frames are evenly spaced.
- Uploading a file that is not a video shows a clear inline error and the app stays usable.
- No console errors. No horizontal scrolling at 375 px width.

5. Out of Scope for Stage 1
- Any AI feature: transcription, scene or speaker detection, edit planning, B-roll, captions, music.
- Multiple tracks, reordering clips, transitions, text overlays.
- Saved projects, user accounts, databases, cloud storage, queues such as Redis/BullMQ, WebSockets.
```
