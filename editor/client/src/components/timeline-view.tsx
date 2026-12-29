import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { Film, ZoomIn, ZoomOut } from "lucide-react";
import type { AssetInfo } from "@shared/schema";
import { MIN_CLIP_MS, MIN_OVERLAY_MS, locate, overlayPieces, type Clip, type Overlay, type Range } from "@shared/timeline";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { cn } from "@/lib/utils";
import { formatTime, type Store } from "@/lib/editor";

const PAD = 16; // empty space left and right of the clips
const MIN_BOX_PX = 4; // narrower clips are painted on the canvas instead of getting an element each
const RULER_H = 26;
const LANE_TOP = 32; // the B-roll row, between the ruler and the clips
const LANE_H = 24;
const TRACK_H = 76;
const MAX_ZOOM = 240; // pixels per second
const RULER_STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];

// Loudness byte -> bar height (0..1). Shows -60 dB to 0 dB so speech fills the track.
const BAR = Array.from({ length: 256 }, (_, byte) => {
  const db = (byte / 255) * 96 - 96;
  return Math.max(0, (db + 60) / 60) ** 1.5;
});

function rulerLabel(seconds: number, step: number) {
  const whole = Math.floor(seconds + 1e-6);
  const mmss = `${Math.floor(whole / 60) % 60}:${String(whole % 60).padStart(2, "0")}`;
  const text = whole >= 3600 ? `${Math.floor(whole / 3600)}:${mmss.padStart(5, "0")}` : mmss;
  return step < 1 ? `${text}.${Math.round((seconds - whole) * 10)}` : text;
}

type Draft = { clipId: string; side: "start" | "end"; startMs: number; endMs: number; originX: number; zoom: number };
type Span = Pick<Overlay, "startMs" | "endMs" | "offsetMs">;
/** A B-roll placement being dragged: as a whole, or by one edge. */
type OverlayDrag = { overlayId: string; mode: "move" | "start" | "end"; originX: number; originMs: number; moved: boolean; span: Span };

export function TimelineView(props: {
  clips: readonly Clip[];
  sourceDurationMs: number;
  levels: Uint8Array | null;
  bucketMs: number;
  analysing: boolean;
  /** Spans (timeline time) that a pending clean-up would remove. */
  proposal: readonly Range[];
  /** Timeline times where a new shot starts. */
  markers: readonly number[];
  playhead: Store<number>;
  selectedId: string | null;
  onSelect(clipId: string | null): void;
  onSeek(timelineMs: number): void;
  onTrim(clip: Clip, startMs: number, endMs: number): void;
  /** B-roll placements of this step whose files are still in the project. */
  overlays: readonly Overlay[];
  /** The project's B-roll files by id. The B-roll row is shown once there is one. */
  brollFiles: ReadonlyMap<string, AssetInfo>;
  /** Timeline spans of B-roll a plan under review would add, drawn as outlines. */
  suggested: readonly Range[];
  selectedOverlayId: string | null;
  onSelectOverlay(overlayId: string | null): void;
  onMoveOverlay(overlay: Overlay, span: Span): void;
  /** Edit buttons and status text, shown left of the zoom controls. */
  children: ReactNode;
}) {
  const { clips, levels, bucketMs, proposal, markers, playhead, selectedId, onSelect, onSeek } = props;
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const scrubbing = useRef(false);
  const [width, setWidth] = useState(800);
  const [scrollLeft, setScrollLeft] = useState(0);
  const [zoom, setZoom] = useState<number | null>(null); // null = fit to width
  const [draft, setDraft] = useState<Draft | null>(null);
  const [drag, setDrag] = useState<OverlayDrag | null>(null);
  const lane = props.brollFiles.size > 0;
  const TRACK_TOP = lane ? LANE_TOP + LANE_H + 6 : 34;
  const HEIGHT = TRACK_TOP + TRACK_H + 12;
  const pieces = useMemo(
    () => overlayPieces(clips, props.overlays.map((overlay) => (overlay.id === drag?.overlayId ? { ...overlay, ...drag.span } : overlay))),
    [clips, props.overlays, drag],
  );

  useEffect(() => {
    const scroller = scrollerRef.current!;
    const observer = new ResizeObserver(() => setWidth(scroller.clientWidth));
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);

  const committedMs = clips.reduce((total, c) => total + c.endMs - c.startMs, 0);
  const fitZoom = Math.max((width - PAD * 2) / (committedMs / 1000), 0.001);
  const maxZoom = Math.max(MAX_ZOOM, fitZoom);
  // Hold the scale still while an edge is being dragged.
  const pxPerSec = draft ? draft.zoom : zoom === null ? fitZoom : Math.min(Math.max(zoom, fitZoom), maxZoom);
  const px = (ms: number) => (ms * pxPerSec) / 1000;

  // Position of every clip in pixels. While the left edge is dragged the
  // right edge stays put, and the gap closes when the pointer is released.
  const layout = useMemo(() => {
    let x = PAD;
    return clips.map((clip) => {
      const shown = draft?.clipId === clip.id ? { ...clip, startMs: draft.startMs, endMs: draft.endMs } : clip;
      const shift = shown !== clip && draft!.side === "start" ? px(shown.startMs - clip.startMs) : 0;
      const box = { clip, shown, left: x + shift, width: px(shown.endMs - shown.startMs) };
      x += shift + box.width;
      return box;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clips, draft, pxPerSec]);
  const contentWidth = Math.max(width, (layout[layout.length - 1]?.left ?? 0) + (layout[layout.length - 1]?.width ?? 0) + PAD);

  // Keep the playhead in the middle when the zoom level changes.
  const firstZoom = useRef(true);
  useLayoutEffect(() => {
    if (firstZoom.current) return void (firstZoom.current = false);
    if (!draft) scrollerRef.current!.scrollLeft = PAD + px(playhead.get()) - width / 2;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom]);

  // Ctrl or Cmd + wheel zooms.
  useEffect(() => {
    const scroller = scrollerRef.current!;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      setZoom(Math.min(Math.max(pxPerSec * Math.exp(-event.deltaY * 0.003), fitZoom), maxZoom));
    };
    scroller.addEventListener("wheel", onWheel, { passive: false });
    return () => scroller.removeEventListener("wheel", onWheel);
  }, [pxPerSec, fitZoom, maxZoom]);

  // The playhead moves every frame, so it is positioned outside React.
  useEffect(() => {
    const place = () => {
      const x = PAD + px(playhead.get());
      playheadRef.current!.style.transform = `translateX(${x}px)`;
      const scroller = scrollerRef.current!;
      if (!scrubbing.current && (x > scroller.scrollLeft + scroller.clientWidth - 24 || x < scroller.scrollLeft))
        scroller.scrollLeft = x - 60;
    };
    place();
    return playhead.subscribe(place);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playhead, pxPerSec]);

  // Ruler, waveform and proposed removals are painted on one canvas that is
  // only as wide as the visible area, so a three-hour timeline stays cheap.
  useEffect(() => {
    const canvas = canvasRef.current!;
    const ctx = canvas.getContext("2d")!;
    const ratio = window.devicePixelRatio || 1;
    canvas.width = width * ratio;
    canvas.height = HEIGHT * ratio;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, HEIGHT);
    const style = getComputedStyle(canvas);
    // Asking the page for a colour is slow; a thousand clips ask for the same few.
    const colors = new Map<string, string>();
    const color = (name: string, alpha = 1) => {
      const key = `${name} ${alpha}`;
      if (!colors.has(key)) colors.set(key, `hsl(${style.getPropertyValue(name).trim()} / ${alpha})`);
      return colors.get(key)!;
    };

    const step = RULER_STEPS.find((s) => s * pxPerSec >= 80) ?? 3600;
    ctx.font = `12px ${style.getPropertyValue("--font-mono")}`;
    ctx.textBaseline = "middle";
    for (let k = Math.max(0, Math.floor((scrollLeft - PAD) / pxPerSec / step)); ; k++) {
      const x = PAD + k * step * pxPerSec - scrollLeft;
      if (x > width || k * step * 1000 > committedMs + step * 1000) break;
      ctx.fillStyle = color("--border");
      ctx.fillRect(Math.round(x), RULER_H - 8, 1, 8);
      ctx.fillStyle = color("--muted-foreground");
      ctx.fillText(rulerLabel(k * step, step), x + 5, 11);
    }
    ctx.fillStyle = color("--border");
    ctx.fillRect(0, RULER_H, width, 1);
    // Shot changes: a tick on the ruler and a faint line through the track.
    for (const marker of markers) {
      const x = Math.round(PAD + px(marker) - scrollLeft);
      if (x < -6 || x > width + 6) continue;
      ctx.fillStyle = color("--foreground", 0.22);
      ctx.fillRect(x, RULER_H, 1, TRACK_TOP + TRACK_H - RULER_H);
      ctx.fillStyle = color("--foreground", 0.8);
      ctx.beginPath();
      ctx.moveTo(x - 4.5, RULER_H - 7);
      ctx.lineTo(x + 5.5, RULER_H - 7);
      ctx.lineTo(x + 0.5, RULER_H);
      ctx.fill();
    }

    const middle = TRACK_TOP + TRACK_H / 2;
    const msPerPx = 1000 / pxPerSec;
    let lastCut = -1;
    for (const { shown, left, width: boxWidth } of layout) {
      const x0 = left - scrollLeft;
      if (x0 + boxWidth < 0 || x0 > width) continue;
      // Clips too narrow for a box of their own are drawn here: a line where each one starts.
      if (boxWidth < MIN_BOX_PX && shown.id !== selectedId && Math.round(x0) !== lastCut) {
        lastCut = Math.round(x0);
        ctx.fillStyle = color("--foreground", 0.15);
        ctx.fillRect(lastCut, TRACK_TOP, 1, TRACK_H);
      }
      if (boxWidth < MIN_BOX_PX && shown.id !== selectedId) {
        ctx.fillStyle = color("--foreground", 0.05);
        ctx.fillRect(x0, TRACK_TOP, boxWidth, TRACK_H);
      }
      if (!levels) continue;
      ctx.fillStyle = color("--foreground", shown.id === selectedId ? 0.75 : 0.45);
      for (let x = Math.max(0, Math.floor(x0)); x < Math.min(width, x0 + boxWidth); x++) {
        const from = shown.startMs + (x - x0) * msPerPx;
        const first = Math.max(0, Math.floor(from / bucketMs));
        const last = Math.min(levels.length, Math.max(first + 1, Math.ceil((from + msPerPx) / bucketMs)));
        let peak = 0;
        for (let b = first; b < last; b++) if (levels[b] > peak) peak = levels[b];
        const half = Math.max(0.5, BAR[peak] * (TRACK_H / 2 - 8));
        ctx.fillRect(x, middle - half, 1, half * 2);
      }
    }
    if (!draft)
      for (const range of proposal) {
        const x = PAD + px(range.startMs) - scrollLeft;
        const w = Math.max(1, px(range.endMs - range.startMs));
        if (x + w < 0 || x > width) continue;
        ctx.fillStyle = color("--destructive", 0.3);
        ctx.fillRect(x, TRACK_TOP, w, TRACK_H);
        ctx.fillStyle = color("--destructive");
        ctx.fillRect(x, TRACK_TOP, w, 3);
      }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, levels, proposal, markers, scrollLeft, width, selectedId, pxPerSec, HEIGHT]);

  const seekAt = (clientX: number) => {
    const x = clientX - contentRef.current!.getBoundingClientRect().left - PAD;
    onSeek(Math.round((x * 1000) / pxPerSec));
  };

  const startTrim = (event: PointerEvent<HTMLDivElement>, clip: Clip, side: "start" | "end") => {
    event.stopPropagation();
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    onSelect(clip.id);
    setDraft({ clipId: clip.id, side, startMs: clip.startMs, endMs: clip.endMs, originX: event.clientX, zoom: pxPerSec });
  };
  const moveTrim = (event: PointerEvent, clip: Clip) => {
    if (!draft) return;
    const delta = Math.round(((event.clientX - draft.originX) * 1000) / draft.zoom);
    setDraft(
      draft.side === "start"
        ? { ...draft, startMs: Math.min(Math.max(clip.startMs + delta, 0), clip.endMs - MIN_CLIP_MS) }
        : { ...draft, endMs: Math.max(Math.min(clip.endMs + delta, props.sourceDurationMs), clip.startMs + MIN_CLIP_MS) },
    );
  };
  const endTrim = (clip: Clip, commit: boolean) => {
    if (!draft) return;
    if (commit && (draft.startMs !== clip.startMs || draft.endMs !== clip.endMs)) props.onTrim(clip, draft.startMs, draft.endMs);
    setDraft(null);
  };

  const startDrag = (event: PointerEvent<HTMLElement>, overlay: Overlay, mode: OverlayDrag["mode"], originMs: number) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    onSelect(null);
    props.onSelectOverlay(overlay.id);
    setDrag({ overlayId: overlay.id, mode, originX: event.clientX, originMs, moved: false, span: { startMs: overlay.startMs, endMs: overlay.endMs, offsetMs: overlay.offsetMs } });
  };
  const moveDrag = (event: PointerEvent, overlay: Overlay) => {
    if (!drag) return;
    const delta = Math.round(((event.clientX - drag.originX) * 1000) / pxPerSec);
    const moved = drag.moved || Math.abs(event.clientX - drag.originX) > 3;
    if (!moved) return;
    const length = overlay.endMs - overlay.startMs;
    const file = props.brollFiles.get(overlay.assetId);
    let span: Span;
    if (drag.mode === "move") {
      // Follow the pointer along the timeline; the placement keeps its length in the source.
      const at = Math.round(locate(clips, Math.min(Math.max(drag.originMs + delta, 0), committedMs - 1)).sourceMs);
      const startMs = Math.max(0, Math.min(at, props.sourceDurationMs - length));
      span = { startMs, endMs: startMs + length, offsetMs: overlay.offsetMs };
    } else if (drag.mode === "start") {
      // The rest stays where it is: starting later also starts later in the B-roll file.
      const startMs = Math.min(Math.max(overlay.startMs + delta, overlay.startMs - overlay.offsetMs, 0), overlay.endMs - MIN_OVERLAY_MS);
      span = { startMs, endMs: overlay.endMs, offsetMs: overlay.offsetMs + startMs - overlay.startMs };
    } else {
      const longest = overlay.startMs + (file?.durationMs ?? length) - overlay.offsetMs;
      span = { ...drag.span, endMs: Math.max(Math.min(overlay.endMs + delta, longest, props.sourceDurationMs), overlay.startMs + MIN_OVERLAY_MS) };
    }
    setDrag({ ...drag, moved, span });
  };
  const endDrag = (overlay: Overlay, commit: boolean) => {
    if (!drag) return;
    const { span } = drag;
    if (commit && drag.moved && (span.startMs !== overlay.startMs || span.endMs !== overlay.endMs || span.offsetMs !== overlay.offsetMs))
      props.onMoveOverlay(overlay, span);
    setDrag(null);
  };

  const canZoom = maxZoom / fitZoom > 1.05;
  const zoomValue = canZoom ? (100 * Math.log(pxPerSec / fitZoom)) / Math.log(maxZoom / fitZoom) : 0;
  const setZoomValue = (value: number) =>
    setZoom(value <= 0 ? null : fitZoom * (maxZoom / fitZoom) ** (Math.min(value, 100) / 100));

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
        {props.children}
        <div className="ml-auto flex items-center gap-1">
          <Button size="icon" variant="ghost" className="max-md:h-11 max-md:w-11" aria-label="Zoom out" disabled={!canZoom || zoomValue <= 0} onClick={() => setZoomValue(zoomValue - 20)} data-testid="button-zoom-out">
            <ZoomOut />
          </Button>
          <Slider aria-label="Timeline zoom" className="w-24 sm:w-32" min={0} max={100} step={1} disabled={!canZoom} value={[zoomValue]} onValueChange={([v]) => setZoomValue(v)} data-testid="slider-zoom" />
          <Button size="icon" variant="ghost" className="max-md:h-11 max-md:w-11" aria-label="Zoom in" disabled={!canZoom || zoomValue >= 100} onClick={() => setZoomValue(zoomValue + 20)} data-testid="button-zoom-in">
            <ZoomIn />
          </Button>
          <Button size="sm" variant="ghost" className="max-md:min-h-11 max-md:min-w-11" disabled={zoom === null} onClick={() => setZoom(null)} data-testid="button-zoom-fit">
            Fit
          </Button>
        </div>
      </div>
      <div
        ref={scrollerRef}
        className="overflow-x-auto overflow-y-hidden border-t bg-card"
        onScroll={(event) => setScrollLeft(event.currentTarget.scrollLeft)}
        data-testid="timeline-scroller"
      >
        <div
          ref={contentRef}
          className="relative cursor-text select-none touch-pan-x"
          style={{ width: contentWidth, height: HEIGHT }}
          onPointerDown={(event) => {
            if (event.button !== 0) return;
            scrubbing.current = true;
            if (event.pointerType === "mouse") event.currentTarget.setPointerCapture(event.pointerId);
            if (!(event.target as HTMLElement).closest("[data-clip]")) onSelect(null);
            props.onSelectOverlay(null);
            seekAt(event.clientX);
          }}
          onPointerMove={(event) => scrubbing.current && seekAt(event.clientX)}
          onPointerUp={() => (scrubbing.current = false)}
          onPointerCancel={() => (scrubbing.current = false)}
          data-testid="timeline-surface"
        >
          <canvas ref={canvasRef} className="sticky left-0 block" style={{ width, height: HEIGHT }} aria-hidden="true" />
          {layout.map(({ clip, shown, left, width: boxWidth }, index) => {
            if (left + boxWidth < scrollLeft - 300 || left > scrollLeft + width + 300) return null;
            const selected = clip.id === selectedId;
            // Hundreds of hair-thin boxes cost time on every edit and cannot be grabbed anyway; the canvas draws them.
            if (boxWidth < MIN_BOX_PX && !selected) return null;
            const length = shown.endMs - shown.startMs;
            return (
              <div
                key={clip.id}
                data-clip
                role="button"
                tabIndex={0}
                aria-pressed={selected}
                aria-label={`Clip ${index + 1} of ${clips.length}, ${formatTime(length)} long`}
                className={cn(
                  "absolute overflow-hidden rounded-sm border outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected ? "z-10 border-primary bg-primary/20" : "border-foreground/15 bg-foreground/[0.05] hover:border-foreground/35",
                )}
                style={{ left, width: Math.max(boxWidth, 2), top: TRACK_TOP, height: TRACK_H }}
                onPointerDown={() => {
                  onSelect(clip.id);
                  props.onSelectOverlay(null);
                }}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  event.stopPropagation();
                  onSelect(clip.id);
                  onSeek(Math.round(((left - PAD) * 1000) / pxPerSec));
                }}
                data-testid={`clip-${clip.id}`}
              >
                {boxWidth > 84 && (
                  <span className="pointer-events-none absolute left-2 top-1 font-mono text-xs tabular-nums text-foreground/80">
                    {index + 1} · {formatTime(length)}
                  </span>
                )}
                {selected &&
                  (["start", "end"] as const).map((side) => (
                    <div
                      key={side}
                      aria-hidden="true" // keyboard users trim with Q and W
                      className={cn("absolute inset-y-0 w-3 cursor-ew-resize touch-none", side === "start" ? "left-0" : "right-0")}
                      onPointerDown={(event) => startTrim(event, clip, side)}
                      onPointerMove={(event) => moveTrim(event, clip)}
                      onPointerUp={() => endTrim(clip, true)}
                      onPointerCancel={() => endTrim(clip, false)}
                      data-testid={`handle-${side}-${clip.id}`}
                    >
                      <div className={cn("absolute inset-y-0 w-1 bg-primary", side === "start" ? "left-0" : "right-0")} />
                    </div>
                  ))}
              </div>
            );
          })}
          {lane &&
            props.suggested.map((span, index) => (
              <div
                key={`suggested-${index}`}
                className="pointer-events-none absolute z-10 rounded-sm border border-dashed border-primary bg-primary/15"
                style={{ left: PAD + px(span.startMs), width: Math.max(px(span.endMs - span.startMs), 3), top: LANE_TOP, height: LANE_H }}
                data-testid={`overlay-suggested-${index}`}
              />
            ))}
          {lane && !pieces.length && !props.suggested.length && (
            <p className="pointer-events-none absolute text-xs text-muted-foreground" style={{ left: PAD + 4, top: LANE_TOP + 4 }}>
              B-roll placed from the B-roll tab appears in this row.
            </p>
          )}
          {pieces.map((piece, index) => {
            const left = PAD + px(piece.startMs);
            const boxWidth = px(piece.endMs - piece.startMs);
            if (left + boxWidth < scrollLeft - 300 || left > scrollLeft + width + 300) return null;
            const overlay = props.overlays.find((o) => o.id === piece.overlayId)!;
            const name = props.brollFiles.get(piece.assetId)?.name ?? "B-roll";
            const selected = piece.overlayId === props.selectedOverlayId;
            const own = pieces.filter((p) => p.overlayId === piece.overlayId);
            const handles = selected ? ([piece === own[0] && "start", piece === own[own.length - 1] && "end"] as const) : [];
            return (
              <div
                key={`${piece.overlayId}-${index}`}
                data-clip
                role="button"
                tabIndex={0}
                aria-pressed={selected}
                aria-label={`B-roll ${name} at ${formatTime(piece.startMs)}, ${formatTime(piece.endMs - piece.startMs)} long`}
                className={cn(
                  "absolute cursor-grab touch-none overflow-hidden rounded-sm border outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected ? "z-10 border-primary bg-primary/30" : "border-foreground/30 bg-foreground/15 hover:border-foreground/50",
                  drag?.overlayId === piece.overlayId && drag.moved && "cursor-grabbing",
                )}
                style={{ left, width: Math.max(boxWidth, 3), top: LANE_TOP, height: LANE_H }}
                onPointerDown={(event) => startDrag(event, overlay, "move", own[0].startMs)}
                onPointerMove={(event) => moveDrag(event, overlay)}
                onPointerUp={() => endDrag(overlay, true)}
                onPointerCancel={() => endDrag(overlay, false)}
                onKeyDown={(event) => {
                  if (event.key !== "Enter" && event.key !== " ") return;
                  event.preventDefault();
                  event.stopPropagation();
                  onSelect(null);
                  props.onSelectOverlay(piece.overlayId);
                  onSeek(piece.startMs);
                }}
                data-testid={`overlay-${piece.overlayId}`}
              >
                {boxWidth > 44 && (
                  <span className="pointer-events-none absolute inset-x-2 top-0.5 flex items-center gap-1 text-xs text-foreground/90">
                    <Film className="size-3 shrink-0" aria-hidden />
                    <span className="truncate">{name}</span>
                  </span>
                )}
                {handles.map(
                  (side) =>
                    side && (
                      <div
                        key={side}
                        aria-hidden="true"
                        className={cn("absolute inset-y-0 w-3 cursor-ew-resize touch-none", side === "start" ? "left-0" : "right-0")}
                        onPointerDown={(event) => startDrag(event, overlay, side, 0)}
                        onPointerMove={(event) => { event.stopPropagation(); moveDrag(event, overlay); }}
                        onPointerUp={(event) => { event.stopPropagation(); endDrag(overlay, true); }}
                        onPointerCancel={(event) => { event.stopPropagation(); endDrag(overlay, false); }}
                        data-testid={`overlay-handle-${side}-${piece.overlayId}`}
                      >
                        <div className={cn("absolute inset-y-0 w-1 bg-primary", side === "start" ? "left-0" : "right-0")} />
                      </div>
                    ),
                )}
              </div>
            );
          })}
          {props.analysing && (
            <p className="pointer-events-none absolute animate-pulse text-xs text-muted-foreground" style={{ left: PAD + 8, top: TRACK_TOP + TRACK_H - 22 }}>
              Reading audio levels…
            </p>
          )}
          <div ref={playheadRef} className="pointer-events-none absolute left-0 top-0 z-20 h-full w-px bg-primary" data-testid="playhead">
            <div className="absolute -left-[5px] top-0 h-2.5 w-[11px] rounded-b-sm bg-primary" />
          </div>
        </div>
      </div>
    </div>
  );
}
