# Cut Engine

A video editor that runs in the browser and edits by operations, not by rewriting files. Upload a recording and it is indexed in the background (waveform, shot changes, word-level transcript, speaker labels). Cut it on the timeline or by deleting words in the transcript, let the AI planner turn an instruction into reviewable cuts, add captions, B-roll and music, and export an MP4.

## Where things are

| Path | What it is |
| --- | --- |
| [`editor/`](editor/) | The app (Express, React, TypeScript, SQLite, FFmpeg). Start with [`editor/README.md`](editor/README.md) |
| [`docs/architecture.md`](docs/architecture.md) | How it is built, with a diagram |
| [`docs/benchmarks.md`](docs/benchmarks.md) | What was measured, and how to repeat it |
| [`editor/FLOWS.md`](editor/FLOWS.md) | The flows replayed in a browser before each release |
| [`ROADMAP.md`](ROADMAP.md) | The stages, the decisions made and the dated log |
| [`cut-engine/`](cut-engine/) | The first command-line version (0.1), kept for reference |

## Run it

Needs Node.js 20 and FFmpeg.

```bash
cd editor
npm ci
npm run build && npm start   # http://localhost:5000
```

For the AI planner, copy `editor/.env.example` to `editor/.env` and add an API key and a model name. Everything else works without it.

## Status

Version 1.0.0. It is a single-user app: there are no accounts, so put it behind your own login before exposing it to a network. The limits and what was and was not tested are listed in [`editor/README.md`](editor/README.md).
