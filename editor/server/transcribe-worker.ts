// Speech recognition and voice comparison run in their own process: the models
// need a few hundred megabytes and all the CPU they can get, and neither
// should touch the server.
import { spawn } from "node:child_process";
import type { Word } from "@shared/schema";
import type { Range } from "@shared/timeline";

type TranscribeJob = { type?: "transcribe"; file: string; segments: Range[]; firstIndex: number; model: string; language: string; cacheDir: string };
/** Make a voice print for each stretch of speech; see shared/speakers.ts. */
type VoicesJob = { type: "voices"; file: string; phrases: Range[]; model: string; cacheDir: string };
type Job = TranscribeJob | VoicesJob;
/** Longest stretch of one phrase the voice model listens to. */
const MAX_VOICE_MS = 15000;
/** Phrases are decoded together in stretches of about this length, to start FFmpeg less often. */
const DECODE_MS = 60000;
const send = (message: unknown) => process.send!(message);
const SOUND_LABEL = /^(music|applause|laughter|laughs|silence|noise|beep|sound|blank|audio)[.!,]?$/i;

/** Decode one stretch of the audio as 16 kHz mono floats, which is what Whisper expects. */
function decode(file: string, { startMs, endMs }: Range) {
  return new Promise<Float32Array>((resolve, reject) => {
    const child = spawn(
      "ffmpeg",
      ["-nostdin", "-v", "error", "-ss", String(startMs / 1000), "-t", String((endMs - startMs) / 1000),
        "-i", file, "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000", "-f", "f32le", "-"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error("The audio could not be decoded."));
      const bytes = Buffer.concat(chunks);
      const samples = new Float32Array(Math.floor(bytes.length / 4));
      for (let i = 0; i < samples.length; i++) samples[i] = bytes.readFloatLE(i * 4);
      resolve(samples);
    });
  });
}

const downloadNote = (what: string) => (p: any) => {
  // A model that is already on disk reports 100% straight away; that is not a download.
  if (p.status === "progress" && String(p.file).endsWith(".onnx") && p.total > 5e6 && p.progress < 100)
    send({ type: "note", note: `Downloading the ${what} model, first run only (${Math.round(p.progress)}%)` });
};

/**
 * One voice print per phrase, reported as it is made. A phrase with almost no
 * audio gets null. The phrases must be in order of time.
 */
export async function voicePrints(job: Omit<VoicesJob, "type">, report: (index: number, print: number[] | null) => void, note: (p: any) => void = () => {}) {
  const { AutoModel, AutoProcessor, env } = await import("@huggingface/transformers");
  env.cacheDir = job.cacheDir;
  const processor = await AutoProcessor.from_pretrained(job.model);
  const model: any = await AutoModel.from_pretrained(job.model, { dtype: "fp32", progress_callback: note });
  for (let first = 0; first < job.phrases.length; ) {
    let last = first;
    while (last + 1 < job.phrases.length && job.phrases[last + 1].endMs - job.phrases[first].startMs <= DECODE_MS) last++;
    const startMs = Math.max(0, job.phrases[first].startMs - 50);
    const audio = await decode(job.file, { startMs, endMs: job.phrases[last].endMs + 50 });
    for (let i = first; i <= last; i++) {
      const phrase = job.phrases[i];
      // The middle of a very long phrase is enough to know the voice.
      const extra = Math.max(0, phrase.endMs - phrase.startMs - MAX_VOICE_MS) / 2;
      const from = Math.max(0, Math.round((phrase.startMs + extra - 50 - startMs) * 16));
      const to = Math.min(audio.length, Math.round((phrase.endMs - extra + 50 - startMs) * 16));
      // The model needs at least a few hundred samples to produce anything.
      if (to - from < 4000) {
        report(i, null);
        continue;
      }
      const output = await model(await processor(audio.subarray(from, to)));
      // Voice models name their answer differently; it is one vector either way.
      report(i, Array.from((output.embeddings ?? output.last_hidden_state).data as Float32Array));
    }
    first = last + 1;
  }
}

// The server went away (stopped or crashed): there is nobody left to report to.
process.on("disconnect", () => process.exit(0));

process.on("message", async (job: Job) => {
  try {
    if (job.type === "voices") {
      send({ type: "note", note: "Loading the voice model" });
      await voicePrints(job, (index, print) => send({ type: "print", index, print }), downloadNote("voice"));
      send({ type: "done" });
      process.exit(0);
    }
    const { pipeline, env } = await import("@huggingface/transformers");
    env.cacheDir = job.cacheDir;
    send({ type: "note", note: "Loading the speech model" });
    const recognise: any = await pipeline("automatic-speech-recognition", job.model, {
      dtype: "q8",
      progress_callback: downloadNote("speech"),
    });
    for (let i = 0; i < job.segments.length; i++) {
      const segment = job.segments[i];
      const audio = await decode(job.file, segment);
      const words: Word[] = [];
      if (audio.length > 1600) {
        const result = await recognise(audio, { return_timestamps: "word", language: job.language, task: "transcribe" });
        const length = segment.endMs - segment.startMs;
        for (const chunk of result.chunks ?? []) {
          const text = String(chunk.text).trim();
          const start = Math.round(chunk.timestamp[0] * 1000);
          const end = Math.round((chunk.timestamp[1] ?? chunk.timestamp[0]) * 1000);
          // Drop empty tokens and anything the model placed outside the audio it was given.
          // Also drop bare punctuation and sound tags such as "[Music]".
          if (!text || !(start < length) || !/[a-z0-9\u00C0-\uFFFF]/i.test(text) || /^[\[(*♪]|[\])*♪]$/.test(text)) continue;
          const s = segment.startMs + Math.max(0, start);
          words.push({ t: text, s, e: Math.max(s + 20, segment.startMs + Math.min(end, length)) });
        }
      }
      // On music or noise the model tends to answer with a lone label such as "Music".
      const onlyLabels = words.length <= 2 && words.every((word) => SOUND_LABEL.test(word.t));
      send({ type: "segment", index: job.firstIndex + i, words: onlyLabels ? [] : words });
    }
    send({ type: "done" });
    process.exit(0);
  } catch (error) {
    send({ type: "error", message: error instanceof Error ? error.message : String(error) });
    process.exit(1);
  }
});
