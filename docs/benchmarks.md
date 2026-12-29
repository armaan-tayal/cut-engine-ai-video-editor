# Cut Engine editor 1.0: measurements

Everything here was measured on 2026-12-29 on one machine, with the production build (`npm run build && npm start`). Nothing is estimated. Where a number was taken under load, or could not be taken again, it says so.

## Machine

| | |
| --- | --- |
| CPU | 2 cores (cloud sandbox, shared) |
| Memory | about 8 GB |
| System | Linux, Node.js 20.20, FFmpeg 8.0.1 |
| Browser | Chromium (headless), 1440 × 900 |
| Speech model | Whisper base.en on the CPU, 1 indexing worker |

A laptop with 8 or more cores should do better on every line. With 2 cores, any two heavy jobs at once (speech, export, the browser itself) slow each other down, which is visible below.

## 1. 500+ timeline operations without blocking the UI

Project: a 14-minute talk with its transcript (1,699 words), already cut into 1,245 clips. 520 operations driven from the keyboard in the browser: 312 splits, 104 undos, 104 redos. Each time is from the key press to the second painted frame after it, so the lowest possible value is about 33 ms.

| Operation | p50 | p95 | max |
| --- | --- | --- | --- |
| Split | 32.3 ms | 59.8 ms | 124.7 ms |
| Undo | 36.5 ms | 56.1 ms | 65.7 ms |
| Redo | 33.4 ms | 49.8 ms | 118.0 ms |

- Gap between painted frames during the run: p50 16.7 ms, p95 33.3 ms, max 66.7 ms.
- Main-thread tasks over 50 ms: 3 in the whole run, the longest 68 ms, none over 100 ms.
- The project ended with 1,570 clips; every operation was saved.

The same run while a 3-hour file was being transcribed on the same 2 cores:

| Operation | p50 | p95 | max |
| --- | --- | --- | --- |
| Split | 41.5 ms | 114.1 ms | 215.2 ms |
| Undo | 62.3 ms | 106.3 ms | 167.9 ms |
| Redo | 54.4 ms | 90.7 ms | 136.0 ms |

- Frame gap p50 16.7 ms, p95 66.7 ms, max 183.3 ms; 84 tasks over 50 ms, the longest 148 ms, one over 100 ms.

Two things found by this test were fixed before the numbers above were taken:

- Captions were rebuilt after every edit by comparing every clip with every word. With a transcript, split took p50 175 ms and p95 318 ms. Each clip's words are now found by binary search.
- The server sent the whole project (every step with its full result) after each edit: 22 MB for 1,033 steps. It now sends the steps only (80 KB) and the browser replays them.

## 2. Latency of edit operations (server)

600 operations sent over HTTP to one project, one after another, while the 3-hour file was being indexed (`script/bench.mjs edits`). Time is the full request, including saving to SQLite.

| Operation | p50 | p95 |
| --- | --- | --- |
| Split | 1.5 ms | 8.6 ms |
| Remove a range | 1.8 ms | 10.7 ms |
| Captions on or off | 1.5 ms | 9.2 ms |
| Undo | 1.4 ms | 7.6 ms |
| Redo | 1.3 ms | 8.9 ms |
| All 600 | 1.6 ms | 9.0 ms (p99 16.5 ms, max 36.4 ms) |

- Before the change to sending steps only: p50 4.1 ms, p95 18.4 ms, p99 28.1 ms, max 80.5 ms.
- 73 of the splits were refused because they fell too close to an existing cut; they are included.
- Afterwards the project had 2,081 steps and 1,866 clips. Fetching it took 5 ms (157 KB). Opening it in the browser took 0.55 to 0.84 s, and the History tab listed all 2,082 rows.

## 3. A 3-hour file indexed in the background

File: 3 h 2 min (10,920 s), 640 × 360, 140 MB: the 14-minute talk 13 times in a row. Uploaded to the running server; the editor was used throughout.

| Step | Result |
| --- | --- |
| Upload accepted (local disk) | 0.67 s |
| Editor usable (project opens, video plays, can be cut) | at once after the upload |
| Waveform and silences ready | 17 s after the upload |
| Shot changes ready | 64 s after the upload |
| Transcript ready (22,061 words) | 47 min 54 s after the upload, see below |
| Voices compared (speaker labels) | 5 min after the transcript, while a browser benchmark ran |

About the transcript time: it is the wall-clock time of a run that was disturbed on purpose. The server was restarted four times for other tests (the transcript resumed each time; after the first restart another video's transcript went first for about 7 minutes), the speech worker was paused for the export measurements, and browser benchmarks ran on the same 2 cores. In the three stretches of two minutes or more with nothing else running, it moved at 3.0 to 3.2% per minute, which is about 33 minutes for the whole file, or 5.5 times faster than real time. An undisturbed run from start to finish was not made.

The editor during indexing, on the 3-hour project itself:

| | At 55% (12,260 words) | Transcript complete (22,061 words), speakers running |
| --- | --- | --- |
| Open the project until words show | 1.1 s | 0.6 s |
| Search "moon" | 0.48 s (35 found) | 0.10 s (65 found) |
| Click a word to jump | not timed | 145 ms |
| Delete 21 words | 160 ms | 219 ms |
| Undo that | not timed | 93 ms |
| Split, 30 times | p50 72 ms, p95 124 ms | p50 82 ms, p95 148 ms, max 176 ms |
| Undo, 30 times | p50 68 ms, p95 112 ms | p50 61 ms, p95 98 ms |
| Redo, 30 times | p50 44 ms, p95 79 ms | p50 59 ms, p95 93 ms |
| Scrolling the transcript, frame gap | p50 16.7, p95 20.7, max 38.9 ms | p50 16.7, p95 16.8, max 33.4 ms |

- Zooming the 3-hour timeline from "fit" (1,440 px) to the closest level (2.6 million px wide) and back worked; clips off screen are not drawn.
- The whole transcript is in the page at once (22,061 word elements). That is why an edit on this project costs about 80 ms instead of about 35 ms on the 14-minute one. It stays usable, but a transcript several times longer would need the list to draw only what is on screen.
- Speaker labels on this file are wrong in places. It is one voice, and the 14-minute original correctly gets no labels. On the 3-hour version, 13 short stretches (45 of the 22,061 words), most of them a sentence followed by long applause or the word "Applause" itself, were grouped as a second speaker. On long recordings with a lot of applause, expect some applause to show up as a speaker.
- With `INDEX_WORKERS=1`, a second upload gets its waveform and shots straight away but waits for its transcript until the long one is finished.

## 4. Export speed with 1, 2 and 4 workers

`RENDER_WORKERS` is the number of clips of one export encoded at the same time. Measured with nothing else running (the speech worker was paused). "Speed" is output length divided by the time taken.

14-minute talk, 640 × 360, 10 frames a second; 60 clips of 8 s each, 480 s of output:

| Workers | Time | Speed |
| --- | --- | --- |
| 1 | 24.5 s | 19.6× real time |
| 2 | 20.9 s | 22.9× |
| 4 | 21.0 s | 22.9× |

The same talk as one 840 s clip: 43 s (19.5×).

Sample conversation, 1280 × 720, 30 frames a second; 20 clips of 2 s each, 40 s of output:

| Workers | Time | Speed |
| --- | --- | --- |
| 1 | 11.4 s | 3.5× real time |
| 2 | 9.6 s | 4.2× |
| 4 | 9.8 s | 4.1× |

On 2 cores, more workers help little (about 15%), because a single FFmpeg already uses both cores. On more cores the setting should matter more; that was not measured.

## 5. Exports and restarts

- 60 clips of 8 s: the server was stopped with `kill -9` at 38%. After the restart the export carried on with the finished clips kept and completed. ffprobe: video 480.000 s, audio 480.000 s.
- In the browser, a 14-minute export: the page was reloaded at 50% and the window said the export was already under way; the server was then stopped with `kill -9` and started again; the window kept waiting and the export finished 49 s later. ffprobe: video 840.000 s (8,400 frames), audio 840.000 s.
- Exporting the same cut a second time returned the finished file at once.

## 6. Planner latency

Every planner run is timed on the server and kept in the `planner_runs` table (`GET /api/planner` reports the count, p50 and p95). These are the successful runs recorded on 2026-12-28 while Stages 3 and 4 were built. The model service was out of credits during this stage, so they were not measured again.

| Video | Runs | p50 | p95 | Fastest | Slowest |
| --- | --- | --- | --- | --- | --- |
| Sample conversation (112 words) | 21 | 1.5 s | 8.8 s | 0.7 s | 10.3 s |
| 14-minute talk (1,699 words) | 24 | 15.9 s | 27.4 s | 1.6 s | 29.8 s |
| All | 45 | 6.5 s | 24.9 s | 0.7 s | 29.8 s |

On the talk, removing a named section took 2 to 8 s and cutting to a target length 13 to 30 s. The time is almost all the model's; checking and applying a plan takes a few milliseconds.

## How to repeat this

```bash
npm run build && npm start

# Edit latency over HTTP: 600 operations on one project
node script/bench.mjs edits http://127.0.0.1:5000 <project-id> 600

# One fresh export: 60 clips of 8 seconds each
RENDER_WORKERS=2 npm start
node script/bench.mjs export http://127.0.0.1:5000 <project-id> 60 8
```

The project id is the last part of the editor's address (`/#/p/<project-id>`). The browser numbers were taken with Playwright by sending a key and waiting for two animation frames; the 3-hour file is the 14-minute talk repeated 13 times with FFmpeg (`-stream_loop 12 -c copy`).
