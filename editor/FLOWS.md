# Main flows

Replay these in a real browser after every change, at desktop width and at 375 px. `npm test` covers the server side of most of them (`server/api.test.ts`).

## Home, first visit
- Start: `/` with no projects
- Expect: "No projects yet…" and a drop area with "Try the sample"

## Open the sample
- Steps: click "Try the sample"
- Expect: editor opens on "Sample conversation"; timecode "00:00.0 / 00:46.0"; "1 clip · 5 shots" once indexing ends; four shot markers on the ruler; a transcript of about 112 words (the first run shows "Downloading the speech model")

## Upload a video
- Steps: choose an MP4 with the file picker (or drop it)
- Expect: "Uploading name · N% of size", then the editor with the file name as the title; indexing statuses clear one by one

## Resume an interrupted upload
- Steps: start a large upload on a slow connection, stop the server part-way, start it again, click Resume
- Expect: "Reconnecting", then "stopped at N%" with Resume; it continues from the same percentage; the stored file is byte-identical to the original (md5)
- Variant: reload the page mid-upload and choose the same file again; it continues from where it stopped

## Cancel an upload
- Steps: click Cancel while uploading
- Expect: the status disappears; no project is created

## Upload something that is not a video
- Steps: choose a text file renamed to .mp4; choose a .txt file
- Expect: "That file could not be read as a video. Try an MP4 or MOV file."; "Use an MP4, MOV, M4V, WebM or MKV file."; page stays usable

## A video with no speech
- Steps: upload a clip that only has a tone or music
- Expect: Transcript tab says "No speech was found in this video."

## Play and pause
- Steps: click Play, wait, click Pause
- Expect: timecode advances, the spoken word is highlighted in the transcript, then both hold
- Also: pause and press S straight away; playback must stay paused

## Transcript: jump, select, delete
- Steps: click a word; Shift-click a later word (or drag across words); press Delete or click "Delete N words"
- Expect: the playhead jumps to the word; the selection is highlighted with the length that deleting it will remove (the words plus the part of the pauses around them that goes); after deleting, exactly the selected words are struck through, never a neighbour, the total drops by that length and History gains one entry; selecting only struck words shows a disabled "Already cut"
- Phone: tap a word, tap a second word to extend, then "Delete N words"

## Transcript: search and keyboard
- Steps: type a phrase in "Search words", Enter for the next match; clear it; focus the transcript and use the arrow keys, Shift+arrows, Delete, Escape
- Expect: "N found" then "i/N"; "0 found" for a missing phrase; keyboard selection behaves like the mouse

## Split, select, trim, delete
- Steps: click the ruler at about 10 s, press S; click at 20 s, click Split; click clip 2; drag its right edge left; press Delete
- Expect: 2 clips → 3 clips; total shrinks after trim; 2 clips after delete

## Undo, redo, history
- Steps: Ctrl+Z, Ctrl+Shift+Z; open History; click an earlier step, then the last
- Expect: totals follow each step; current step is highlighted; the header shows "Saved"

## Remove silences
- Steps: Silences tab → "Remove N silences"
- Expect: clip count rises, total drops by the amount shown; one History entry

## AI plan: review, apply, undo
- Steps: AI edit tab → type "Remove the retakes and tighten the long pauses" → Plan the edit; switch the first cut off; click the second cut; Apply; History tab; Ctrl+Z; Ctrl+Shift+Z; reload
- Expect: "Reading the transcript and planning…" with seconds; a summary, "N of N cuts on · removes X · new length Y · planned in Z"; cuts marked red on the timeline; totals change when a cut is switched off; the playhead moves to just before the clicked cut; after Apply "Applied N cuts as one step", the total matches "new length", and History has one new entry "AI: …" with an AI badge; undo returns the exact previous clips; the badge is still there after a reload
- Also try: "Cut this to 30 seconds and keep the main points" (new length within about 3 s of 30), "Remove the sign-off at the end" (one cut at the end), "Add background music" (a plan with no cuts and an explanation; only "Back" is offered)

## Quick actions
- Steps: AI edit tab → Tighten pauses → Discard; Find filler sounds → Apply
- Expect: no waiting; a reviewable list each time; applying adds one History entry without an AI badge
- Steps (0.6.0): on a talk with applause → Find applause and long sounds
- Expect: "Found N stretches of applause, laughter or other sound between sentences…", each row "Applause or another long sound without words" with its length; on a video without any (the sample): "No applause or other long sound was found between the sentences." and only "Back"

## Planner errors and cancel
- Steps: with the plans request made to fail (424, or the server stopped), Plan the edit; then with a slow request, press Cancel
- Expect: a red message under the button that says nothing was changed; the instruction is still in the box; after Cancel the button is back and there is no message; the timeline total never changes

## Planner switched off
- Steps: start the server without an API key, open the AI edit tab
- Expect: "The AI planner is switched off…" with the reason, "Plan the edit" disabled, both quick actions still work

## Split on a cut is refused
- Steps: press ↑ to jump to a cut, click Split
- Expect: notice "Move the playhead further inside a clip to split it."

## Zoom
- Steps: zoom in twice, Fit
- Expect: timeline scrolls horizontally when zoomed; Fit shows everything

## Export and download
- Steps: Export MP4 → wait → Download MP4
- Expect: "Finished. The file is … long."; file `<name>-edit.mp4`; ffprobe video and audio durations equal the timeline total within one frame

## Everything survives a reload and a restart
- Steps: make edits, undo one, reload the page; restart the server, reload again
- Expect: same clips, same history, same undo position; redo still works; the home card shows the new length and edit count

## Rename and delete a project
- Steps: home → card menu → Rename, type a name, Save; card menu → Delete → confirm
- Expect: the card shows the new name; after deleting, the card is gone and its files are removed from `media-data/media`

## Unknown project
- Steps: open `/#/p/does-not-exist`
- Expect: "This project no longer exists" with a link back

## Phone layout
- Steps: open home and the editor at 375 px
- Expect: preview, timeline, panel stacked; no horizontal page scroll; every control at least 44 px tall (since 1.0.0)

## Captions (0.5.0)
- Steps: "Captions" tab → Show captions on → click a caption in the list → change Size and Position → play
- Expect: the caption appears over the picture (not over the black bars), changes with the playhead, moves to the top; each change is one history step; undo and redo move through them; the state survives a reload and a server restart
- Steps: remove some words or run a quick action
- Expect: the caption list is rebuilt for the cut; no caption runs across a join; the last word before a cut is still captioned
- Steps: ".srt" and ".vtt"
- Expect: a file named after the project downloads; its last caption ends at or before the export length
- Steps: open a project and click "Captions" straight away (slow connection or the hosted preview)
- Expect: "Loading the transcript…" with placeholders until the words arrive; never "No speech was found" for a video that has speech
- A video with no audio shows "This video has no audio track, so there is nothing to caption."

## Sound cleanup (0.5.0)
- Steps: "Sound" tab → both switches on → Export MP4
- Expect: the dialog says "Included: N captions burned in, background noise reduced, loudness evened out."; when finished it reports "Loudness went from X to -16 LUFS."
- Check the file: ffprobe video and audio durations equal within one frame; `ffmpeg -i file -af ebur128 -f null -` reports I within 0.5 LU of -16; a frame taken while someone speaks shows the caption; sound is not delayed against an export without cleanup
- A video with no audio shows "This video has no audio track, so there is no sound to clean up." and exports without the "Included" line

## Phone layout of the panel (0.5.0)
- At 375 px the seven tabs sit in two rows (four, then three with History twice as wide), each 44 px tall; no horizontal page scroll

## Planner on a long talk (0.4.1)
- Upload a talk of 10 minutes or more with applause; wait for the transcript
- "AI edit" → "Cut this to 5 minutes and keep the main points" → a plan within about 30 s, new length within 10% of 5:00
- Expect: if the opening words are cut, the first cut starts at 00:00.0; applause with a pause on both sides is inside a cut or listed as "Applause or another long sound without words"
- Apply → one history entry with the AI badge → one undo gives back a single clip of the full length → redo
- Export → the file length matches the timeline; at each join the audio just before and after is quiet (no word cut at its start)

- Since 0.5.0: a plan never leaves less than 1 s of kept material between a removed passage and the next cut or the end (no stray word fragment at a join); a cut never ends inside a word whose reported start is late: when a pause lies just before that word, the cut ends in the pause (the first sound of the next kept word is heard in full)
- Since 0.6.0: a plan to a length keeps no applause inside a clip. Applause is cut even where the speaker starts over it, and applause right before removed words goes with them. Check: no kept clip overlaps a stretch that "Find applause and long sounds" lists on the uncut talk.

## B-roll (0.7.0)
- Steps: "B-roll" tab → "Add a B-roll clip" → pick a video; type a description and leave the field
- Expect: progress while it uploads; the clip appears with its poster, length and size; a B-roll row appears on the timeline above the clips; the description is kept after a reload
- Wrong files: an MP3 → "Use an MP4, MOV, M4V, WebM or MKV file."; a text file renamed .mp4 → "That file could not be read as a video. Try an MP4 or MOV file."; nothing is added
- Steps: move the playhead → "Place at playhead"; again with the playhead inside that placement; again 0.5 s before another placement; again 2 s before the end
- Expect: a 5 s box in the B-roll row and History "B-roll: <name>"; inside existing B-roll a message and nothing added; the short gap and the end give a shorter placement
- Steps: seek into the placement; play through it; play across a cut that lies under it
- Expect: the B-roll picture covers the video with the main sound going on; after a seek it shows the right moment of the clip; it disappears at the end of the box; across the cut it plays on without a jump; captions stay on top
- Steps: click the box; drag it; drag its right edge past the clip's length; drag its left edge; drop it onto another placement; press Delete; Ctrl+Z
- Expect: selected box in the accent colour and the button reads "Remove B-roll"; the move is one History step ("Moved B-roll: …"); the right edge stops at the clip's length; the left edge starts later in the file and cannot go before its start; the drop onto another is refused with "Two B-roll clips cannot cover the same moment…" and nothing is saved; Delete removes it and undo brings it back
- Steps: remove a library clip that is on the timeline with its bin button; undo
- Expect: its placements go in the same step; undo brings back the placements (shown again only while the file exists)
- Steps: Export MP4
- Expect: "Included: … N B-roll clips."; checked by frame number, each placement covers exactly the frames from its start up to its end, continues across cuts, a vertical clip fills the frame without stretching; audio and video lengths equal within one frame
- Steps (planner): describe the clips; AI edit → "Remove the false start and add B-roll where it fits"
- Expect: the review lists the cut and, under it, one row per placement (time, "B-roll N s", file name, the words it covers, a reason), each outlined in the B-roll row of the timeline; totals read "1 of 1 cut on · … · 2 of 2 B-roll on"; switching one off removes its outline and changes the button ("Apply 1 cut and 1 B-roll"); with everything off the button is disabled; Apply → "Applied 1 cut and 2 B-roll as one step", one "AI: …" History entry; one undo removes the cut and the B-roll together
- Steps (planner): ask for B-roll again where it already is; ask with no described clip
- Expect: an empty plan whose summary says the fitting places are taken (if the model suggests them anyway they are left out and a note says how many); with no described clip the summary says there is nothing to place
- Steps (planner): with a plan open, place B-roll by hand over a suggested spot, return to the plan
- Expect: that suggestion reads "B-roll already there" and cannot be switched on; the rest still applies
- Steps: undo a step, make a different edit that creates a clip or a placement, then trim, delete or move that new one; restart the server; reload
- Expect: the project opens with the same history and the same clips and placements
- Model refused (out of credits, bad key): "The AI service says the account it runs on is out of credits. Nothing was changed. Editing by hand and the quick actions still work." also on the hosted preview; quick actions still work
- Phone (375 px): seven tabs in rows without truncation; no horizontal page scroll

## Music bed (0.6.0)
- Steps: "Sound" tab → "Add a music file" → pick an MP3
- Expect: progress while it uploads; the file appears in the list, is selected, and History gains "Music: <name>"; the level slider and the "Lower the music under speech" switch appear
- Wrong files: a text file renamed .mp3 → "That file could not be read as audio. Try an MP3, M4A or WAV file."; a silent file → "That file is silent, so there is no music in it."; a .txt → "Use an MP3, M4A, AAC, WAV, OGG, Opus or FLAC file."; nothing is added
- Steps: play; seek; pause
- Expect: the music plays with the video, in step after a seek (it loops when shorter than the edit), is quieter while words are spoken when ducking is on, and stops on pause
- Steps: move the level slider (mouse or arrow keys), wait half a second; toggle "Lower the music under speech"; choose "No music"; undo and redo through all of it; reload; restart the server
- Expect: one History step per rest of the slider ("Music level −20 dB"), one per switch and per choice; undo and redo restore each state; everything survives the reload and the restart
- Steps: Export MP4
- Expect: "Included: … music added and lowered under speech." (or "music added." without ducking); ffprobe audio and video durations equal within one frame; measured against an export without music, the music sits at about the chosen level below the speech in pauses and about 11 to 13 dB lower under words; overall loudness within 0.5 LU of −16 with "Even out loudness" on; peak at or below −1 dBFS; speech not delayed
- Steps: remove the file with its bin button; undo to a step that used it
- Expect: the file leaves the list; steps that used it show "The music used at this step was removed from the project, so it plays without music." and export without music
- A video without sound: the Sound tab shows the no-audio message and the Music section with "…the music is its whole soundtrack…"; no level slider; the export has an audio track as long as the video
- Phone (375 px): rows and buttons at least 44 px tall; no horizontal page scroll

## Speaker labels (0.8.0)
- Steps: open the sample; open a video with one voice (the Rice talk); upload a video with several voices
- Expect: the sample's transcript shows "Speaker 1" / "Speaker 2" above each turn (7 turns), with a thin line between turns; the one-voice video shows no labels and no status line; during indexing of an upload, after the transcript is finished, a small line under the tabs reads "Loading the voice model" then "Telling the voices apart · N%" and disappears when the labels appear (the three-voice test recording: 3 speakers, 8 turns)
- Steps: click a speaker's name; Delete (button or key); Ctrl+Z. With the keyboard: Tab to a name, Enter, Delete
- Expect: every word of that turn is selected and the button reads "Delete N words" (words already cut are not counted); deleting is one History step ("Deleted N words: …") and strikes exactly that turn; undo restores it; the hint under the transcript mentions the speaker names only when there are labels
- Steps: word click, drag and Shift-click across a change of speaker; search
- Expect: unchanged; a selection can span two speakers
- Steps (planner): "Remove everything the second speaker says"
- Expect: the transcript the model is given has "Speaker N:" on every spoken line (lines of pauses alone have none); the plan cuts the second speaker's turns. With one voice or while the voices are still being compared the lines carry no labels
- Server started with `SPEAKER_MODEL=off`: no labels, no status line, everything else unchanged
- Phone (375 px): speaker names are 44 px tall tap targets; tapping one selects the turn; no horizontal page scroll

## Export again, and the same cut twice (1.0.0)
- Steps: export a cut; close the window; click "Export MP4" again
- Expect: no new render; "This cut was already exported just now. The file is … long." with "Close", "Export again" and "Download MP4"; the download is the same file
- Steps: click "Export again"
- Expect: "Rendering · N%", then "Finished. The file is … long."; a new file; no "Export again" button this time
- Steps: change the cut (delete a word), export
- Expect: a new render, not the old file

## Export goes on through a reload and a restart (1.0.0)
- Steps: start an export of a long cut; reload the page while it renders; click "Export MP4"
- Expect: "Rendering · N% This export was already under way, so it carries on from where it was."; N is not back at 0
- Steps: stop the server while the window is open (even with `kill -9`), start it again
- Expect: the window waits, then the percentage goes on and the export ends with "Finished." and a download; ffprobe: video and audio as long as the cut
- Also: "Cancel render" in the window cancels it; the next "Export MP4" starts from 0

## A failed export says why (1.0.0)
- Steps: make the source file unreadable on the server (move it away), export
- Expect: in red, "A file this export needs is no longer on the server. Reload the project and export again." with "Close" and "Try again"; no download
- Steps: put the file back, click "Try again"
- Expect: the export runs and finishes

## Analysis that failed (1.0.0)
- Start: a video whose transcript (or another index) failed, for example because the speech model could not be downloaded
- Expect: a box above the tabs: "The analysis of this video did not finish for the transcript. Everything else still works." with the reason and "Try again"; play, split and export still work; on a phone the box is above the tabs and the button is at least 44 px tall
- Steps: click "Try again" (or focus it and press Enter)
- Expect: the box goes away, the Transcript tab shows the progress again and then the words

## Long projects stay quick (1.0.0)
- Start: a project with more than a thousand clips and more than a thousand history steps (`node script/bench.mjs edits <base> <project> 600` makes one)
- Expect: opens in about a second; split (S), undo and redo each show within a few frames; clips too narrow to grab are drawn as lines until zoomed in; "Saved" returns after the last edit; History lists every step
- Also: a 3-hour video: the transcript panel scrolls, search finds and counts matches, clicking a word seeks, deleting words works while the rest is still being transcribed

## API answers in JSON (1.0.0)
- Steps: `GET /api/nothing`; `POST /api/renders` with a body that is not JSON; `GET /api/renders/unknown`
- Expect: 404 `{"message":"There is nothing at this address."}`; 400 `{"message":"The request is not valid JSON."}`; 404 with a message. Never the HTML page.
