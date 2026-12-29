import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Film, Loader2, Sparkles } from "lucide-react";
import type { IndexStatus, Word } from "@shared/schema";
import { fillerPlan, pausePlan, placementOperations, planOperation, readAudio, soundPlan, type EditPlan, type PlannerInfo } from "@shared/plan";
import { durationOf, sourceRangesToTimeline, type Clip, type Operation, type Range } from "@shared/timeline";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { formatTime } from "@/lib/editor";
import { API_BASE } from "@/lib/queryClient";
import { cn } from "@/lib/utils";

const EXAMPLES = [
  "Remove the retakes and tighten the long pauses",
  "Cut this to 30 seconds and keep the main points",
  "Remove the intro and the sign-off",
];
const NO_RANGES: Range[] = [];
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/**
 * Describe an edit in words, or pick a quick action, and get a plan: a list
 * of cuts, and of B-roll placements if asked for, to look through. Nothing
 * changes until "Apply" is pressed, and the applied plan is one step in the
 * history.
 */
export function PlanPanel(props: {
  projectId: string;
  words: readonly Word[];
  transcript: IndexStatus;
  levels: Uint8Array | null;
  bucketMs: number;
  sourceDurationMs: number;
  clips: readonly Clip[];
  /** Ids of the B-roll files still in the project. */
  brollIds: ReadonlySet<string>;
  /** B-roll already on the timeline, in source time. A suggestion over it cannot be applied. */
  taken: readonly Range[];
  /** Timeline spans of the cuts that are switched on, for the timeline to mark. */
  onPreview(ranges: Range[], broll: Range[]): void;
  onSeek(timelineMs: number): void;
  /** Returns false if the edit was refused. */
  onApply(label: string, operations: Operation[], by?: "ai"): boolean;
}) {
  const { words, clips, levels, bucketMs, sourceDurationMs, onPreview } = props;
  const { data: planner } = useQuery<PlannerInfo>({ queryKey: ["/api/planner"] });
  const [instruction, setInstruction] = useState("");
  const [plan, setPlan] = useState<EditPlan | null>(null);
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const [planning, setPlanning] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  const audio = useMemo(() => readAudio(levels, bucketMs, sourceDurationMs), [levels, bucketMs, sourceDurationMs]);
  const total = durationOf(clips);
  // Each cut as it falls on the timeline right now; parts already removed drop out.
  const rows = useMemo(
    () =>
      (plan?.cuts ?? []).map((cut) => {
        const spans = sourceRangesToTimeline(clips, [cut]);
        return { cut, atMs: spans[0]?.startMs ?? 0, removesMs: durationOf(spans) };
      }),
    [plan, clips],
  );
  const chosen = rows.filter((row) => row.removesMs > 0 && !off.has(row.cut.id));
  const operation = useMemo(() => planOperation(clips, chosen.map((row) => row.cut)), [clips, plan, off]); // eslint-disable-line react-hooks/exhaustive-deps
  const ranges = operation?.type === "remove_ranges" ? operation.ranges : NO_RANGES;
  const removesMs = durationOf(ranges);
  // Each placement as it would fall on the timeline once the chosen cuts are made.
  const after = useMemo(() => {
    const cuts = chosen.map((row) => row.cut).sort((a, b) => a.startMs - b.startMs);
    return (span: Range) => {
      const spans = sourceRangesToTimeline(clips, [span]);
      const lost = sourceRangesToTimeline(clips, cuts.map((cut) => ({ startMs: Math.max(cut.startMs, span.startMs), endMs: Math.min(cut.endMs, span.endMs) })).filter((cut) => cut.endMs > cut.startMs));
      return { atMs: spans[0]?.startMs ?? 0, showsMs: durationOf(spans) - durationOf(lost) };
    };
  }, [clips, plan, off]); // eslint-disable-line react-hooks/exhaustive-deps
  const placed = (plan?.placements ?? []).map((placement) => {
    const { atMs, showsMs } = after(placement);
    const blocked = !props.brollIds.has(placement.assetId)
      ? "clip removed"
      : props.taken.some((span) => span.startMs < placement.endMs && span.endMs > placement.startMs)
        ? "B-roll already there"
        : showsMs < 500
          ? "under a cut"
          : null;
    return { placement, atMs, showsMs, blocked };
  });
  const chosenPlaced = placed.filter((row) => !row.blocked && !off.has(row.placement.id));
  // What is switched on, for the timeline to mark: the cuts in red, the B-roll in its own row.
  const suggested = chosenPlaced.flatMap((row) => sourceRangesToTimeline(clips, [row.placement]));
  const suggestedKey = suggested.map((span) => `${span.startMs}-${span.endMs}`).join(",");
  useEffect(() => onPreview(ranges, suggested), [ranges, suggestedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  const applying = [chosen.length > 0 && count(chosen.length, "cut"), chosenPlaced.length > 0 && `${chosenPlaced.length} B-roll`].filter(Boolean).join(" and ");

  const show = (next: EditPlan | null) => {
    setPlan(next);
    setOff(new Set());
    setError("");
    setDone("");
  };
  const ask = async () => {
    const controller = new AbortController();
    request.current = controller;
    const started = Date.now();
    setPlanning(true);
    setElapsed(0);
    setError("");
    setDone("");
    const timer = window.setInterval(() => setElapsed(Math.round((Date.now() - started) / 1000)), 500);
    try {
      const response = await fetch(`${API_BASE}/api/projects/${props.projectId}/plans`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ instruction: instruction.trim() }),
        signal: controller.signal,
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) throw new Error(body?.message || "The plan could not be made. Nothing was changed.");
      show(body as EditPlan);
    } catch (problem) {
      if (!controller.signal.aborted)
        setError(problem instanceof TypeError ? "The server could not be reached. Nothing was changed." : (problem as Error).message);
    } finally {
      window.clearInterval(timer);
      setPlanning(false);
    }
  };
  const apply = () => {
    const operations = [...(operation ? [operation] : []), ...placementOperations(chosenPlaced.map((row) => row.placement))];
    if (!plan || !operations.length) return;
    const label = plan.source === "ai" ? plan.label : plan.label.replace(/\d+/, String(chosen.length)).replace(/s$/, chosen.length === 1 ? "" : "s");
    if (!props.onApply(label, operations, plan.source === "ai" ? "ai" : undefined)) return;
    show(null);
    setDone(`Applied ${applying} as one step. Undo brings everything back.`);
  };

  const transcriptBusy = props.transcript.status === "pending" || props.transcript.status === "running";
  const blocked = transcriptBusy
    ? "The transcript is still being written. The planner can be used when it is finished."
    : !words.length
      ? "This video has no transcript, so the planner has nothing to read. Tightening pauses still works."
      : planner && !planner.available
        ? `The AI planner is switched off. ${planner.reason ?? ""} The quick actions below work without it.`
        : "";

  if (plan)
    return (
      <div className="flex min-h-0 flex-1 flex-col" data-testid="plan-review">
        <div className="space-y-2 p-3">
          <h2 className="flex items-center gap-1.5 text-sm font-medium">
            {plan.source === "ai" && <Sparkles className="size-4 text-primary" aria-hidden />}
            {plan.source === "ai" ? "Plan from the AI" : "Plan"}
          </h2>
          <p className="text-sm" data-testid="text-plan-summary">{plan.summary}</p>
          {plan.note && (
            <p className="text-xs text-muted-foreground" data-testid="text-plan-note">{plan.note}</p>
          )}
          {(rows.length > 0 || placed.length > 0) && (
            <p className="text-xs text-muted-foreground" data-testid="text-plan-totals">
              {rows.length > 0 && `${chosen.length} of ${count(rows.length, "cut")} on · removes ${seconds(removesMs)} · new length ${formatTime(total - removesMs)}`}
              {rows.length > 0 && placed.length > 0 && " · "}
              {placed.length > 0 && `${chosenPlaced.length} of ${placed.length} B-roll on`}
              {plan.latencyMs !== undefined && ` · planned in ${seconds(plan.latencyMs)}`}
            </p>
          )}
        </div>
        <ul className="min-h-0 flex-1 space-y-1 overflow-y-auto px-3 lg:pb-1" aria-label="Proposed changes">
          {rows.map(({ cut, atMs, removesMs: cutMs }) => {
            const gone = cutMs === 0;
            const on = !gone && !off.has(cut.id);
            return (
              <li key={cut.id} className={cn("flex gap-1 rounded-md border", on ? "border-border" : "border-transparent bg-muted/40")} data-testid={`plan-cut-${cut.id}`}>
                <label className="flex shrink-0 cursor-pointer items-start p-2.5 max-md:p-3.5">
                  <Checkbox
                    checked={on}
                    disabled={gone}
                    aria-label={`Include the cut at ${formatTime(atMs)}`}
                    onCheckedChange={(checked) => {
                      const next = new Set(off);
                      checked ? next.delete(cut.id) : next.add(cut.id);
                      setOff(next);
                    }}
                    data-testid={`checkbox-cut-${cut.id}`}
                  />
                </label>
                <button
                  type="button"
                  className="min-w-0 flex-1 rounded-md py-2 pr-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  title="Move the playhead to just before this cut"
                  onClick={() => props.onSeek(Math.max(0, atMs - 1500))}
                  data-testid={`button-cut-${cut.id}`}
                >
                  <span className="flex items-baseline justify-between gap-2 font-mono text-xs tabular-nums text-muted-foreground">
                    <span>{formatTime(atMs)}</span>
                    <span>{gone ? "already removed" : `−${seconds(cutMs)}`}</span>
                  </span>
                  <span className={cn("mt-0.5 line-clamp-2 text-sm", cut.kind === "words" ? on && "line-through decoration-primary/70" : "text-muted-foreground", !on && "text-muted-foreground")}>
                    {cut.text}
                  </span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">{cut.reason}</span>
                </button>
              </li>
            );
          })}
          {placed.map(({ placement, atMs, showsMs, blocked }) => {
            const gone = blocked !== null;
            const on = !gone && !off.has(placement.id);
            return (
              <li key={placement.id} className={cn("flex gap-1 rounded-md border", on ? "border-border" : "border-transparent bg-muted/40")} data-testid={`plan-placement-${placement.id}`}>
                <label className="flex shrink-0 cursor-pointer items-start p-2.5 max-md:p-3.5">
                  <Checkbox
                    checked={on}
                    disabled={gone}
                    aria-label={`Include the B-roll at ${formatTime(atMs)}`}
                    onCheckedChange={(checked) => {
                      const next = new Set(off);
                      checked ? next.delete(placement.id) : next.add(placement.id);
                      setOff(next);
                    }}
                    data-testid={`checkbox-placement-${placement.id}`}
                  />
                </label>
                <button
                  type="button"
                  className="min-w-0 flex-1 rounded-md py-2 pr-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  title="Move the playhead to where this B-roll would start"
                  onClick={() => props.onSeek(sourceRangesToTimeline(clips, [placement])[0]?.startMs ?? 0)}
                  data-testid={`button-placement-${placement.id}`}
                >
                  <span className="flex items-baseline justify-between gap-2 font-mono text-xs tabular-nums text-muted-foreground">
                    <span>{formatTime(atMs)}</span>
                    <span>{blocked ?? `B-roll ${seconds(showsMs)}`}</span>
                  </span>
                  <span className={cn("mt-0.5 flex items-center gap-1.5 text-sm", !on && "text-muted-foreground")}>
                    <Film className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="truncate">{placement.name}</span>
                  </span>
                  <span className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">over “{placement.text}”</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">{placement.reason}</span>
                </button>
              </li>
            );
          })}
        </ul>
        <div className="space-y-2 border-t p-3">
          {rows.length > 0 && (
            <p className="text-xs text-muted-foreground">
              The cuts are marked in red on the timeline. Select one to move the playhead there and listen first.
            </p>
          )}
          {!rows.length && placed.length > 0 && (
            <p className="text-xs text-muted-foreground">The suggested B-roll is outlined in its row on the timeline.</p>
          )}
          <div className="flex gap-2">
            {(rows.length > 0 || placed.length > 0) && (
              <Button className="min-w-0 flex-1 max-md:min-h-11" disabled={!applying} onClick={apply} data-testid="button-apply-plan">
                <span className="truncate">Apply {applying || "nothing"}</span>
              </Button>
            )}
            <Button variant="outline" className={cn("max-md:min-h-11", !rows.length && !placed.length && "flex-1")} onClick={() => show(null)} data-testid="button-discard-plan">
              {rows.length || placed.length ? "Discard" : "Back"}
            </Button>
          </div>
        </div>
      </div>
    );

  return (
    <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-3">
      <form
        className="space-y-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (!planning && !blocked && instruction.trim().length >= 3) void ask();
        }}
      >
        <label htmlFor="plan-instruction" className="text-sm font-medium">What should change?</label>
        <Textarea
          id="plan-instruction"
          rows={3}
          maxLength={500}
          value={instruction}
          placeholder="For example: remove the part where I start over"
          className="resize-none text-base md:text-sm"
          disabled={planning}
          onChange={(event) => setInstruction(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) event.currentTarget.form?.requestSubmit();
          }}
          data-testid="input-instruction"
        />
        <div className="flex flex-wrap gap-1.5">
          {EXAMPLES.map((example, index) => (
            <button
              key={example}
              type="button"
              disabled={planning}
              className="rounded-full border px-2.5 py-1 text-left text-xs text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
              onClick={() => setInstruction(example)}
              data-testid={`button-example-${index}`}
            >
              {example}
            </button>
          ))}
        </div>
        {planning ? (
          <div className="flex items-center gap-2" aria-live="polite">
            <p className="flex min-w-0 flex-1 items-center gap-2 text-sm" data-testid="status-planning">
              <Loader2 className="size-4 shrink-0 animate-spin" aria-hidden /> Reading the transcript and planning… {elapsed} s
            </p>
            <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" onClick={() => request.current?.abort()} data-testid="button-cancel-plan">
              Cancel
            </Button>
          </div>
        ) : (
          <Button type="submit" className="w-full max-md:min-h-11" disabled={!!blocked || instruction.trim().length < 3} data-testid="button-plan">
            <Sparkles /> Plan the edit
          </Button>
        )}
        {blocked ? (
          <p className="text-xs text-muted-foreground" data-testid="text-planner-blocked">{blocked}</p>
        ) : (
          <p className="text-xs text-muted-foreground">
            You see every cut before anything changes. Ask for B-roll and it suggests where your described clips fit.
          </p>
        )}
        {error && <p className="text-sm text-destructive" role="alert" data-testid="text-plan-error">{error}</p>}
        {done && <p className="text-sm" aria-live="polite" data-testid="text-plan-done">{done}</p>}
      </form>

      <div className="space-y-2 border-t pt-4">
        <h2 className="text-sm font-medium">Quick actions, no AI needed</h2>
        <div className="grid grid-cols-2 gap-2">
          <Button variant="secondary" className="max-md:min-h-11" disabled={!levels || planning} onClick={() => show(pausePlan(audio, clips))} data-testid="button-quick-pauses">
            Tighten pauses
          </Button>
          <Button variant="secondary" className="max-md:min-h-11" disabled={!levels || !words.length || transcriptBusy || planning} onClick={() => show(fillerPlan(words, audio, clips))} data-testid="button-quick-fillers">
            Find filler sounds
          </Button>
          <Button variant="secondary" className="col-span-2 max-md:min-h-11" disabled={!levels || !words.length || transcriptBusy || planning} onClick={() => show(soundPlan(words, audio, clips))} data-testid="button-quick-sounds">
            Find applause and long sounds
          </Button>
        </div>
        <p className="text-xs text-muted-foreground">
          All three show their cuts for review first. Silences can be removed completely in the Silences tab.
        </p>
      </div>
    </div>
  );
}
