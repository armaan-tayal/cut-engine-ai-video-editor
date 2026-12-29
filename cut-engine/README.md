# Cut Engine 0.1
Local prototype for one MP4 with a known video duration, even dimensions and synchronized zero-based audio/video. Install Node 20+, npm and FFmpeg with ffprobe and libx264 on PATH.

```sh
npm install
npm test
node dist/cli.js detect input.mp4 plan.json
# Inspect plan.json, adjust or delete cuts, then:
node dist/cli.js render input.mp4 plan.json output.mp4
```

Use fresh output names. Detection suggests removing the middle of quiet intervals at least 700 ms long, retaining 150 ms on both sides. Quiet speech and intentional pauses can be misclassified. No media leaves your machine. To skip detection, create plan.json manually, for example to cut seconds 2 to 4:

```json
{"baseRevision":0,"remove":[{"startMs":2000,"endMs":4000}]}
```

Ranges are sorted, non-overlapping, start inclusive and end exclusive, in pre-edit timeline milliseconds. Each CLI invocation starts at revision zero. Empty removal lists render unchanged content with re-encoding. Timeline history lives in memory; import Timeline for consecutive edits, undo and redo. Revisions advance on undo/redo to invalidate stale proposals. The renderer caps retained segments at 100; actual output is frame and sample constrained.

Next: bind plans to a source ID, index word timestamps and scenes, let the model select candidate IDs, preview the diff and require approval before applying. No model, cloud storage, persistent history, multi-track UI or queue yet. The 500-edit test checks correctness, not browser responsiveness.
