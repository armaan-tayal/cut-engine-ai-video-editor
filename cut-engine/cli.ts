import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { Timeline, Range } from "./timeline";
const [mode, file, arg, out] = process.argv.slice(2);
if (
  !file ||
  !arg ||
  !["detect", "render"].includes(mode) ||
  (mode === "render" && !out)
)
  throw Error(
    "detect input.mp4 plan.json | render input.mp4 plan.json output.mp4",
  );
const src = resolve(file);
const meta = JSON.parse(
  execFileSync(
    "ffprobe",
    ["-v", "error", "-show_streams", "-of", "json", src],
    { encoding: "utf8" },
  ),
);
const stream = (type: string) =>
  meta.streams.find((s: { codec_type: string }) => s.codec_type === type);
const timeline = new Timeline(
  Math.round(Number(stream("video")?.duration) * 1000),
);
const audio = !!stream("audio");
if (mode === "detect") {
  if (!audio) throw Error("Silence detection requires audio");
  const log = execFileSync(
    "ffmpeg",
    [
      "-nostdin",
      "-v",
      "error",
      "-i",
      src,
      "-map",
      "0:a:0",
      "-vn",
      "-af",
      "silencedetect=noise=-35dB:d=0.7,ametadata=mode=print:file=-",
      "-f",
      "null",
      "-",
    ],
    { encoding: "utf8", maxBuffer: 16000000 },
  );
  const remove: Range[] = [];
  let startMs = -1;
  for (const m of log.matchAll(/lavfi\.silence_(start|end)=([\d.e+-]+)/g)) {
    const ms = Math.round(Number(m[2]) * 1000);
    if (m[1] === "start") startMs = ms + 150;
    else {
      const endMs = Math.min(timeline.duration, ms) - 150;
      if (startMs >= 0 && endMs > startMs) remove.push({ startMs, endMs });
      startMs = -1;
    }
  }
  writeFileSync(arg, JSON.stringify({ baseRevision: 0, remove }, null, 2), {
    flag: "wx",
  });
  console.log(remove.length, "suggested cuts. Review before rendering.");
} else {
  const plan = JSON.parse(readFileSync(arg, "utf8"));
  if (
    plan?.baseRevision !== 0 ||
    !Array.isArray(plan.remove) ||
    plan.remove.length
  )
    timeline.apply(plan);
  const clips = timeline.clips;
  if (clips.length > 100)
    throw Error("Prototype render limit: 100 retained clips");
  const filters: string[] = [],
    inputs: string[] = [];
  clips.forEach(({ startMs, endMs }, i) => {
    const interval = "start=" + startMs / 1000 + ":end=" + endMs / 1000;
    filters.push(
      "[0:v:0]trim=" + interval + ",setpts=PTS-STARTPTS[v" + i + "]",
    );
    inputs.push("[v" + i + "]");
    if (audio) {
      filters.push(
        "[0:a:0]atrim=" + interval + ",asetpts=PTS-STARTPTS[a" + i + "]",
      );
      inputs.push("[a" + i + "]");
    }
  });
  filters.push(
    inputs.join("") +
      "concat=n=" +
      clips.length +
      ":v=1:a=" +
      Number(audio) +
      "[v]" +
      (audio ? "[a]" : ""),
  );
  execFileSync(
    "ffmpeg",
    [
      "-nostdin",
      "-n",
      "-v",
      "error",
      "-i",
      src,
      "-filter_complex",
      filters.join(";"),
      "-map",
      "[v]",
      ...(audio ? ["-map", "[a]", "-c:a", "aac"] : []),
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      resolve(out),
    ],
    { stdio: "inherit" },
  );
  console.log("Planned duration (ms):", timeline.duration);
}
