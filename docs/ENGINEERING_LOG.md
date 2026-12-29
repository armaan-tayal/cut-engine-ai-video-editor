# EditScribe: engineering log

Every problem met while building EditScribe (called Cut Engine during the build) from 0.1 to 1.0.0, and what was done about it. One row per problem: what was seen, why it happened, the counter, and how the counter was checked.

- Built on 2026-12-28 and 2026-12-29 in five stages. The stages, the design decisions and the dated run log are in [`ROADMAP.md`](../ROADMAP.md); this file collects the problems from it in one place.
- "Checked" means measured or replayed: `ffprobe` on the export, a re-transcription of the export, a frame count, an automated test, or the flow replayed in a real browser. Nothing was judged by ear.
- Where the cause was not established, the row says so. Nothing here is estimated.
- Test material: a 46-second two-voice sample conversation (in the repo), a 14-minute talk (John F. Kennedy's 1962 Rice University address, 1,699 words, called "the talk" below; not in the repo), a 111-second recording joined from three voices, and a 3-hour file made by repeating the talk 13 times.

## Summary

| Stage | Version | Problems logged | Fixed or countered | Left as a stated limit or open |
| --- | --- | --- | --- | --- |
| 1. Manual timeline editor | 0.2 | 1 | 1 | 0 |
| 2. Projects, upload, indexing | 0.3 | 5 | 3 | 2 |
| 3. AI edit planner | 0.4.0, 0.4.1 | 8 | 6 | 2 |
| 4. Captions and sound | 0.5.0 | 6 | 6 | 0 |
| 4. Music, exact deletions, applause | 0.6.0 | 5 | 4 | 1 |
| 4. B-roll | 0.7.0 | 5 | 4 | 1 |
| 4. Speaker labels | 0.8.0 | 3 | 2 | 1 |
| 5. Hardening | 1.0.0 | 17 | 14 | 3 |
| Total | | 50 | 40 | 10 |

The ten that were not fixed are collected under [Open issues](#open-issues-and-what-was-not-verified) with the reason for each.

## Stage 1: manual timeline editor (0.2)

| # | Problem | Cause | Counter | Checked |
| --- | --- | --- | --- | --- |
| 1 | Exports had a one-frame delay at every join between clips. | A cut that lands between two source frames was rounded to the next frame by FFmpeg's `fps` filter. | The filter is given `start_time=0`, so each clip's frames are counted from the clip's own start (`server/render.ts`). | Re-render of the test cut: 527 frames, video 17.566 s and audio 17.566 s, no gaps. |

## Stage 2: projects, resumable upload, indexing (0.3)

| # | Problem | Cause | Counter | Checked |
| --- | --- | --- | --- | --- |
| 2 | Playback started again when a clip was split right after pausing. | Not recorded in the log. | Fixed in the Stage 2 run. | Stage 2 browser run. |
| 3 | A file with only a tone was transcribed as the word "Music". | The speech model writes sound tags for audio that is not speech. | The speech worker drops bare punctuation and sound tags such as "[Music]" (`server/transcribe-worker.ts`). | A tone-only upload shows no words; replayed again on the hosted preview for 1.0. |
| 4 | Letting the speech library join long audio itself (`chunk_length_s`) wrote one sentence twice. | The library's own stitching of overlapping chunks. | The audio is cut at pauses into pieces of at most 28 s, each piece is transcribed on its own, and progress is saved per piece. | Sample transcript of 112 words. Cutting into pieces is also what lets a transcript resume after a restart. |
| 5 | The default speech model (Whisper base) leaves out "um" and "uh", and word times next to a dropped filler are about 0.3 s off. | Property of the model. | Not fixable in the model. Countered later by design: fillers are looked for in the sound between words (#11), and cut edges move into pauses (#13, #14). | Stated as a limit. |
| 6 | The speech model does not detect the language by itself. | Property of the setup used. | `WHISPER_LANGUAGE`, default `english`. | Stated as a setting; only English was tested. |

Also verified in this stage, with no fault found: an upload resumed after the server was killed and after the page was reloaded, and the file on the server had the same md5 as the original.

## Stage 3: AI edit planner (0.4.0 and 0.4.1)

| # | Problem | Cause | Counter | Checked |
| --- | --- | --- | --- | --- |
| 7 | A model can write times that do not exist or do not line up with words. | Language models are unreliable with numbers such as timestamps. | By design the model never writes times. It gets an outline with numbered words, pause ids (`P1`…) and sound ids (`S1`…) and answers with those. The answer is checked by zod and against the outline before anything is shown. | Planner tests in `shared/plan.test.ts`; plans from five different instructions reviewed in the browser. |
| 8 | A reply that was not a valid plan was sent back to the model twice instead of once. | The retry loop allowed one attempt too many. | One correction only; if the second reply is still wrong the request fails with a message and the timeline is untouched. | Test in `server/server.test.ts`: a broken answer fails with a clear message and leaves the timeline alone. |
| 9 | The model gateway refused the requests of the Anthropic client. | The client library's newer default API version is not accepted by the gateway used for testing. | The client always sends `anthropic-version: 2023-06-01` (setting `ANTHROPIC_VERSION`). | Live planner runs succeeded afterwards. |
| 10 | After an AI edit, a re-transcription of the export heard "Thanks for watching" as "So we're watching". | The cut landed on the start of the word, not in a pause, because word times are about 0.3 s off. | Led to the edge rules in #13. | See #13. |
| 11 | "Find filler sounds" finds few fillers: 1 of 6 on the sample when built (2 after the edge rules of 0.5.0). | The fillers are missing from the transcript (#5), so only sounds that no word accounts for can be found. | Kept conservative on purpose. Stated as a limit: listen before applying. | Counted on the sample. |
| 12 | On the 14-minute talk the first three planner runs failed at once with 502. It happened three times on 2026-12-28, once 8 to 11 minutes after a restart. | The credential of the test platform for the model service had lapsed. Why it lapses was not established. | Restarting the server with the credential. The failure changes nothing on the timeline. Later the message was made to say the cause (#28). | Runs succeeded after each restart. |
| 13 | A 5-minute cut of the talk clipped the start of two words. | Cuts between words spoken without a pause, with word times about 0.3 s off. | A cut edge moves into the nearest pause within 350 ms (200 ms kept before the cut, 100 ms after). Where there is no pause it moves to the quietest moment in the 300 ms before the word, if that is at least 8 dB quieter. A cut that removes the first words also removes a lead-in of up to 5 s. | New export (4:48, 10 clips) re-transcribed: 99% of the expected words back in order, none of the differences at a join; every join but one in quiet. |
| 14 | The same cut left applause in. | Applause is neither a word nor a pause, so nothing offered it for removal. | Two seconds or more of sound between words is listed for the model as `[long sound S#]` and removed when shortening. | Same export as #13. One abrupt cut out of applause that runs into speech was left; continued in #24. |

## Stage 4: captions and sound cleanup (0.5.0)

| # | Problem | Cause | Counter | Checked |
| --- | --- | --- | --- | --- |
| 15 | Captions lost the last word before a cut, and one word was shown 7 s early. | The speech model stretches words next to applause or long pauses (seen: "it." 11.5 s long, "This" starting 7 s early). | `spokenWords` and `wordMiddle` in `shared/schema.ts` put such words where they were said, for captions, the transcript panel and the planner outline. | 2-minute cut: 256 of 257 caption words found in order in a re-transcription of the export; 42 of 44 caption starts within 0.3 s of the heard word. |
| 16 | With sound cleanup on, the exported audio was 34 ms longer and 25 ms late. | The noise filter (`afftdn`) delays the sound by 1,199 samples. | The delay is trimmed off again in the final pass. | Video and audio the same length; no delay against a plain export. |
| 17 | A clip began inside the word "Houston,". | The transcript reported the word later than it was spoken, so a cut ending at that word clipped its first sound. | If a pause of at least 150 ms lies between the last removed word and the next word (looked for up to 800 ms before the reported start), the cut ends in that pause (`pauseBetween`, `LATE_WORD_MS` in `shared/plan.ts`). | Moves 21 of 1,697 possible cut ends on the talk and 2 of 110 on the sample; every clip of the new export begins and ends on a whole phrase. |
| 18 | A 2-minute cut ended on a stray "be sure". | Kept material shorter than a second was left between two cuts. | Kept material under 1 s between a words cut and the next cut, the start or the end goes with the cut (`absorbFragments`). | New 2-minute plan: 11 cuts, 10 clips, 1:59.1, no fragments. |
| 19 | On the hosted preview the Captions tab showed "No speech was found" for a moment. | The message was shown while the finished transcript was still loading. | A loading state. | Replayed on the hosted preview. |
| 20 | About 9 s of applause stayed inside one clip, and the last clip began while applause was dying away. | Applause between sentences without a pause on both sides was not offered for removal (#14 needed a pause on both sides). | Moved to the next run and fixed in 0.6.0 (#24). | See #24. |

Measured and left as it is: on that 1962 recording noise reduction gained only 3.5 dB between speech and the quietest passages. It helps with steady hiss and hum, not with applause, music or other voices.

## Stage 4: music, exact deletions, applause (0.6.0)

| # | Problem | Cause | Counter | Checked |
| --- | --- | --- | --- | --- |
| 21 | Deleting words in the transcript struck different words than were selected: selecting 5 words struck 2. | The planner's cut function (`wordsCut`) may move an edge up to 350 ms, and short words are shorter than that. Measured on 5,415 selections of 1, 3 and 8 words: 51% struck a different set of words. | Hand deletions use `selectionCut`: each edge stays between the middles of the two words it separates. `wordsCut` stays for the planner, whose cuts are whole passages. | 0 mismatches on the same 5,415 selections; the cut still lands 10 dB (talk) to 21 dB (sample) quieter than the reported word times; in the browser 5 selected words strike exactly those 5. |
| 22 | The music level slider wrote one history step per key press. | Every change of the slider was saved as an edit. | One step after the slider has rested for 500 ms. | Browser: a run of key presses gives one step "Music level −20 dB"; undo and redo. |
| 23 | A music file that was refused could stay on disk for a moment. | The rejected file was removed asynchronously. | Removed at once (`rmSync`). | Wrong files refused with their messages through the API and the browser. |
| 24 | Applause was kept inside clips (#14, #20). | Long sounds were only offered with a pause on both sides. | Long sounds are found everywhere. Where a sound runs into speech the cut starts at the quietest moment around the end of the last word and ends at the quietest moment in the second before the next word. A long sound right before removed words always goes with them (`HANGING_MS`). New quick action "Find applause and long sounds". | Talk: 9 stretches, 60.4 s; all 9 joins re-transcribed with the words on both sides intact. New 2-minute plan: no clip overlaps any listed applause; all 277 expected words heard; 9 of 10 joins quiet. |
| 25 | The tenth join is not quiet: it follows "to the moon.", where the applause starts at once. | No quiet moment exists there. | None. Stated as a limit: a fraction of a second of applause stays at such a join. | Measured in the same export. |

## Stage 4: B-roll (0.7.0)

| # | Problem | Cause | Counter | Checked |
| --- | --- | --- | --- | --- |
| 26 | A project could have failed to open after a restart. | An edit made after undo took its ids from the highest id ever used, while a replay of the edit log after a restart (which holds only the surviving steps) counted from lower numbers. A later step naming such a clip or B-roll placement would then not replay. | Every history step stores `nextId`, and an edit hands out ids from the `nextId` of the step it is made on. | A test in `shared/timeline.test.ts` and one in `server/server.test.ts`; delete and undo after a restart on the hosted preview. |
| 27 | On the hosted preview the planner's error message never arrived. | The preview's proxy replaces a 502 from the app with an empty 503. | Failures caused by the model's service are answered with 424, and `refusal()` in `server/planner.ts` words the cause: out of credits, key not accepted, asked to slow down, or not reachable. | The out-of-credits message was seen on the hosted preview. |
| 28 | Asked twice for B-roll, the plan claimed placements that it did not show. | The model suggested words that already had B-roll; the suggestions were dropped without saying so. | The model is told which words already have B-roll, and dropped suggestions are counted in a note. | Asked again, the live model answered that the fitting places were taken. |
| 29 | A suggestion in an open plan could cover B-roll that was placed by hand in the meantime. | The plan was made before the placement. | Such suggestions are disabled and marked "B-roll already there". | Not recorded as a separate check. |
| 30 | From about 23:35 IST on 2026-12-28 every planner request was answered with 402 "insufficient credits". | The account behind the test platform's model credential ran out of credits. Not something the app can fix; restarting does not help. | No retry loop. Planner screens were checked by replaying a recorded answer of the real model in the browser, and every such check is marked as not live. The app shows the cause and changes nothing. | Still open at 1.0.0, see [Open issues](#open-issues-and-what-was-not-verified). |

## Stage 4: speaker labels (0.8.0)

| # | Problem | Cause | Counter | Checked |
| --- | --- | --- | --- | --- |
| 31 | The first voice model (`Xenova/wavlm-base-plus-sv`) could not tell three male voices apart: different voices scored up to 0.90 alike, the same voice as low as 0.62. It also ran at about 10 times real time. | The model's voice prints do not separate these voices. | Replaced by `onnx-community/wespeaker-voxceleb-resnet34-LM` (about 48 times real time). Same-voice groups are 0.39 or more alike and different voices 0.23 or less, which is why the threshold is 0.3. | Three-voice recording: all 28 phrases on the right speaker with its own transcript (`shared/speakers.test.ts`); through the app 3 speakers, 8 turns, 249 of 252 words right. |
| 32 | A model that was already on disk showed "Downloading … 100%". | The download note was written whenever progress was reported. | The note is written only while progress is below 100; a cached model shows "Loading …". | Seen after a restart: "Loading the voice model", then "Telling the voices apart". |
| 33 | Three words ("so in college,") got the neighbouring speaker. | The speech model wrote the end of one man's sentence and the start of the next man's as one phrase without a pause, and there is one label per phrase. | None. Stated as a limit. | Counted on the three-voice recording. |

## Stage 5: hardening (1.0.0)

| # | Problem | Cause | Counter | Checked |
| --- | --- | --- | --- | --- |
| 34 | An export in progress was lost when the server restarted. | Export jobs were kept in memory. | An export is a row in the SQLite table `renders`. A restart puts unfinished exports back in the queue and keeps the clips already encoded; files are renamed into place only when whole. | `kill -9` at 38% of a 60-clip export: resumed and finished, 480.000 s video and audio. In the browser a 14-minute export survived a reload at 50% and a `kill -9`: 840.000 s, 8,400 frames. |
| 35 | After `kill -9`, the FFmpeg left over from the dead server wrote the same output file as the resumed export. | Both used the same temporary name. | Unfinished files carry the name of the server run that writes them. | The resumed exports in #34 are whole. The leftover process still uses CPU until it ends (limit). |
| 36 | The server sent 22 MB after each edit on a project with 1,033 steps. | Every step was sent with its full result. | A project travels as its list of steps and is replayed in the browser (`packTimeline`, `unpackTimeline`): 80 KB. | 600 edits over HTTP: p50 4.1 → 1.6 ms, p95 18.4 → 9.0 ms. |
| 37 | With a transcript loaded, a split took p50 175 ms and p95 318 ms. | Captions were rebuilt after every edit by comparing every clip with every word (80% of the edit's CPU time). | Each clip's words are found by binary search. | 520 key-driven operations on 1,245 to 1,570 clips: split p50 32 ms, p95 60 ms, no task over 100 ms. |
| 38 | Thousands of clip elements on the timeline. | One element per clip, however narrow. | Clips narrower than 4 px are painted on the timeline canvas. | Same run as #37; 2,081 steps and 1,866 clips open in under a second. |
| 39 | An unknown `/api/...` path answered 200 with the page. | The page fallback caught every path. | Unknown API paths answer `404` with a JSON message; a body that is not JSON answers 400. | API tests; replayed on the hosted preview. |
| 40 | The "not found" page was still the project template's. | Left over from the template. | Replaced by the app's own page for an unknown project and an unknown page. | Replayed on the hosted preview. |
| 41 | The page's meta description still said "Stage 1". | Left over from the first stage. | Rewritten. | Read in `client/index.html`. |
| 42 | A failed analysis showed nothing. | No error state in the editor. | A banner above the tabs says which part failed and why, with "Try again". A failed analysis stays failed until then; it is not retried on every restart. | Forced on a local server. |
| 43 | A failed export did not say why. | No reason was kept. | The export says why (disk full, a missing file, or FFmpeg's last message) and offers "Try again". | API test for a failing export; forced on a local server. |
| 44 | Controls on the phone layout were under 44 px: tabs, rows, dialog buttons, switches, slider thumbs, zoom-fit, the rename and delete dialogs. | Desktop sizes. | Every control is at least 44 px on phones, through a larger tap area where the visible size stays. | Measured at 375 px on the hosted preview. |
| 45 | The keyboard handler could crash. | It called element methods on an event target that is not an element. | Non-element targets are treated as the page body. | Keyboard flows replayed; no console errors. |
| 46 | SIGINT or SIGTERM could leave FFmpeg and the speech worker running. | No shutdown handling. | Both are stopped before the server exits (`server/app.ts`). | Not recorded as a separate check. |
| 47 | The hosted preview answered 502 or failed on its first load after its link had aged. | The preview service, not the app. | Redeploy and retry. | The full regression ran on the fresh link. |
| 48 | On the 3-hour one-voice file, applause was labelled as a second speaker on 13 short stretches (45 of 22,061 words). | Applause forms its own group of voice prints on a long recording. | None. A fix would need new thresholds that could not be checked on real long recordings with several speakers. Stated as a limit. | Counted on the 3-hour file; the 14-minute original correctly gets no labels. |
| 49 | On the 3-hour project an edit costs about 80 ms instead of about 35 ms. | The whole transcript is in the page at once (22,061 word elements). | None; it stays usable (split p50 82 ms, p95 148 ms). A transcript several times longer would need the list to draw only what is on screen. | Measured, see [`benchmarks.md`](benchmarks.md). |
| 50 | More export workers help by only about 15% on 2 cores. | A single FFmpeg already uses both cores. | None needed; `RENDER_WORKERS` defaults to the core count, at most 4. Not measured on more cores. | 1, 2 and 4 workers at two sizes, see [`benchmarks.md`](benchmarks.md). |

## Open issues and what was not verified

Not verified:

- **Live answers from the AI model at 1.0.0.** The model service used for testing was out of credits from 2026-12-28 23:35 IST (#30). The planner was last run live in 0.7.0 (45 successful runs are recorded). With speaker labels in the transcript it was checked only up to the text that is sent, never with a live answer.
- **The OpenAI path of the planner.** Written, never run. Only `claude_sonnet_5_5` through the test platform's gateway was run.
- **Resuming an interrupted upload in 1.0.0.** Last checked when it was built, in Stage 2.
- **Windows, macOS, Firefox, Safari.** Everything ran on Linux with Node.js 20, FFmpeg 8.0 and Chromium.
- **Sound by ear.** Sound was judged by measurement and by transcribing exports again.
- **Why the test platform's model credential lapsed** (#12).

Left as stated limits:

- Fillers that the transcript leaves out cannot be found by the model; the quick action finds few (#5, #11).
- The spoken language is a setting, and only English was tested (#6).
- A cut that does not border a pause can clip the edge of a word (#13).
- Where applause starts the instant a sentence ends, a fraction of a second of it stays at the join (#25).
- One speaker label per phrase, so a few words can carry the neighbour's label (#33); applause can be taken for a speaker on long recordings (#48).
- A killed server can leave an FFmpeg process running until it ends (#35).
- Very long transcripts are not drawn lazily (#49).
- The gain from more export workers was measured on 2 cores only (#50).
- One user, no accounts. The full list of limits is in [`editor/README.md`](../editor/README.md#limits).
