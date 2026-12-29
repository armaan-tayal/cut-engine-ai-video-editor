import { useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import {
  ArrowLeft, Download, Keyboard, Pause, Play, Redo2, Scissors, SkipBack, SkipForward, Sparkles, Trash2, Undo2,
} from "lucide-react";
import { buildCaptions } from "@shared/captions";
import type { AssetInfo, LevelsData, MediaInfo, ProjectDetail, RenderJob, ScenesData, TranscriptData } from "@shared/schema";
import type { SpeakersData } from "@shared/speakers";
import {
  TimelineError, applyEdit, clipOffsets, currentClips, currentExtras, detectSilences, durationOf, jumpTo, locate, overlayPieces,
  sourceRangesToTimeline, sourceToTimeline, type Clip, type Edit, type Extras, type Operation, type Overlay, type Range, type TimelineState, unpackTimeline,
} from "@shared/timeline";
import { CaptionOverlay, CaptionsPanel, SoundPanel } from "@/components/finish-panels";
import { BrollPanel, BrollPreview, placementAt } from "@/components/broll";
import { MusicSection } from "@/components/music-panel";
import { IconButton } from "@/components/icon-button";
import { PlanPanel } from "@/components/plan-panel";
import { TimelineView } from "@/components/timeline-view";
import { TranscriptPanel } from "@/components/transcript-panel";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Progress } from "@/components/ui/progress";
import { Slider } from "@/components/ui/slider";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { decodeLevels, errorMessage, formatTime, timeAgo, usePlayer, useStore, type Store } from "@/lib/editor";
import { estimateLoudness, useMusicPreview } from "@/lib/music";
import { API_BASE, apiRequest, queryClient } from "@/lib/queryClient";
import { cn } from "@/lib/utils";

export default function EditorPage({ params }: { params: { id: string } }) {
  // Always read the saved project when the page opens; never a cached copy.
  const { data, error, refetch, isFetching } = useQuery<ProjectDetail>({ queryKey: ["/api/projects", params.id], gcTime: 0 });
  if (data) return <Workspace key={data.project.id} detail={data} />;
  const missing = error && String(error.message).startsWith("404");
  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 px-5 py-10">
      <h1 className="text-xl font-semibold">{error ? (missing ? "This project no longer exists" : "The project could not be opened") : "Opening project…"}</h1>
      {error ? (
        <>
          <p className="text-muted-foreground" role="alert">
            {missing ? "It may have been deleted." : "Check that the server is running, then try again."}
          </p>
          <div className="flex gap-2">
            {!missing && <Button disabled={isFetching} onClick={() => void refetch()}>Try again</Button>}
            <Button variant="outline" asChild><a href="#/">All projects</a></Button>
          </div>
        </>
      ) : (
        <div className="space-y-2" aria-busy="true">
          <div className="aspect-video animate-pulse rounded-lg bg-muted" />
          <div className="h-16 animate-pulse rounded-lg bg-muted" />
        </div>
      )}
    </main>
  );
}

function Timecode({ playhead, total }: { playhead: Store<number>; total: number }) {
  const now = useStore(playhead);
  return (
    <p className="font-mono text-sm tabular-nums" data-testid="text-timecode">
      {formatTime(now)} <span className="text-muted-foreground">/ {formatTime(total)}</span>
    </p>
  );
}

const NO_WORDS: TranscriptData["words"] = [];
const NO_SUGGESTIONS: Range[] = [];
const SHORTCUTS = [
  ["Space", "Play or pause"],
  ["S", "Split at the playhead"],
  ["Q / W", "Trim the clip's start / end to the playhead"],
  ["Delete", "Delete the selected clip or B-roll"],
  ["← / →", "Step one frame (Shift: one second)"],
  ["↑ / ↓", "Jump to the previous / next cut"],
  ["Ctrl+Z", "Undo"],
  ["Ctrl+Shift+Z", "Redo"],
  ["Ctrl+wheel", "Zoom the timeline"],
];

/** Data of one index, fetched again whenever the server reports a newer version. */
function useIndexData<T>(media: MediaInfo, kind: keyof MediaInfo["index"]) {
  const { version } = media.index[kind];
  return useQuery<T>({
    queryKey: ["index", media.id, kind, version],
    queryFn: async () => (await apiRequest("GET", `/api/media/${media.id}/index/${kind}`)).json(),
    enabled: version > 0,
    placeholderData: keepPreviousData,
  }).data;
}

type Change = { url: string; body: Edit | { baseRevision: number; cursor: number } };

/**
 * The timeline shown is changed at once; the same change is then sent to the
 * server, one at a time and in order. If the server refuses one, its saved
 * copy replaces the local one, so the two never drift apart.
 */
function useSavedTimeline(detail: ProjectDetail, onReloaded: (message: string) => void) {
  const [timeline, setTimeline] = useState(() => unpackTimeline(detail.timeline));
  const [saving, setSaving] = useState<"saved" | "saving" | "failed">("saved");
  const queue = useRef<Change[]>([]);
  const sending = useRef(false);
  const current = useRef(timeline);
  const base = `/api/projects/${detail.project.id}`;

  const reload = async () => {
    queue.current = [];
    try {
      const saved: ProjectDetail = await (await apiRequest("GET", base)).json();
      current.current = unpackTimeline(saved.timeline);
      setTimeline(current.current);
      setSaving("saved");
      onReloaded("A change could not be saved, so the timeline was reloaded from the server.");
    } catch {
      setSaving("failed");
    }
  };
  const flush = async () => {
    if (sending.current) return;
    sending.current = true;
    setSaving("saving");
    try {
      for (let change; (change = queue.current[0]); queue.current.shift()) await apiRequest("POST", change.url, change.body);
      setSaving("saved");
    } catch {
      await reload();
    } finally {
      sending.current = false;
    }
  };
  /** Show `next` and queue the request that makes the server match it. */
  const push = (next: TimelineState, change: Change) => {
    if (next === current.current || saving === "failed") return;
    current.current = next;
    setTimeline(next);
    queue.current.push(change);
    void flush();
  };

  return {
    timeline,
    saving,
    retry: reload,
    /** Throws TimelineError if the edit is not possible. */
    apply(label: string, operations: Operation[], by?: "ai") {
      const edit: Edit = { baseRevision: current.current.revision, label, operations, ...(by && { by }) };
      push(applyEdit(current.current, edit), { url: `${base}/edits`, body: edit });
    },
    jump(cursor: number) {
      const state = current.current;
      push(jumpTo(state, cursor), { url: `${base}/cursor`, body: { baseRevision: state.revision, cursor } });
    },
  };
}

function Workspace({ detail }: { detail: ProjectDetail }) {
  // Indexing runs in the background, so keep asking until every index has settled.
  const { data: info } = useQuery<MediaInfo>({
    queryKey: ["/api/media", detail.media.id],
    initialData: detail.media,
    refetchInterval: (query) =>
      Object.values(query.state.data?.index ?? {}).some((i) => i.status === "pending" || i.status === "running") ? 1000 : false,
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedOverlayId, setSelectedOverlayId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [tab, setTab] = useState(info.hasAudio ? "transcript" : "silence");
  const [silence, setSilence] = useState({ thresholdDb: -35, minSilenceMs: 700, paddingMs: 150 });
  const [exporting, setExporting] = useState(false);
  const [videoFailed, setVideoFailed] = useState(false);
  const [planRanges, setPlanRanges] = useState<Range[]>([]);
  const [planBroll, setPlanBroll] = useState<Range[]>([]);
  const [assets, setAssets] = useState(detail.assets);
  const saved = useSavedTimeline(detail, setNotice);
  const { timeline } = saved;
  // The project list shows length and edit count, so refresh it on the way out.
  useEffect(() => () => void queryClient.invalidateQueries({ queryKey: ["/api/projects"] }), []);

  const levelsData = useIndexData<LevelsData>(info, "levels");
  const transcript = useIndexData<TranscriptData>(info, "transcript");
  const scenes = useIndexData<ScenesData>(info, "scenes");
  const speakers = useIndexData<SpeakersData>(info, "speakers");

  const clips = currentClips(timeline);
  const extras = currentExtras(timeline);
  const offsets = useMemo(() => clipOffsets(clips), [clips]);
  const total = offsets[clips.length];
  const selected = clips.find((c) => c.id === selectedId) ?? null;
  const player = usePlayer(clips);
  const { playhead } = player;

  const levels = useMemo(() => decodeLevels(levelsData?.levels), [levelsData]);
  const bucketMs = levelsData?.bucketMs ?? 50;
  const proposal = useMemo(() => {
    if (!levels || !info.hasAudio) return [];
    return sourceRangesToTimeline(clips, detectSilences(levels, bucketMs, silence, info.durationMs));
  }, [clips, levels, bucketMs, silence, info.hasAudio, info.durationMs]);
  const proposalMs = durationOf(proposal);
  const words = transcript?.words ?? NO_WORDS;
  const cues = useMemo(() => buildCaptions(words, clips), [words, clips]);
  // The music file of this step, if it is still in the project.
  const musicAsset = assets.find((asset) => asset.kind === "music" && asset.id === extras.music.assetId) ?? null;
  const speechLufs = useMemo(() => (info.hasAudio ? estimateLoudness(levels) : null), [levels, info.hasAudio]);
  const musicRef = useMusicPreview({ asset: musicAsset, music: extras.music, speechLufs, words, clips, playhead, playing: player.playing });
  // B-roll of this step whose files are still in the project.
  const brollFiles = useMemo(() => new Map(assets.filter((asset) => asset.kind === "broll").map((asset) => [asset.id, asset])), [assets]);
  const brollIds = useMemo(() => new Set(brollFiles.keys()), [brollFiles]);
  const overlays = useMemo(() => extras.overlays.filter((overlay) => brollFiles.has(overlay.assetId)), [extras.overlays, brollFiles]);
  const pieces = useMemo(() => overlayPieces(clips, overlays), [clips, overlays]);
  const selectedOverlay = overlays.find((overlay) => overlay.id === selectedOverlayId) ?? null;
  const refreshAssets = async () => setAssets(((await (await apiRequest("GET", `/api/projects/${detail.project.id}`)).json()) as ProjectDetail).assets);
  const markers = useMemo(
    () => (scenes?.cuts ?? []).map((cut) => sourceToTimeline(clips, cut)).filter((t): t is number => t !== null),
    [scenes, clips],
  );

  const commitAs = (by: "ai" | undefined, label: string, ...operations: Operation[]) => {
    try {
      saved.apply(label, operations, by);
      setNotice("");
      return true;
    } catch (error) {
      setNotice(error instanceof TimelineError ? error.message : "That edit could not be applied.");
      return false;
    }
  };
  const commit = (label: string, ...operations: Operation[]) => void commitAs(undefined, label, ...operations);
  const numberOf = (clip: Clip) => clips.indexOf(clip) + 1;
  const actions = {
    split: () => commit(`Split at ${formatTime(playhead.get())}`, { type: "split", atMs: Math.round(playhead.get()) }),
    remove: () =>
      selectedOverlay
        ? actions.removeOverlay(selectedOverlay)
        : selected
          ? commit(`Deleted clip ${numberOf(selected)}`, { type: "delete", clipId: selected.id })
          : setNotice("Select a clip on the timeline first."),
    placeOverlay: (asset: AssetInfo) => {
      const placement = placementAt(clips, extras.overlays, asset, playhead.get(), total);
      if (typeof placement === "string") return setNotice(placement);
      commit(`B-roll: ${asset.name}`.slice(0, 120), { type: "add_overlay", ...placement });
    },
    removeOverlay: (overlay: Overlay) =>
      commit(`Removed B-roll: ${brollFiles.get(overlay.assetId)?.name ?? ""}`.slice(0, 120), { type: "remove_overlay", overlayId: overlay.id }),
    moveOverlay: (overlay: Overlay, span: Pick<Overlay, "startMs" | "endMs" | "offsetMs">) =>
      commit(
        `${span.endMs - span.startMs === overlay.endMs - overlay.startMs ? "Moved" : "Resized"} B-roll: ${brollFiles.get(overlay.assetId)?.name ?? ""}`.slice(0, 120),
        { type: "move_overlay", overlayId: overlay.id, ...span },
      ),
    /** Before a file leaves the project: take its placements off this step, as one undoable step. */
    removeOverlaysOf: (asset: AssetInfo) => {
      const used = extras.overlays.filter((overlay) => overlay.assetId === asset.id);
      if (used.length) commit(`Removed B-roll: ${asset.name}`.slice(0, 120), ...used.map((overlay) => ({ type: "remove_overlay" as const, overlayId: overlay.id })));
    },
    trim: (clip: Clip, startMs: number, endMs: number) =>
      commit(`Trimmed clip ${numberOf(clip)}`, { type: "trim", clipId: clip.id, startMs, endMs }),
    trimToPlayhead: (side: "start" | "end") => {
      const { clip, sourceMs } = locate(clips, playhead.get());
      const at = Math.round(sourceMs);
      const before = playhead.get();
      actions.trim(clip, side === "start" ? at : clip.startMs, side === "end" ? at : clip.endMs);
      // Trimming the start pulls the rest of the clip back to where it began.
      if (side === "start") player.seek(before - (at - clip.startMs));
    },
    removeSilences: () =>
      commit(`Removed ${proposal.length} ${proposal.length === 1 ? "silence" : "silences"}`, {
        type: "remove_ranges",
        ranges: proposal,
      }),
    removeWords: (source: Range, label: string) => {
      const ranges = sourceRangesToTimeline(clips, [source]);
      if (ranges.length) commit(label, { type: "remove_ranges", ranges });
    },
    undo: () => saved.jump(timeline.cursor - 1),
    redo: () => saved.jump(timeline.cursor + 1),
    step: (ms: number) => player.seek(playhead.get() + ms),
    jumpToCut: (direction: 1 | -1) => {
      const now = playhead.get();
      const cut = direction > 0 ? offsets.find((t) => t > now + 1) : [...offsets].reverse().find((t) => t < now - 1);
      if (cut !== undefined) player.seek(cut);
    },
  };

  const latest = useRef({ actions, player, exporting, fps: info.fps });
  latest.current = { actions, player, exporting, fps: info.fps };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const { actions, player, exporting, fps } = latest.current;
      const target = event.target instanceof Element ? event.target : document.body;
      // defaultPrevented: the transcript panel already used this key.
      if (event.defaultPrevented || exporting || event.altKey || target.closest("input, textarea, select, [role=slider], [role=dialog], [role=alertdialog]")) return;
      const command = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (command && key === "z") event.shiftKey ? actions.redo() : actions.undo();
      else if (command && key === "y") actions.redo();
      else if (command) return;
      else if (key === " ") {
        if (target.closest("button, [role=button], [role=tab], a")) return; // Space presses that control instead
        player.toggle();
      } else if (key === "s") actions.split();
      else if (key === "q") actions.trimToPlayhead("start");
      else if (key === "w") actions.trimToPlayhead("end");
      else if (key === "delete" || key === "backspace") actions.remove();
      else if (key === "arrowleft") actions.step(event.shiftKey ? -1000 : -1000 / fps);
      else if (key === "arrowright") actions.step(event.shiftKey ? 1000 : 1000 / fps);
      else if (key === "arrowup") actions.jumpToCut(-1);
      else if (key === "arrowdown") actions.jumpToCut(1);
      else return;
      event.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const levelsStatus = info.index.levels.status;
  const analysing = levelsStatus === "pending" || levelsStatus === "running";
  return (
    <div className="flex min-h-dvh flex-col lg:h-dvh lg:overflow-hidden">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b px-3 py-1.5">
        <IconButton label="All projects" asChild data-testid="link-projects">
          <a href="#/"><ArrowLeft /></a>
        </IconButton>
        <div className="min-w-0 flex-1 basis-40">
          <h1 className="truncate font-semibold" title={detail.project.name} data-testid="text-project-name">{detail.project.name}</h1>
          <p className="truncate text-xs text-muted-foreground" title={info.name} data-testid="text-file-name">
            {info.name} · {info.width}×{info.height} · {Math.round(info.fps * 100) / 100} fps
          </p>
        </div>
        <div className="flex items-center gap-1">
          {saved.saving === "failed" ? (
            <Button size="sm" variant="outline" className="mr-1 border-destructive text-destructive max-md:min-h-11" onClick={() => void saved.retry()} data-testid="button-retry-save">
              Not saved · Retry
            </Button>
          ) : (
            <p className="mr-2 text-xs text-muted-foreground" aria-live="polite" data-testid="status-save">
              {saved.saving === "saving" ? "Saving…" : "Saved"}
            </p>
          )}
          <IconButton label="Undo (Ctrl+Z)" disabled={timeline.cursor === 0} onClick={actions.undo} data-testid="button-undo">
            <Undo2 />
          </IconButton>
          <IconButton label="Redo (Ctrl+Shift+Z)" disabled={timeline.cursor === timeline.entries.length - 1} onClick={actions.redo} data-testid="button-redo">
            <Redo2 />
          </IconButton>
          <Popover>
            <PopoverTrigger asChild>
              <Button size="icon" variant="ghost" aria-label="Keyboard shortcuts" className="max-md:h-11 max-md:w-11" data-testid="button-shortcuts">
                <Keyboard />
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-80">
              <h2 className="mb-2 font-medium">Keyboard shortcuts</h2>
              <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-sm">
                {SHORTCUTS.map(([keys, action]) => (
                  <div key={keys} className="contents">
                    <dt className="font-mono text-xs leading-5 text-muted-foreground">{keys}</dt>
                    <dd>{action}</dd>
                  </div>
                ))}
              </dl>
            </PopoverContent>
          </Popover>
          <Button className="ml-1 max-md:min-h-11" onClick={() => setExporting(true)} data-testid="button-export">
            <Download /> Export MP4
          </Button>
        </div>
      </header>

      <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_22rem] lg:grid-rows-[minmax(0,1fr)_auto]">
        <section className="flex min-h-0 min-w-0 flex-col lg:col-start-1 lg:row-start-1" aria-label="Preview">
          <div className="relative min-h-0 bg-black max-lg:aspect-video lg:flex-1">
            <video
              ref={player.videoRef}
              src={`${API_BASE}/api/media/${info.id}/file`}
              className="absolute inset-0 h-full w-full cursor-pointer object-contain"
              playsInline
              preload="auto"
              onClick={player.toggle}
              onError={() => setVideoFailed(true)}
              {...player.videoEvents}
              data-testid="video-preview"
            />
            {pieces.length > 0 && !videoFailed && <BrollPreview pieces={pieces} playhead={playhead} playing={player.playing} width={info.width} height={info.height} />}
            {musicAsset && (
              <audio ref={musicRef} src={`${API_BASE}/api/assets/${musicAsset.id}/file`} preload="auto" loop data-testid="audio-music" />
            )}
            {extras.captions.on && !videoFailed && (
              <CaptionOverlay cues={cues} style={extras.captions} playhead={playhead} width={info.width} height={info.height} />
            )}
            {videoFailed && (
              <p className="absolute inset-0 flex items-center justify-center bg-black/85 p-6 text-center text-sm" role="alert">
                This browser cannot play the file's video format, so there is no preview. Timeline edits and export still
                work.
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t px-3 py-1.5">
            <div className="flex items-center gap-1">
              <IconButton label="Previous cut (↑)" onClick={() => actions.jumpToCut(-1)} data-testid="button-prev-cut">
                <SkipBack />
              </IconButton>
              <IconButton label={player.playing ? "Pause (Space)" : "Play (Space)"} onClick={player.toggle} data-testid="button-play">
                {player.playing ? <Pause /> : <Play />}
              </IconButton>
              <IconButton label="Next cut (↓)" onClick={() => actions.jumpToCut(1)} data-testid="button-next-cut">
                <SkipForward />
              </IconButton>
            </div>
            <Timecode playhead={playhead} total={total} />
            <p className="ml-auto text-sm text-muted-foreground" data-testid="text-summary">
              {clips.length} {clips.length === 1 ? "clip" : "clips"}
              {scenes && ` · ${scenes.cuts.length + 1} ${scenes.cuts.length ? "shots" : "shot"}`}
              {total !== info.durationMs && ` · source ${formatTime(info.durationMs)}`}
            </p>
          </div>
        </section>

        <section className="min-w-0 border-t lg:col-span-2 lg:row-start-2" aria-label="Timeline">
          <TimelineView
            clips={clips}
            sourceDurationMs={info.durationMs}
            levels={levels}
            bucketMs={bucketMs}
            analysing={analysing}
            proposal={tab === "silence" ? proposal : tab === "plan" ? planRanges : []}
            markers={markers}
            playhead={playhead}
            selectedId={selected?.id ?? null}
            onSelect={setSelectedId}
            onSeek={player.seek}
            onTrim={actions.trim}
            overlays={overlays}
            brollFiles={brollFiles}
            suggested={tab === "plan" ? planBroll : NO_SUGGESTIONS}
            selectedOverlayId={selectedOverlay?.id ?? null}
            onSelectOverlay={setSelectedOverlayId}
            onMoveOverlay={actions.moveOverlay}
          >
            <Button size="sm" variant="secondary" className="max-md:min-h-11" onClick={actions.split} data-testid="button-split">
              <Scissors /> Split
            </Button>
            <Button size="sm" variant="secondary" className="max-md:min-h-11" disabled={!selectedOverlay && (!selected || clips.length === 1)} onClick={actions.remove} data-testid="button-delete">
              <Trash2 /> {selectedOverlay ? "Remove B-roll" : "Delete clip"}
            </Button>
            <p className="min-w-0 text-sm text-muted-foreground" aria-live="polite" data-testid="text-notice">
              {notice || (selectedOverlay ? "Drag the B-roll to move it, or its edges to change its length." : selected ? "Drag the highlighted edges to trim." : "Click a clip to select it.")}
            </p>
          </TimelineView>
        </section>

        <aside className="flex min-h-0 min-w-0 flex-col border-t lg:col-start-2 lg:row-start-1 lg:border-l lg:border-t-0">
          <AnalysisFailure info={info} />
          <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col">
            {/* Seven tabs do not fit one row of a narrow panel, so they sit in two rows, all visible. */}
            <TabsList className="m-3 mb-0 grid h-auto grid-cols-4 gap-1 [&>button]:px-1 [&>button]:max-md:min-h-11" data-testid="tabs-panel">
              <TabsTrigger value="transcript" data-testid="tab-transcript">Transcript</TabsTrigger>
              <TabsTrigger value="plan" data-testid="tab-plan">AI edit</TabsTrigger>
              <TabsTrigger value="silence" data-testid="tab-silence">Silences</TabsTrigger>
              <TabsTrigger value="captions" data-testid="tab-captions">Captions</TabsTrigger>
              <TabsTrigger value="sound" data-testid="tab-sound">Sound</TabsTrigger>
              <TabsTrigger value="broll" data-testid="tab-broll">B-roll</TabsTrigger>
              <TabsTrigger value="history" className="col-span-2" data-testid="tab-history">History ({timeline.entries.length - 1})</TabsTrigger>
            </TabsList>
            <TabsContent value="transcript" className="mt-2 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden">
              <TranscriptPanel
                words={words}
                status={info.index.transcript}
                speakers={speakers}
                speakersStatus={info.index.speakers}
                hasAudio={info.hasAudio}
                clips={clips}
                levels={levels}
                bucketMs={bucketMs}
                sourceDurationMs={info.durationMs}
                playhead={playhead}
                onSeek={player.seek}
                onDelete={actions.removeWords}
              />
            </TabsContent>
            <TabsContent value="plan" forceMount className="mt-2 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden">
              <PlanPanel
                projectId={detail.project.id}
                words={words}
                transcript={info.index.transcript}
                levels={levels}
                bucketMs={bucketMs}
                sourceDurationMs={info.durationMs}
                clips={clips}
                brollIds={brollIds}
                taken={overlays}
                onPreview={(ranges, broll) => {
                  setPlanRanges(ranges);
                  setPlanBroll(broll);
                }}
                onSeek={player.seek}
                onApply={(label, operations, by) => commitAs(by, label, ...operations)}
              />
            </TabsContent>
            <TabsContent value="silence" className="min-h-0 flex-1 space-y-5 overflow-y-auto p-3">
              {analysing ? (
                <div className="space-y-3" aria-busy="true">
                  <p className="text-sm text-muted-foreground">Reading audio levels…</p>
                  {[0, 1, 2].map((i) => <div key={i} className="h-9 animate-pulse rounded-md bg-muted" />)}
                </div>
              ) : levelsStatus === "failed" || !info.hasAudio ? (
                <p className="text-sm text-muted-foreground" data-testid="text-no-audio">
                  {info.hasAudio
                    ? "The audio could not be analysed, so silences cannot be found. Splitting, trimming and export still work."
                    : "This video has no audio track, so there are no silences to find."}
                </p>
              ) : (
                <>
                  <SettingSlider label="Quieter than" value={silence.thresholdDb} min={-60} max={-15} step={1} unit=" dB"
                    onChange={(thresholdDb) => setSilence({ ...silence, thresholdDb })} testId="threshold" />
                  <SettingSlider label="For at least" value={silence.minSilenceMs} min={200} max={3000} step={100} unit=" ms"
                    onChange={(minSilenceMs) => setSilence({ ...silence, minSilenceMs })} testId="min-silence" />
                  <SettingSlider label="Keep on each side" value={silence.paddingMs} min={0} max={500} step={50} unit=" ms"
                    onChange={(paddingMs) => setSilence({ ...silence, paddingMs })} testId="padding" />
                  <div className="space-y-2 border-t pt-4">
                    <p className="text-sm" data-testid="text-silence-summary">
                      {proposal.length
                        ? `${proposal.length} ${proposal.length === 1 ? "silence" : "silences"} found, ${formatTime(proposalMs)} in total (${Math.round((proposalMs / total) * 100)}% of the timeline). They are marked in red below.`
                        : "No silences match these settings."}
                    </p>
                    <Button className="w-full max-md:min-h-11" disabled={!proposal.length} onClick={actions.removeSilences} data-testid="button-remove-silences">
                      Remove {proposal.length || ""} {proposal.length === 1 ? "silence" : "silences"}
                    </Button>
                    <p className="text-xs text-muted-foreground">Applied as one step, so a single undo brings them all back.</p>
                  </div>
                </>
              )}
            </TabsContent>
            <TabsContent value="captions" className="mt-2 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden">
              <CaptionsPanel
                cues={cues}
                captions={extras.captions}
                status={info.index.transcript}
                hasAudio={info.hasAudio}
                loading={transcript === undefined}
                filesUrl={`${API_BASE}/api/projects/${detail.project.id}/captions`}
                saved={saved.saving === "saved"}
                playhead={playhead}
                onSeek={player.seek}
                onChange={(label, { on, size, position }) => commit(label, { type: "set_captions", on, size, position })}
              />
            </TabsContent>
            <TabsContent value="sound" className="min-h-0 flex-1 overflow-y-auto p-3">
              <SoundPanel
                audio={extras.audio}
                hasAudio={info.hasAudio}
                onChange={(label, { denoise, normalize }) => commit(label, { type: "set_audio", denoise, normalize })}
              >
                <MusicSection
                  projectId={detail.project.id}
                  assets={assets}
                  music={extras.music}
                  hasAudio={info.hasAudio}
                  onChange={(label, { assetId, volumeDb, duck }) => commit(label, { type: "set_music", assetId, volumeDb, duck })}
                  onLibraryChanged={async (addedId) => {
                    const fresh: ProjectDetail = await (await apiRequest("GET", `/api/projects/${detail.project.id}`)).json();
                    setAssets(fresh.assets);
                    const added = fresh.assets.find((asset) => asset.id === addedId);
                    if (added) commit(`Music: ${added.name}`.slice(0, 120), { type: "set_music", ...extras.music, assetId: added.id });
                  }}
                />
              </SoundPanel>
            </TabsContent>
            <TabsContent value="broll" className="min-h-0 flex-1 overflow-y-auto p-3">
              <BrollPanel
                projectId={detail.project.id}
                assets={assets}
                overlays={overlays}
                pieces={pieces}
                selectedId={selectedOverlay?.id ?? null}
                onSelect={(overlayId) => {
                  setSelectedId(null);
                  setSelectedOverlayId(overlayId);
                  const first = pieces.find((piece) => piece.overlayId === overlayId);
                  if (first) player.seek(first.startMs);
                }}
                onPlace={actions.placeOverlay}
                onRemove={actions.removeOverlay}
                onRemoveFile={actions.removeOverlaysOf}
                onLibraryChanged={refreshAssets}
              />
            </TabsContent>
            <TabsContent value="history" className="min-h-0 flex-1 overflow-y-auto p-3">
              <ol className="space-y-0.5">
                {timeline.entries.map((entry, index) => (
                  <li key={index}>
                    <button
                      type="button"
                      aria-current={index === timeline.cursor ? "step" : undefined}
                      className={cn(
                        "flex min-h-9 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent max-md:min-h-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                        index === timeline.cursor && "bg-accent font-medium",
                        index > timeline.cursor && "text-muted-foreground",
                      )}
                      onClick={() => saved.jump(index)}
                      data-testid={`history-${index}`}
                    >
                      <span className={cn("size-1.5 shrink-0 rounded-full", index === timeline.cursor ? "bg-primary" : "bg-border")} />
                      <span className="min-w-0 flex-1">{entry.label}</span>
                      {entry.by === "ai" && (
                        <span className="flex shrink-0 items-center gap-1 rounded-sm border px-1 text-xs text-muted-foreground" title="Made by the AI planner" data-testid={`badge-ai-${index}`}>
                          <Sparkles className="size-3 text-primary" aria-hidden /> AI
                        </span>
                      )}
                      <span className="font-mono text-xs tabular-nums text-muted-foreground">{formatTime(durationOf(entry.clips))}</span>
                    </button>
                  </li>
                ))}
              </ol>
              <p className="mt-3 text-xs text-muted-foreground">Click any step to return to it. Editing from an earlier step replaces the steps after it.</p>
            </TabsContent>
          </Tabs>
        </aside>
      </div>

      {exporting && (
        <ExportDialog projectId={detail.project.id} info={info} clips={clips} extras={extras} captionCount={cues.length} hasMusic={!!musicAsset}
          overlays={overlays.filter((overlay) => pieces.some((piece) => piece.overlayId === overlay.id))} onClose={() => setExporting(false)} />
      )}
    </div>
  );
}

function SettingSlider(props: { label: string; value: number; min: number; max: number; step: number; unit: string; testId: string; onChange(value: number): void }) {
  return (
    <div className="space-y-2">
      <div className="flex items-baseline justify-between text-sm">
        <span>{props.label}</span>
        <span className="font-mono text-xs tabular-nums text-muted-foreground" data-testid={`text-${props.testId}`}>
          {props.value}{props.unit}
        </span>
      </div>
      <Slider aria-label={props.label} min={props.min} max={props.max} step={props.step} value={[props.value]}
        onValueChange={([value]) => props.onChange(value)} data-testid={`slider-${props.testId}`} />
    </div>
  );
}

const ANALYSIS: Record<string, string> = { levels: "the audio levels", transcript: "the transcript", scenes: "the shot changes", speakers: "the speaker labels" };

/** Says which part of the background analysis failed and why, with a way to run it again. */
function AnalysisFailure({ info }: { info: MediaInfo }) {
  const failed = Object.entries(info.index).filter(([, index]) => index.status === "failed");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  if (!failed.length) return null;
  const retry = () => {
    setBusy(true);
    setProblem("");
    apiRequest("POST", `/api/media/${info.id}/reindex`)
      .then(async (response) => queryClient.setQueryData(["/api/media", info.id], await response.json()))
      .catch((error) => setProblem(errorMessage(error, "The analysis could not be started again.")))
      .finally(() => setBusy(false));
  };
  return (
    <div className="m-3 mb-0 space-y-2 rounded-md border border-destructive/40 p-3 text-sm" role="alert" data-testid="alert-analysis">
      <p>
        The analysis of this video did not finish for {failed.map(([kind]) => ANALYSIS[kind] ?? kind).join(" and ")}. Everything else still works.
      </p>
      <p className="break-words text-xs text-muted-foreground" data-testid="text-analysis-reason">
        Reason: {(failed[0][1].error ?? "unknown").slice(0, 200)}
      </p>
      {problem && <p className="text-destructive">{problem}</p>}
      <Button size="sm" variant="secondary" className="max-md:min-h-11" disabled={busy} onClick={retry} data-testid="button-retry-analysis">
        {busy ? "Starting…" : "Try again"}
      </Button>
    </div>
  );
}

function ExportDialog({ projectId, info, clips, extras, captionCount, hasMusic, overlays, onClose }: { projectId: string; info: MediaInfo; clips: readonly Clip[]; extras: Extras; captionCount: number; hasMusic: boolean; overlays: readonly Overlay[]; onClose(): void }) {
  const burnCaptions = extras.captions.on && captionCount > 0;
  const audio = info.hasAudio && (extras.audio.denoise || extras.audio.normalize) ? extras.audio : undefined;
  const included = [
    burnCaptions && `${captionCount} ${captionCount === 1 ? "caption" : "captions"} burned in`,
    audio?.denoise && "background noise reduced",
    audio?.normalize && "loudness evened out",
    hasMusic && (extras.music.duck && info.hasAudio ? "music added and lowered under speech" : "music added"),
    overlays.length > 0 && `${overlays.length} B-roll ${overlays.length === 1 ? "clip" : "clips"}`,
  ].filter(Boolean);
  const [jobId, setJobId] = useState<string | null>(null);
  const [startError, setStartError] = useState("");
  /** Set when the server already had an export of exactly this cut and handed that one back: finished, or still under way. */
  const [reused, setReused] = useState<"done" | "running" | null>(null);
  const start = (fresh: boolean) => {
    setJobId(null);
    setStartError("");
    apiRequest("POST", "/api/renders", {
      mediaId: info.id,
      projectId,
      clips: clips.map(({ startMs, endMs }) => ({ startMs, endMs })),
      ...(burnCaptions && { captions: { size: extras.captions.size, position: extras.captions.position } }),
      ...(audio && { audio }),
      ...(hasMusic && { music: extras.music }),
      ...(overlays.length > 0 && { overlays }),
      ...(fresh && { fresh }),
    })
      .then(async (response) => {
        const job = (await response.json()) as RenderJob;
        queryClient.setQueryData(["/api/renders", job.id], job);
        setReused(response.status !== 200 ? null : job.status === "done" ? "done" : "running");
        setJobId(job.id);
      })
      .catch((error) => setStartError(errorMessage(error, "The render could not be started.")));
  };
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    start(false);
    // Started once when the dialog opens; the dialog is modal, so nothing can change meanwhile.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const { data: job, error: pollError } = useQuery<RenderJob>({
    queryKey: ["/api/renders", jobId],
    enabled: !!jobId,
    retry: 20, // the server may be restarting; the export goes on when it is back
    retryDelay: 1500,
    refetchInterval: (query) => (!query.state.data || ["queued", "rendering"].includes(query.state.data.status) ? 500 : false),
  });
  const lost = !!pollError && !job;
  const running = !startError && !lost && (!job || job.status === "queued" || job.status === "rendering");
  const close = () => {
    if (running && jobId) void apiRequest("DELETE", `/api/renders/${jobId}`).catch(() => {});
    onClose();
  };
  const percent = Math.round((job?.progress ?? 0) * 100);

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent data-testid="dialog-export">
        <DialogHeader>
          <DialogTitle>Export MP4</DialogTitle>
          <DialogDescription>
            {clips.length} {clips.length === 1 ? "clip" : "clips"}, {formatTime(durationOf(clips))}, {info.width}×{info.height}, H.264 video with AAC audio.
            {included.length > 0 && <span data-testid="text-export-included"> Included: {included.join(", ")}.</span>}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2 text-sm" aria-live="polite">
          {running ? (
            <>
              <Progress className="h-2" value={percent} />
              <p data-testid="status-export">
                {job?.status === "rendering" ? `Rendering · ${percent}%` : "Waiting for the renderer…"}
                {reused === "running" && " This export was already under way, so it carries on from where it was."}
              </p>
            </>
          ) : job?.status === "done" ? (
            <p data-testid="status-export">
              {reused === "done" && job.finishedAt ? `This cut was already exported ${timeAgo(job.finishedAt)}.` : "Finished."} The file is {formatTime(job.outputDurationMs)} long.
              {job.loudness && ` Loudness went from ${job.loudness.fromLufs.toFixed(1)} to ${job.loudness.toLufs} LUFS.`}
            </p>
          ) : (
            <p className="text-destructive" role="alert" data-testid="status-export">
              {startError || job?.error || (lost ? "The export could not be followed because the server did not answer. Try again in a moment." : "The render was cancelled.")}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" className="max-md:min-h-11" onClick={close} data-testid="button-export-close">
            {running ? "Cancel render" : "Close"}
          </Button>
          {!running && (job?.status !== "done" || reused === "done") && (
            <Button variant={job?.status === "done" ? "outline" : "default"} className="max-md:min-h-11" onClick={() => start(true)} data-testid="button-export-again">
              {job?.status === "done" ? "Export again" : "Try again"}
            </Button>
          )}
          {job?.status === "done" && (
            <Button className="max-md:min-h-11" asChild>
              <a href={`${API_BASE}/api/renders/${job.id}/file`} data-testid="link-download">
                <Download /> Download MP4
              </a>
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
