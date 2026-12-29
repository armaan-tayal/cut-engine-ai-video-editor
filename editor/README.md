# Cut Engine editor 1.0

A video editor that runs in the browser and edits by operations, not by rewriting files. Upload a recording, and it is indexed in the background: audio levels, shot changes, a word-level transcript and who is speaking. Then cut it on the timeline, by deleting words from the transcript, or by telling the AI planner what you want ("remove the retakes and tighten the long pauses", "cut this to two minutes and keep the main points"). Add captions, clean the sound, put music under it, lay B-roll over it, and export an MP4.

- The source video is never changed. Every edit is a step in a history you can walk back and forth; an AI edit is one step that one undo takes back.
- Projects, history and the undo position are saved as you work.
- Uploads resume after a dropped connection. Indexing and exports go on after a restart of the server.
- Speech recognition and speaker labels run on your machine. Only the AI planner talks to a model service, and only with the transcript.

How it is built: [docs/architecture.md](../docs/architecture.md). What was measured: [docs/benchmarks.md](../docs/benchmarks.md). Every problem met while building it and how it was countered: [docs/ENGINEERING_LOG.md](../docs/ENGINEERING_LOG.md). The stages and decisions: [ROADMAP.md](../ROADMAP.md).

## Requirements

- Node.js 20 or newer
- FFmpeg and ffprobe on your PATH (`ffmpeg -version` should print a version). Built and tested with FFmpeg 8.0.
- About 300 MB of disk for the two models, plus room for your videos and exports
- For the AI planner only: an API key from Anthropic or OpenAI

The first transcription downloads the speech model (about 76 MB) and the voice model for speaker labels (about 26 MB) into `media-data/models`, so that run needs an internet connection. After that the editor works offline, apart from the planner.

## Install

### Windows

```powershell
winget install OpenJS.NodeJS.LTS
winget install Gyan.FFmpeg
# open a new terminal so both are on the PATH, then in the editor folder:
npm install
```

`npm install` builds one native module (`better-sqlite3`). A ready-made build is downloaded for current Node.js versions; if that fails, install the "Desktop development with C++" workload of Visual Studio Build Tools and run `npm install` again.

### macOS

```bash
brew install node ffmpeg
npm install
```

### Linux (Debian, Ubuntu)

```bash
sudo apt install ffmpeg
# Node.js 20 or newer, for example from nodesource.com or with nvm
npm install
```

Only Linux was run for this release (see "What was tested"). The Windows and macOS steps are the standard ones for these tools and were not run.

## Run

```bash
npm run dev                  # development, http://localhost:5000
npm run build && npm start   # production build, same address
npm test                     # engine, captions, speakers, planner and API tests
npx tsc --noEmit             # type check
```

For the AI planner, copy `.env.example` to `.env` and fill in one key and a model name your key can use:

```
ANTHROPIC_API_KEY=sk-ant-...
PLANNER_MODEL=<a model your key can use>
```

Without a key everything else works and the "AI edit" tab says the planner is off.

## Settings (environment variables or `.env`)

| Name | Default | Meaning |
| --- | --- | --- |
| `PORT` | `5000` | Port the app listens on |
| `MEDIA_DIR` | `./media-data` | Database, uploads, media, models and exports. Back this folder up to back everything up |
| `MAX_UPLOAD_MB` | `8192` | Largest upload accepted |
| `INDEX_WORKERS` | `1` | Videos analysed at the same time in each lane (FFmpeg work and speech). With 1, a second upload gets its waveform at once but waits for its transcript until the first transcript is done |
| `RENDER_WORKERS` | CPU cores, at most 4 | Clips of one export encoded at the same time |
| `RENDER_JOBS` | `1` | Exports running at the same time. Up to three more wait in line |
| `RENDER_KEEP_HOURS` | `24` | How long a finished export stays on disk |
| `WHISPER_MODEL` | `onnx-community/whisper-base_timestamped` | Speech model. Any Whisper ONNX model with word timestamps should work; only the default has been tested |
| `WHISPER_LANGUAGE` | `english` | Spoken language of the videos |
| `SPEAKER_MODEL` | `onnx-community/wespeaker-voxceleb-resnet34-LM` | Voice model for speaker labels. `off` switches the labels off. Another model needs another value of `SAME_VOICE` in `shared/speakers.ts`; only the default has been tested |
| `ANTHROPIC_API_KEY` or `OPENAI_API_KEY` | none | Key for the AI planner. Without one the planner is switched off and says so |
| `PLANNER_PROVIDER` | from whichever key is set | `anthropic` or `openai` |
| `PLANNER_MODEL` | `claude_sonnet_5_5` | Model the planner asks. The default is the name used by the hosted preview; with your own key, set a model name that key can use |
| `ANTHROPIC_VERSION` | `2023-06-01` | API version header sent to Anthropic |

## Using it

1. On the start page, drop a video or pick "Try the sample conversation". The editor opens as soon as the upload is in; the waveform, shots, transcript and speakers appear as they are ready.
2. Cut: split with S, trim with Q and W or by dragging a clip edge, delete with Delete. Or select words in the transcript and delete them like text.
3. "Silences" finds pauses and removes them in one step. "AI edit" takes an instruction, shows the cuts it proposes and applies the ones you leave switched on.
4. "Captions", "Sound" and "B-roll" add captions, noise reduction, even loudness, music and extra clips. Each change is a step in "History".
5. "Export MP4" renders the cut. Exporting the same cut again gives you the finished file back at once; "Export again" renders it anew.

## Layout

- `shared/timeline.ts`: the editing engine. Pure functions, shared by browser and server. `shared/timeline.test.ts` tests it.
- `shared/schema.ts`: request and response types.
- `server/db.ts`: SQLite tables and data folders.
- `server/uploads.ts`: resumable uploads.
- `server/media.ts`: probing and background indexing (levels, poster, shots, transcript, speakers).
- `server/transcribe-worker.ts`: Whisper and the voice model in a child process.
- `shared/speakers.ts`: phrases of the transcript, grouping of voice prints into speakers. `shared/speakers.test.ts` tests it, with made-up voices and with the voice prints of a real three-voice recording (`shared/fixtures/voices.json`).
- `server/projects.ts`: projects and their edit log.
- `server/assets.ts`: the project's library of extra files (music and B-roll): checking, loudness measurement, poster frame, description, removal.
- `server/render.ts`: export queue (FFmpeg) stored in the database, B-roll overlay, caption burn-in, sound cleanup and the music mix.
- `client/src/components/broll.tsx`: the B-roll panel and the B-roll picture in the preview.
- `shared/captions.ts`: captions from words and clips, SRT, VTT and the ASS file FFmpeg burns in. `shared/captions.test.ts` tests it.
- `shared/plan.ts`: planning helpers shared by browser and server: pauses from the audio levels, the numbered outline given to the model, checking the model's answer, snapping cut edges into pauses, the quick actions. `shared/plan.test.ts` tests it.
- `server/planner.ts`: asks the model, retries a bad answer once, records latency.
- `server/http.ts`: the Express app (JSON errors, 404 for unknown API paths). `server/app.ts`: start, resume of indexing and exports, shutdown.
- `server/routes.ts`: HTTP API. `server/server.test.ts` and `server/api.test.ts` test it.
- `script/bench.mjs`: the measurements in `../docs/benchmarks.md`.
- `client/src/pages/home.tsx`: project list and upload.
- `client/src/pages/editor.tsx`: workspace, saving, export dialog.
- `client/src/components/timeline-view.tsx`, `transcript-panel.tsx`, `plan-panel.tsx`: timeline, transcript and AI plan review. `finish-panels.tsx`: caption overlay, Captions and Sound panels. `music-panel.tsx`: the music section of the Sound tab.
- `client/src/lib/editor.ts`: playback that skips removed ranges. `client/src/lib/upload.ts`: chunked upload with retry. `client/src/lib/music.ts`: music preview in step with the playhead.

## Keyboard

Space play/pause · S split · Q/W trim start/end to playhead · Delete remove clip · ←/→ one frame (Shift: one second) · ↑/↓ previous/next cut · Ctrl+Z undo · Ctrl+Shift+Z redo · Ctrl+wheel zoom

In the transcript: arrows move, Shift+arrows select, Delete removes the selected words, Escape clears.

## How the planner works

1. The server builds an outline of what is still on the timeline: every word with a number, every pause of 0.5 s or more with an id (`P1`, `P2`…), every sound no word accounts for (`S1`…), and shot changes.
2. The model answers in JSON with cuts given as word numbers or pause ids, each with a reason. It never writes times.
3. The answer is checked: right shape, every number and id exists, something is left of the video. A bad answer is sent back once with the reason. If a length was asked for and missed by more than 10%, the plan is sent back with the numbers.
4. Cut edges are moved into the nearest pause within 0.35 s so words are not clipped.
5. The browser shows the cuts. Applying sends one ordinary edit (`remove_ranges`, marked `by: "ai"`), so history, undo and saving work as for any other edit.
6. B-roll placements, when asked for, are part of the same answer and the same edit (see "B-roll").

If the model's service turns the request down, the panel says why in plain words: out of credits, key not accepted, asked to slow down, or not reachable. Nothing is changed in any of these cases, and editing by hand and the quick actions do not need the model. These failures are answered with status 424.

`GET /api/planner` shows whether the planner is on, the model, the number of runs and their p50 and p95 latency.

## Captions and sound

- Captions hold at most 42 characters, break at pauses of 0.7 s, at sentence ends and at every cut, and never overlap. Size (small, medium, large) and position (bottom, top) are the only style choices; the exported text is white on a dark box.
- `GET /api/projects/:id/captions.srt` and `.vtt` give the caption file of the current cut. Its times use the frame-rounded clip lengths of the export, so they match the exported file, not only the timeline.
- "Reduce background noise" runs FFmpeg's `highpass` and `afftdn`; it helps with steady hiss and hum, not with applause, music or other voices. "Even out loudness" measures the whole edit and applies one gain towards −16 LUFS (two-pass `loudnorm`). The preview always plays the original sound.
- The speech model sometimes reports a word next to applause as lasting many seconds. `spokenWords` in `shared/schema.ts` corrects such words before captions, the transcript and the planner decide where a word is.

## Music

- "Sound" tab → "Add a music file" (MP3, M4A, AAC, WAV, OGG, Opus or FLAC). The file goes into the project's library through the same resumable upload as videos, is checked (readable, at least 1 s, not silent) and its loudness is measured once.
- Choosing a file, the level and the "Lower the music under speech" switch are undoable steps (`set_music`), stored with every history step like captions and sound cleanup. Removing a file from the library leaves older steps as they are; they simply play and export without music and say so.
- The level is how far the music sits below the speech (−14 dB by default). In the export the music is looped to the length of the edit, faded in over 0.5 s and out over 2 s, brought to that level from its measured loudness, and with ducking on it is turned down by about 11 to 13 dB while someone speaks (`sidechaincompress` keyed by the speech). A limiter keeps the mix below −1 dBFS.
- A video without sound gets the music as its whole soundtrack at −16 LUFS.
- The preview plays the music through a second audio element kept in step with the playhead; its level and ducking there are an estimate, the export is exact.

## B-roll

- "B-roll" tab → "Add a B-roll clip" (MP4, MOV, M4V, WebM or MKV). The file goes into the project's library through the same resumable upload, is checked (readable, has a picture, at least 1 s) and gets a poster frame. Its own sound is not used.
- "Place at playhead" puts 5 seconds of the clip over the picture from the playhead (less if the clip, the video or the gap before the next B-roll is shorter). While it shows, the main sound goes on underneath. On the timeline it appears in its own row above the clips: drag it to move it, drag an edge of the selected one to make it shorter or longer or to start later in the file, press Delete to remove it. Two placements cannot cover the same moment.
- Placements are stored in source time, like captions follow words: cut something out underneath and the B-roll shrinks with it; cut out the middle and it plays on across the join without jumping. Every change is an undoable step (`add_overlay`, `move_overlay`, `remove_overlay`), stored with every history step. Removing a file from the library removes its placements in one step that undo brings back.
- A clip of another shape fills the frame and is cropped at the edges, never stretched. Captions are drawn on top of it. The export shows each placement on exactly the frames the timeline shows.
- The planner: give a clip a short description ("Three microphones on a desk") and ask in the AI edit tab for B-roll ("add B-roll where it fits", alone or together with cuts). The model sees the described clips as `B1`, `B2`, … with their lengths and which words already have B-roll, and answers with the words each clip should cover. The answer is checked (clip exists, words exist, nothing twice over the same words), each placement starts at the start of its first word and at the start of the clip, lasts at least 1.5 s and at most as long as the clip, and anything over a part the same plan removes or over existing B-roll is left out and mentioned. Suggestions appear in the review list under the cuts, outlined on the timeline, each with its own switch; "Apply" makes the cuts and the placements one step.

## Speakers

- After the transcript is written, the voices are compared and the transcript shows "Speaker 1", "Speaker 2", … at every change of speaker, numbered in the order they first speak. A video with one voice shows no labels. Nothing is sent anywhere: the voice model runs on this machine.
- Clicking a speaker's name selects that whole turn; Delete then removes it like any other selection (one history step, one undo).
- The planner reads the labels: each line of the transcript it is given says who is speaking, so an instruction such as "remove everything the second speaker says" has something to go on.
- How it works: the transcript is cut into phrases at sentence ends and pauses of 0.3 s or more (phrases over 12 s are cut again at their longest pause). The voice model turns the sound of each phrase of 1.5 s or more into a voice print. Phrases are grouped by how alike their prints are; a group heard for less than 3 s in total is not a speaker of its own; a shorter phrase goes with the speaker before or after it, whichever it sounds more like. At most 8 speakers.
- What was measured (2 CPU cores):
  - A 111-second test recording joined from clips of three men (two different recordings of one of them), clip order A B C A B A B A. With a separately made transcript every one of its 28 phrases got the right speaker; this is the test in `shared/speakers.test.ts`. Uploaded to the app: 3 speakers, 8 turns in the right order, 249 of 252 words right. The 3 wrong words ("so in college,") begin a turn and were attached to the speaker before, because the speech model wrote the end of one man's sentence and the start of the next man's as one phrase without a pause. Voices compared in under 3 s.
  - The sample conversation (46 s): 2 speakers, 7 turns. There is no written record of who says which line of the sample, so this was checked only for consistency: the turns match the sense of the conversation and a rough pitch measurement (one voice mostly 103 to 147 Hz, the other 154 to 205 Hz).
  - The 14-minute Rice talk (one speaker, 1,699 words, 156 phrases): 1 speaker, no labels. Voice prints took about 17 s (about 48 times faster than real time).
- A first attempt with `Xenova/wavlm-base-plus-sv` was dropped: it separated the two voices of the sample but not the three men (different voices scored up to 0.90 alike, the same voice as low as 0.62), and it was about five times slower.

## Deleting words and applause

- Deleting words in the transcript removes exactly the selected words. Each edge of the cut moves into the pause between the word that goes and its neighbour that stays, or to the quietest moment between them, but never past the middle of either word (`selectionCut` in `shared/plan.ts`). The length shown next to the button is what will be removed.
- "Find applause and long sounds" (AI edit tab, no AI needed) lists every stretch of two seconds or more between sentences that is not silent and not speech. With a pause on both sides the cut runs from pause to pause; where the speaker starts over the applause it ends at the quietest moment in the second before the next word. The planner sees the same stretches as `[long sound S1 …]`, removes them when asked to shorten, and always takes one along when the words right after it are removed.

## Exports and restarts

- An export is a job stored in the database. Each clip is encoded to its own segment, `RENDER_WORKERS` at a time; then the segments are joined and the sound is cleaned, levelled and mixed in one pass.
- Segments and the final file are written under another name and renamed when complete. If the server stops, by a restart or by being killed, the job goes on when it is back and keeps every segment that was finished.
- Reloading the page does not stop an export: opening "Export MP4" again picks it up where it is. "Cancel render" in the export window cancels it.
- A project that asks for an export of exactly the same cut and settings gets the existing one back (the status says how long ago it was made). "Export again" forces a new one.
- Finished exports are removed after `RENDER_KEEP_HOURS` and when their project is deleted.
- A failed export says why (disk full, a missing file, or FFmpeg's last message) and offers "Try again".
- If the analysis of a video fails (for example the speech model cannot be downloaded), the editor says which part and why above the tabs and offers "Try again". Cutting, playing and exporting work without it.

## What was tested

- `npm test`: 56 tests. The engine (including 500 edits and 500 undos), captions, speaker grouping, the planner's checks, and the HTTP API from upload to download, including an export that is resumed after a stop and one that fails.
- The flows in `FLOWS.md` were replayed in a real browser (Chromium) on the hosted preview at 1440 px, with the phone layout at 375 px: sample, upload, cancel, wrong files, a video without speech and one without sound, play, transcript, search, keyboard, split, trim, delete, undo, redo, history, silences, quick actions, zoom, captions, sound, music, B-roll, speaker labels, export, export again, cancel, a reload during an export, a reload and a server restart, rename, delete, unknown project, unknown page. Exports were checked with ffprobe.
- Replayed on a local server only, because they need a server that is empty, has no key, is stopped or is made to fail: the first visit with no projects, the planner switched off, a failed analysis, a failed export, and an export carried through `kill -9`.
- Not replayed for this release: resuming an interrupted upload (last checked when it was built, in Stage 2), and every flow that needs a live answer from the AI model. The model service used for testing was out of credits, so only the planner's error message was checked. The planner was last run live in 0.7; with speaker labels in the transcript it has only been checked up to the text that is sent, never with a live answer.
- Measurements on a 2-core machine are in `../docs/benchmarks.md`.
- Run on Linux only (Node.js 20, FFmpeg 8.0, Chromium). Windows, macOS, Firefox and Safari were not run.
- Sound was judged by measurement and by transcribing the export again, not by ear.

## Limits

- One user, no accounts: whoever can reach the port can see and change every project. Put it behind your own login before exposing it to a network.
- One video track plus one B-roll row and one music file; clips cannot be reordered.
- A killed server can leave an FFmpeg process running for a moment. It writes under its own name and cannot damage the resumed export, but it uses CPU until it ends.
- A very long history is replayed when a project is opened: 2,000 steps on 1,800 clips open in under a second. There is no way yet to squash old history.
- Index status reaches the browser by asking once a second, not by a pushed message.
- Speaker labels are one label per phrase. A change of speaker inside a phrase is not seen, so where two people's words run together without a pause, the first or last few words of a turn can carry the neighbour's label. People talking at the same time are not detected. Interjections under 1.5 s ("Right.") are assigned from very little sound and are the least reliable.
- Speaker labels were tested on three recordings only, all English with clean sound: similar voices, noisy rooms, phone audio and music under speech are untested. Speakers have numbers, not names, and cannot be renamed or corrected by hand.
- On a long recording with a lot of applause, the applause can be taken for a speaker: a 3-hour one-voice test file got a second "speaker" on 13 short stretches that were mostly applause (see `../docs/benchmarks.md`).
- A restart during voice comparison starts that step again from the beginning (it is short); the transcript itself resumes where it was.
- B-roll in the preview is a second video element steered to the playhead: exact when paused or after a seek, up to about 0.2 s off while playing. The export is exact to the frame. The preview needs a B-roll file the browser can play; the export does not.
- B-roll has no sound, no fades, no speed change and no picture-in-picture: it replaces the whole picture. One B-roll row; placements cannot overlap.
- The planner only knows a B-roll clip by the description typed for it. It does not look at the picture, and clips without a description are not offered to it. Its placements always start at the beginning of the clip.
- Music that is shorter than the edit starts again from its beginning, without a crossfade. One music file per edit; no start offset, no separate fades.
- Phone browsers that ignore the volume of media elements (iOS Safari) play the preview music at full level. The export is not affected.
- Where applause starts the instant a sentence ends, or a speaker starts over it, a fraction of a second of applause stays at the join.
- Caption text cannot be edited; it is the transcript as the speech model wrote it, mistakes included.
- The planner removes things and places B-roll. It cannot reorder, add music or switch captions on; asked for those, it answers with an empty plan and says why.
- It reads up to 15,000 words per plan (about 100 minutes of speech).
- Fillers ("um", "uh") that the speech model leaves out of the transcript cannot be found by the model. "Find filler sounds" finds only those that stand apart from the words (1 of 6 on the sample). Listen before applying.
- A cut that does not border a pause can clip the edge of a word, because word times are about 0.3 s off. This also holds for single words deleted from the middle of fast speech: the cut is placed at the quietest moment available, which is not always silent.
- Only `claude_sonnet_5_5` through the hosted preview's gateway has been tested. The OpenAI path is written but untested.
- The default speech model leaves out "um/uh" and its word times can be about 0.3 s off, so a cut made from the transcript can clip the edge of a neighbouring word. Check by ear after deleting words.
- The preview depends on the browser being able to play the file. Export works either way.
