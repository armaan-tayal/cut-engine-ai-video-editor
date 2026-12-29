# EditScribe

**An AI video editor that runs in the browser. Edit a recording by deleting words from its transcript, or describe the edit and review the plan before anything changes.**

Version 1.0.0 · TypeScript, React, Express, SQLite, FFmpeg, Whisper · 56 tests

![The editor: preview, transcript with speaker labels and struck-out words, and the timeline](docs/images/editor-transcript.png)

Upload a recording and it is indexed in the background: waveform, shot changes, a word-level transcript and who is speaking. Then cut it on the timeline, by deleting words like text, or by telling the AI planner what you want ("remove the retakes and tighten the long pauses", "cut this to two minutes and keep the main points"). Add captions, clean the sound, put music under it, lay B-roll over it, and export an MP4.

The source video is never changed. Every edit is an operation in a history you can walk back and forth, and an AI edit is one step that one undo takes back.

## Contents

- [What it does](#what-it-does)
- [Screenshots](#screenshots)
- [How it is built](#how-it-is-built)
- [Run it](#run-it)
- [What was measured](#what-was-measured)
- [What was tested](#what-was-tested)
- [Problems met and how they were countered](#problems-met-and-how-they-were-countered)
- [Limits and what was not verified](#limits-and-what-was-not-verified)
- [Where things are](#where-things-are)
- [Sample material, credits and licence](#sample-material-credits-and-licence)

## What it does

| Area | What you get |
| --- | --- |
| Upload | Resumable upload in 8 MB pieces. It continues after a dropped connection, a page reload or a server restart. |
| Indexing | Runs in the background while you edit: audio levels, poster, shot changes, a transcript with word times (Whisper, on your machine) and speaker labels (a small voice model, on your machine). |
| Timeline | Split, trim, delete, zoom, keyboard for everything. Removing silences in one step. |
| Transcript editing | Click a word to jump there, search, select words and delete them. The cut removes exactly the selected words, with its edges in the pauses around them. |
| AI edit planner | An instruction in plain words becomes a list of cuts, each with a reason. You see them on the timeline, switch any of them off, and apply the rest as one step. |
| Quick actions | No AI needed: tighten pauses, find filler sounds, find applause and other long sounds. |
| Captions | Built from the transcript and the current cut, so they always follow it. Shown on the preview, burned into the export, and downloadable as SRT and VTT. |
| Sound | Noise reduction, loudness evened out to −16 LUFS, a music bed that is lowered under speech. |
| B-roll | A library of extra clips. Place one over the picture, drag and resize it; the planner can suggest placements from the clips' descriptions. |
| History | Every change is a step with undo and redo. Projects, history and the undo position are saved as you work. |
| Export | Frame-exact MP4 through FFmpeg. An export is a durable job: it survives a page reload and a server restart, and keeps the clips already encoded. |

## Screenshots

| Captions and B-roll | A plan under review |
| --- | --- |
| ![Captions tab with caption list, B-roll row above the clips](docs/images/editor-captions-broll.png) | ![Proposed cuts listed with switches and marked in red on the timeline](docs/images/editor-plan-review.png) |

<img src="docs/images/phone.png" alt="The editor at phone width" width="260">

The picture in the sample is an FFmpeg test pattern; the sound is a short two-voice conversation.

## How it is built

![Architecture: browser, server, child processes, storage and the model service](docs/architecture.svg)

- **One editing engine, shared.** `editor/shared/timeline.ts` is a set of pure functions used by both the browser and the server. Every change is an operation (`split`, `trim`, `remove_ranges`, `set_captions`, `add_overlay`, …), checked by zod, applied atomically and undoable.
- **The AI proposes operations; it never edits state.** The model is given the transcript as numbered words, pauses and sounds, and answers with those numbers. It never writes times. The answer is checked against what it was given, shown for review, and applied through the same edit path as a manual cut.
- **Optimistic saving.** The browser applies an edit at once and sends it to the server, which replays the project's edit log and refuses stale revisions.
- **One process, one folder.** Node.js serves the page, keeps projects in SQLite and runs indexing and exports as durable jobs. No Docker, Redis or cloud storage is needed. Speech recognition and the voice model run in a child process.
- **Privacy.** Only the planner talks to a model service, and only with the transcript. Everything else stays on the machine.

More: [`docs/architecture.md`](docs/architecture.md).

## Run it

Needs Node.js 20 or newer and FFmpeg on the PATH.

```bash
git clone https://github.com/armaan-tayal/editscribe.git
cd editscribe/editor
npm ci
npm run build && npm start     # http://localhost:5000
```

Then pick "Try the sample conversation" on the start page, or drop a video.

- The first transcription downloads the speech model (about 76 MB) and the voice model (about 26 MB). After that the editor works offline, apart from the planner.
- For the AI planner, copy `editor/.env.example` to `editor/.env` and set one key and a model that key can use:

  ```
  ANTHROPIC_API_KEY=sk-ant-...
  PLANNER_MODEL=<a model your key can use>
  ```

  Without a key everything else works and the "AI edit" tab says the planner is off.
- `npm run dev` starts the development server, `npm test` runs the tests, `npx tsc --noEmit` checks the types.

Install steps for Windows, macOS and Linux, all settings and the keyboard shortcuts are in [`editor/README.md`](editor/README.md).

## What was measured

On a 2-core cloud machine with the production build. Full tables and how to repeat them: [`docs/benchmarks.md`](docs/benchmarks.md).

| What | Result |
| --- | --- |
| 520 timeline operations from the keyboard on 1,245 to 1,570 clips | Split p50 32 ms, p95 60 ms; no task over 100 ms |
| 600 edits over HTTP while a 3-hour file was being indexed | p50 1.6 ms, p95 9.0 ms |
| 3-hour file (22,061 words) transcribed in the background | About 5.5 times faster than real time in undisturbed stretches |
| The 3-hour project with its whole transcript loaded | Opens in 0.6 s, search answers in 0.1 s, split p50 82 ms, p95 148 ms |
| Export speed | 19.6 to 22.9 times real time at 640 × 360; 3.5 to 4.2 times at 1280 × 720 |
| Export stopped with `kill -9` at 38% | Resumed with the finished clips kept; video and audio both 480.000 s |
| AI planner, 45 recorded runs | p50 6.5 s, p95 24.9 s (46-second sample: p50 1.5 s; 14-minute talk: p50 15.9 s) |

## What was tested

- `npm test`: 56 tests covering the engine (including 500 edits and 500 undos), captions, speaker grouping, the planner's checks, and the HTTP API from upload to download.
- The flows in [`editor/FLOWS.md`](editor/FLOWS.md) were replayed in a real browser (Chromium) at 1440 px and at 375 px before each release.
- Exports were checked with `ffprobe`, by frame number, by loudness measurement and by transcribing the export again.

## Problems met and how they were countered

Fifty problems were logged during the build; forty were fixed or countered and ten are stated limits or still open. Each one is written up with what was seen, the cause, the counter and how it was checked in **[`docs/ENGINEERING_LOG.md`](docs/ENGINEERING_LOG.md)**. A selection:

| Problem | Counter |
| --- | --- |
| Exports had a one-frame delay at every join. | Frames are counted from each clip's own start (`fps=…:start_time=0`). |
| A model cannot be trusted with timestamps. | It answers with word numbers and pause ids only; the answer is checked before anything is shown. |
| A 5-minute AI cut of a 14-minute talk clipped two word starts and left applause in. | Cut edges move into the nearest pause or the quietest moment; long sounds are listed for the model and removed. Re-transcription: 99% of expected words back in order. |
| Captions lost the last word before a cut and showed a word 7 s early. | The speech model stretches words next to applause; such words are put back where they were said. |
| Sound cleanup made the audio 34 ms longer and 25 ms late. | The noise filter's delay is trimmed off again. |
| Deleting words struck different words than selected in 51% of 5,415 selections. | A separate cut rule for hand deletions; 0 mismatches on the same selections. |
| A project could have failed to open after undo, more edits and a restart. | Every history step stores the next free id; two tests cover it. |
| The first voice model could not tell three male voices apart. | Replaced by another model; all 28 phrases of the test recording on the right speaker. |
| An export was lost when the server restarted. | Exports are rows in SQLite and resume; verified with `kill -9`. |
| The server sent 22 MB after each edit on a long history. | Projects travel as their steps only: 80 KB. Edit p95 18.4 → 9.0 ms. |
| A split took p95 318 ms with a transcript loaded. | Captions are rebuilt by binary search: p95 60 ms. |
| The model service ran out of credits during the build. | Not fixable in the app. It says so in plain words and changes nothing; the live checks that could not be made are listed as not verified. |

## Limits and what was not verified

- **One user, no accounts.** Whoever can reach the port can see and change every project. Put it behind your own login before exposing it to a network. It needs a disk that persists (SQLite and local files), so it does not fit serverless hosting as it is.
- **Not verified at 1.0.0:** live answers from the AI model (the test service was out of credits; the planner last ran live in 0.7.0), the OpenAI path of the planner, resuming an interrupted upload (last checked in Stage 2), Windows, macOS, Firefox and Safari, and sound by ear.
- **Editing:** one video track plus one B-roll row and one music file; clips cannot be reordered; caption text cannot be edited.
- **Speech:** the default model leaves out "um" and "uh" and its word times are about 0.3 s off, so a cut that does not border a pause can clip the edge of a word. Only English was tested.
- **Speakers:** one label per phrase; on a long recording with a lot of applause, applause can be taken for a speaker.

The full list is in [`editor/README.md`](editor/README.md#limits).

## Where things are

| Path | What it is |
| --- | --- |
| [`editor/`](editor/) | The app. `shared/` is the engine, captions, planner helpers and speaker grouping; `server/` is the API, uploads, indexing, planner and exports; `client/` is the React interface. Start with [`editor/README.md`](editor/README.md). |
| [`docs/ENGINEERING_LOG.md`](docs/ENGINEERING_LOG.md) | Every problem met and how it was countered |
| [`docs/architecture.md`](docs/architecture.md) | How it is built, with diagrams |
| [`docs/benchmarks.md`](docs/benchmarks.md) | What was measured, and how to repeat it |
| [`editor/FLOWS.md`](editor/FLOWS.md) | The flows replayed in a browser before each release |
| [`ROADMAP.md`](ROADMAP.md) | The five stages, the decisions made and the dated run log |
| [`docs/stage-1-prompt.md`](docs/stage-1-prompt.md) | The prompt the first stage was built from |
| [`cut-engine/`](cut-engine/) | The first command-line version (0.1), kept for reference. The project was called Cut Engine while it was built, and the roadmap and this folder keep that name. |

## Sample material, credits and licence

- The sample conversation (`editor/server/assets/sample-speech.ogg`) is a 46-second dialogue made with text-to-speech from a script written for this project. Its picture is generated by FFmpeg test sources.
- The 14-minute talk used for the measurements is John F. Kennedy's 1962 address at Rice University, from NASA audio on the Internet Archive: https://archive.org/details/NasaAudioHighlightReels. It is not in this repository.
- `editor/shared/fixtures/voices.json` holds voice prints (numbers only, no audio) of a 111-second test recording joined from clips of three speakers.
- Built by Armaan Tayal with an AI coding assistant (Perplexity Computer) in five staged runs; the run log is in [`ROADMAP.md`](ROADMAP.md).
- Speech recognition: Whisper base through `@huggingface/transformers`. Voice model: `onnx-community/wespeaker-voxceleb-resnet34-LM`. Media work: FFmpeg.
- Licence: not settled yet. `editor/package.json` carries an `MIT` field, but no LICENSE file has been added.
