// The AI edit planner. It shows a language model the transcript, pauses and
// shot changes of what is on the timeline, and the described B-roll clips of
// the project, and asks for cuts and B-roll placements. The answer is
// checked against a schema and against the transcript; only a valid answer
// becomes a plan, and a plan is only a proposal the person still has to apply.
import { randomUUID } from "node:crypto";
import type { LevelsData, ScenesData, TranscriptData } from "@shared/schema";
import {
  PlanError, buildOutline, coveredWords, modelPlanSchema, outlineText, readAudio, resolveModelPlan, resolvePlacements,
  type BrollClip, type EditPlan, type PlanCut, type PlanPlacement, type PlannerInfo,
} from "@shared/plan";
import { speakerOfWords, type SpeakersData } from "@shared/speakers";
import { currentClips, currentExtras, durationOf, sourceRangesToTimeline, type Clip, type Range } from "@shared/timeline";
import { db } from "./db";
import { getIndexData } from "./media";
import { getProject } from "./projects";

type Turn = { role: "user" | "assistant"; content: string };
/** Sends one conversation to a model and returns its text answer. */
export type Ask = (system: string, turns: Turn[], signal?: AbortSignal) => Promise<string>;

/** Longest transcript sent in one request. About 90 minutes of speech. */
const MAX_WORDS = 15000;
const MAX_ATTEMPTS = 3;
const MODEL = process.env.PLANNER_MODEL || "claude_sonnet_5_5";
const PROVIDER =
  process.env.PLANNER_PROVIDER || (process.env.ANTHROPIC_API_KEY ? "anthropic" : process.env.OPENAI_API_KEY ? "openai" : "");

/** An error whose message is safe to show, with the HTTP status to answer with. */
export class PlannerError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const SYSTEM = `You plan edits for a video editor. You are given the transcript of a video and one instruction from the person editing it. You answer with the parts to remove and, when the person asks for it, where to show B-roll clips from their library. You cannot reorder or rewrite anything, and you cannot add anything except those clips.

How to read the transcript
- Each line starts with the time it begins at, in seconds.
- Every spoken word is written as number:word. The numbers are how you refer to words.
- [pause P3 1.2s] is a silence of 1.2 seconds with the id P3.
- [sound S1 0.5s] is a sound with no words, such as "um", a breath or a laugh, with the id S1.
- [long sound S2 8.5s] is 8.5 seconds without words that are not silent, usually applause, laughter or music, with the id S2.
- [shot] marks where the picture changes to a new shot.
- Word timing is approximate. Very short hesitations may be missing from the transcript.
- When more than one voice was told apart, each line says who is speaking: "Speaker 1:", "Speaker 2:" and so on, numbered in the order they first speak. The labels come from comparing voices; a very short phrase can carry the wrong one. Without these labels, treat the video as one speaker and say so in the summary if the instruction depends on who is speaking.

B-roll
- B-roll is a clip that covers the picture while the speech goes on underneath.
- The clips the person has are listed after the transcript, each with an id such as B1, its length and what it shows. If none are listed, you cannot place any.

How to answer
Answer with one JSON object and nothing else:
{"summary": "one sentence saying what the plan does", "targetSeconds": null, "cuts": [{"from": 12, "to": 20, "reason": "why"}, {"gap": "P3", "reason": "why"}], "placements": [{"from": 30, "to": 41, "clip": "B1", "reason": "why"}]}
- {"from": a, "to": b} removes words a to b, both included. Use the numbers from the transcript.
- {"gap": "P3"} shortens that pause to a natural length. {"gap": "S1"} removes that sound.
- "reason": at most 12 words, plain language, about the content.
- "targetSeconds": the length the person asked for in seconds, or null if they did not ask for a length.
- "placements": {"from": a, "to": b, "clip": "B1"} shows clip B1 over words a to b, both included, starting when word a starts. Leave the list empty unless the instruction asks for B-roll, cutaways or covering something with pictures.

Rules
- Do only what the instruction asks. If it asks for nothing that removing parts or placing B-roll can do, answer with empty lists and say so in "summary".
- Place a clip only over words that are about what the clip shows. If no listed clip fits anything that is said, place none and say so in "summary".
- A placement lasts as long as its words, usually 2 to 8 seconds, and never longer than the clip. Start it at the start of a sentence or phrase.
- Never place B-roll over words you remove, and never two clips over the same words. Use each clip once unless asked otherwise.
- Words listed as already having B-roll are taken: never place anything over them. If every place that fits is taken, place none and say so in "summary".
- What is left must still make sense when played from start to end: no half sentences, no answer without its question.
- Prefer removing whole sentences or phrases. Start and end cuts at sentence ends or pauses where you can.
- When someone restarts a sentence, remove the failed attempt and anything said about restarting, and keep the good take.
- When asked for a length, remove the least important parts until the result is close to it, and keep the opening idea and the conclusion if you can.
- When asked for a length, or to tighten or shorten, also remove every long sound, unless the instruction says to keep applause or music. A long sound next to words you remove goes with them.
- Cuts must not overlap.`;

function extractJson(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new PlanError("The model did not answer with a plan.");
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new PlanError("The model's plan could not be read.");
  }
}

export type PlanInput = {
  instruction: string;
  words: TranscriptData["words"];
  levels: LevelsData | null;
  shots: number[];
  /** Who says what, when voices were told apart. */
  speakers?: SpeakersData | null;
  clips: readonly Clip[];
  sourceDurationMs: number;
  /** The project's B-roll clips that have a description. */
  broll?: readonly BrollClip[];
  /** Where B-roll already is, in source time. */
  taken?: readonly Range[];
};

/**
 * Ask for a plan and check it. A reply that is not a valid plan is sent back
 * to the model once with the reason; after that the request fails. Nothing
 * here can change a timeline.
 */
// Failures of the model are answered with 424, not 502: the hosted preview's proxy replaces a
// 502 from this server with an empty 503, and the message below would never reach the person.
/** What to tell the person when the model's service turns the request down. Waiting helps with some causes only. */
export function refusal(error: unknown): string {
  const status = Number((error as { status?: unknown } | null)?.status);
  const text = String((error as { message?: unknown } | null)?.message ?? error);
  if (status === 402 || /insufficient.credits|billing|quota/i.test(text))
    return "The AI service says the account it runs on is out of credits. Nothing was changed. Editing by hand and the quick actions still work.";
  if (status === 401 || status === 403) return "The AI service did not accept the server's key. Nothing was changed. Editing by hand and the quick actions still work.";
  if (status === 429) return "The AI service is busy and asked to slow down. Nothing was changed. Try again in a minute.";
  return "The AI model could not be reached or refused the request. Nothing was changed. Try again in a moment.";
}

export async function planEdit(input: PlanInput, ask: Ask, signal?: AbortSignal): Promise<{ summary: string; cuts: PlanCut[]; placements: PlanPlacement[]; skipped: number; attempts: number }> {
  const levels = input.levels ? Buffer.from(input.levels.levels, "base64") : null;
  const audio = readAudio(levels, input.levels?.bucketMs ?? 50, input.sourceDurationMs);
  const outline = buildOutline(input.words, audio, input.clips, input.shots);
  if (!outline.keptWords.size) throw new PlannerError(422, "There are no spoken words on the timeline to plan with.");
  if (outline.keptWords.size > MAX_WORDS)
    throw new PlannerError(422, `This transcript has ${outline.keptWords.size} words. The planner reads up to ${MAX_WORDS} at a time.`);
  const nowMs = durationOf(input.clips);
  const library = input.broll ?? [];
  const listed = library.length
    ? library.map((clip) => `${clip.ref} (${(clip.durationMs / 1000).toFixed(1)}s): ${clip.description}`).join("\n")
    : "none";
  const covered = coveredWords(input.words, outline, input.taken ?? []);
  const takenText = covered.length ? `\nWords that already have B-roll: ${covered.map(([from, to]) => (from === to ? `${from}` : `${from} to ${to}`)).join(", ")}` : "";
  const turns: Turn[] = [
    {
      role: "user",
      content: `The video is ${(nowMs / 1000).toFixed(1)} seconds long.\n\nTranscript:\n${outlineText(outline, speakerOfWords(input.speakers, input.words.length))}\n\nB-roll clips:\n${listed}${takenText}\n\nInstruction: ${input.instruction}`,
    },
  ];
  let problem = "";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const reply = await ask(SYSTEM, turns, signal);
    try {
      const parsed = modelPlanSchema.safeParse(extractJson(reply));
      if (!parsed.success) throw new PlanError("The model's plan was not in the expected form.");
      const cuts = resolveModelPlan(parsed.data, input.words, outline, audio, input.clips);
      const { placements, skipped } = resolvePlacements(parsed.data, input.words, outline, library, input.clips, cuts, input.taken ?? [], input.sourceDurationMs);
      const leftMs = nowMs - durationOf(sourceRangesToTimeline(input.clips, cuts));
      if (leftMs < 1000 && cuts.length) throw new PlanError("The plan would remove almost the whole video.");
      const target = parsed.data.targetSeconds;
      const missBy = target ? leftMs / 1000 - target : 0;
      // A length was asked for and missed by more than 10% (and more than 1.5 s): say so and ask again.
      if (target && attempt < MAX_ATTEMPTS && Math.abs(missBy) > Math.max(1.5, target * 0.1)) {
        turns.push({ role: "assistant", content: reply });
        turns.push({
          role: "user",
          content: `With these cuts the video would be ${(leftMs / 1000).toFixed(1)} seconds long, which is ${Math.abs(missBy).toFixed(1)} seconds too ${missBy > 0 ? "long" : "short"} for the ${target} seconds asked for. Answer again with the complete corrected JSON plan.`,
        });
        continue;
      }
      return { summary: parsed.data.summary, cuts, placements, skipped, attempts: attempt };
    } catch (error) {
      if (!(error instanceof PlanError)) throw error;
      problem = error.message;
      if (attempt === MAX_ATTEMPTS || turns.length >= 3) break; // one correction only
      turns.push({ role: "assistant", content: reply });
      turns.push({ role: "user", content: `That answer cannot be used: ${problem} Answer again with only the JSON object described.` });
    }
  }
  throw new PlannerError(424, `${problem} Nothing was changed. Try again or word the instruction differently.`);
}

// ---- the model

let cachedAsk: Ask | undefined;
async function modelAsk(): Promise<Ask> {
  if (cachedAsk) return cachedAsk;
  if (PROVIDER === "anthropic") {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    // The oldest API version still served everywhere; newer SDK defaults are not accepted by every gateway.
    const client = new Anthropic({ defaultHeaders: { "anthropic-version": process.env.ANTHROPIC_VERSION || "2023-06-01" } });
    cachedAsk = async (system, turns, signal) => {
      const message = await client.messages.create({ model: MODEL, max_tokens: 8000, system, messages: turns }, { signal, timeout: 120000 });
      return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
    };
  } else {
    const { default: OpenAI } = await import("openai");
    const client = new OpenAI();
    cachedAsk = async (system, turns, signal) => {
      const response = await client.responses.create({ model: MODEL, instructions: system, input: turns }, { signal, timeout: 120000 });
      return response.output_text;
    };
  }
  return cachedAsk;
}

db.exec(`
  CREATE TABLE IF NOT EXISTS planner_runs (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    instruction TEXT NOT NULL,
    model TEXT NOT NULL,
    latency_ms INTEGER NOT NULL,
    words INTEGER NOT NULL,
    cuts INTEGER NOT NULL,
    attempts INTEGER NOT NULL,
    error TEXT,
    created_at INTEGER NOT NULL
  );
`);

export function plannerInfo(): PlannerInfo {
  const latencies = (db.prepare("SELECT latency_ms FROM planner_runs WHERE error IS NULL ORDER BY latency_ms").all() as { latency_ms: number }[])
    .map((row) => row.latency_ms);
  const percentile = (p: number) => (latencies.length ? latencies[Math.min(latencies.length - 1, Math.ceil(p * latencies.length) - 1)] : null);
  return {
    available: !!PROVIDER,
    model: MODEL,
    ...(!PROVIDER && { reason: "No API key is set. Add ANTHROPIC_API_KEY or OPENAI_API_KEY to the .env file and restart the server." }),
    runs: latencies.length,
    p50Ms: percentile(0.5),
    p95Ms: percentile(0.95),
  };
}

let running = 0;
const read = <T>(mediaId: string, kind: string) => JSON.parse(getIndexData(mediaId, kind) ?? "null") as T | null;

/** Plan an edit for a project as it is right now. Throws PlannerError. */
export async function planForProject(projectId: string, instruction: string, signal?: AbortSignal, ask?: Ask): Promise<EditPlan | undefined> {
  const detail = getProject(projectId);
  if (!detail) return;
  if (!ask && !PROVIDER) throw new PlannerError(503, plannerInfo().reason!);
  const transcript = detail.media.index.transcript;
  if (transcript.status === "pending" || transcript.status === "running")
    throw new PlannerError(409, "The transcript is still being written. Try again when it is finished.");
  const words = read<TranscriptData>(detail.media.id, "transcript")?.words ?? [];
  if (!words.length) throw new PlannerError(422, "This video has no transcript, so there is nothing for the planner to read.");
  if (running >= 2) throw new PlannerError(429, "The planner is busy with other requests. Try again in a moment.");
  running++;
  const started = Date.now();
  const record = (cuts: number, attempts: number, error: string | null) =>
    db.prepare(
      "INSERT INTO planner_runs (id, project_id, instruction, model, latency_ms, words, cuts, attempts, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(randomUUID(), projectId, instruction, MODEL, Date.now() - started, words.length, cuts, attempts, error, Date.now());
  try {
    const result = await planEdit(
      {
        instruction,
        words,
        levels: read<LevelsData>(detail.media.id, "levels"),
        shots: read<ScenesData>(detail.media.id, "scenes")?.cuts ?? [],
        speakers: read<SpeakersData>(detail.media.id, "speakers"),
        clips: currentClips(detail.timeline),
        sourceDurationMs: detail.media.durationMs,
        // A clip without a description cannot be matched to what is said, so it is not offered.
        broll: detail.assets
          .filter((asset) => asset.kind === "broll" && asset.description)
          .map((asset, index) => ({ ref: `B${index + 1}`, assetId: asset.id, name: asset.name, durationMs: asset.durationMs, description: asset.description })),
        taken: currentExtras(detail.timeline).overlays,
      },
      ask ?? (await modelAsk()),
      signal,
    );
    record(result.cuts.length, result.attempts, null);
    const short = instruction.length > 80 ? `${instruction.slice(0, 77)}…` : instruction;
    const note =
      result.skipped > 0
        ? `${result.skipped} B-roll ${result.skipped === 1 ? "suggestion was" : "suggestions were"} left out: ${result.skipped === 1 ? "it fell" : "they fell"} on a part this plan removes or where B-roll already is.`
        : undefined;
    return { source: "ai", summary: result.summary, cuts: result.cuts, ...(result.placements.length > 0 && { placements: result.placements }), ...(note && { note }), label: `AI: ${short}`, model: MODEL, latencyMs: Date.now() - started };
  } catch (error) {
    if (signal?.aborted) throw new PlannerError(499, "The request was cancelled.");
    const known = error instanceof PlannerError;
    record(0, 0, known ? error.message : String(error));
    if (known) throw error;
    console.error("planner failed:", error);
    throw new PlannerError(424, refusal(error));
  } finally {
    running--;
  }
}
