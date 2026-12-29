// B-roll: clips from the project's library that cover the picture for a
// while. The sound of the main video goes on underneath. A placement is tied
// to a moment of the source video, so it stays on its words through cuts.
import { useEffect, useRef, useState } from "react";
import { Film, Plus, Trash2 } from "lucide-react";
import type { AssetInfo } from "@shared/schema";
import { MIN_OVERLAY_MS, locate, type Clip, type Overlay, type OverlayPiece } from "@shared/timeline";
import { IconButton } from "@/components/icon-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { errorMessage, formatTime, type Store } from "@/lib/editor";
import { API_BASE, apiRequest } from "@/lib/queryClient";
import { UploadFailure, uploadFile } from "@/lib/upload";
import { cn } from "@/lib/utils";

/** Length a new placement gets when the clip is longer. */
const DEFAULT_PLACEMENT_MS = 5000;

/**
 * Where a clip placed at the playhead would go: from the playhead for five
 * seconds of the timeline, less if the clip, the timeline or the room before
 * the next placement is shorter. A message instead if it does not fit.
 */
export function placementAt(clips: readonly Clip[], overlays: readonly Overlay[], asset: AssetInfo, timelineMs: number, totalMs: number) {
  const startMs = Math.round(locate(clips, Math.min(timelineMs, totalMs - 1)).sourceMs);
  if (overlays.some((o) => startMs >= o.startMs && startMs < o.endMs)) return "There is already B-roll at the playhead. Move the playhead or remove that one first.";
  // The last moment of the timeline the placement may cover, as a source time.
  const last = locate(clips, Math.min(timelineMs + DEFAULT_PLACEMENT_MS, totalMs) - 1);
  const next = Math.min(...overlays.filter((o) => o.startMs > startMs).map((o) => o.startMs), Infinity);
  const endMs = Math.min(Math.round(last.sourceMs) + 1, startMs + asset.durationMs, next);
  // Clips that were moved out of source order end before they start here; keep it simple and use the clip's own length.
  const span = endMs > startMs ? endMs - startMs : Math.min(DEFAULT_PLACEMENT_MS, asset.durationMs);
  if (span < MIN_OVERLAY_MS) return "There is less than half a second of room at the playhead.";
  return { assetId: asset.id, startMs, endMs: startMs + span, offsetMs: 0 };
}

/**
 * The B-roll picture over the preview. One muted <video> per clip in use; the
 * one under the playhead is shown and kept at the moment the export will show.
 */
export function BrollPreview(props: { pieces: readonly OverlayPiece[]; playhead: Store<number>; playing: boolean; width: number; height: number }) {
  const { pieces, playhead, playing } = props;
  const videos = useRef(new Map<string, HTMLVideoElement>());
  const assetIds = Array.from(new Set(pieces.map((piece) => piece.assetId)));
  const key = assetIds.join(" ");
  useEffect(() => {
    const follow = () => {
      const now = playhead.get();
      const piece = pieces.find((p) => now >= p.startMs && now < p.endMs);
      videos.current.forEach((video, assetId) => {
        const active = piece?.assetId === assetId;
        video.style.opacity = active ? "1" : "0";
        if (!active) return void (video.paused || video.pause());
        const want = (piece.assetStartMs + now - piece.startMs) / 1000;
        // While playing, small differences are left alone: correcting every frame would stutter.
        if (Math.abs(video.currentTime - want) > (playing ? 0.2 : 0.02)) video.currentTime = want;
        if (playing && video.paused) void video.play().catch(() => {});
        if (!playing && !video.paused) video.pause();
      });
    };
    follow();
    return playhead.subscribe(follow);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pieces, playhead, playing, key]);
  const ratio = props.width / props.height;
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center" style={{ containerType: "size" }}>
      <div className="relative overflow-hidden" style={{ width: `min(100cqw, ${ratio * 100}cqh)`, height: `min(100cqh, ${100 / ratio}cqw)` }}>
        {assetIds.map((assetId) => (
          <video
            key={assetId}
            ref={(element) => void (element ? videos.current.set(assetId, element) : videos.current.delete(assetId))}
            src={`${API_BASE}/api/assets/${assetId}/file`}
            className="absolute inset-0 h-full w-full object-cover opacity-0"
            muted
            playsInline
            preload="auto"
            aria-hidden
            data-testid={`video-broll-${assetId}`}
          />
        ))}
      </div>
    </div>
  );
}

function Description({ asset, onSaved }: { asset: AssetInfo; onSaved(): Promise<void> }) {
  const [text, setText] = useState(asset.description);
  const [state, setState] = useState<"" | "saving" | "failed">("");
  useEffect(() => setText(asset.description), [asset.description]);
  const save = async () => {
    if (text.trim() === asset.description) return;
    setState("saving");
    try {
      await apiRequest("PATCH", `/api/assets/${asset.id}`, { description: text });
      await onSaved();
      setState("");
    } catch {
      setState("failed");
    }
  };
  return (
    <>
      <Input
        value={text}
        maxLength={200}
        placeholder="What does it show?"
        aria-label={`What ${asset.name} shows`}
        className="h-8 text-sm max-md:h-11"
        onChange={(event) => setText(event.target.value)}
        onBlur={() => void save()}
        onKeyDown={(event) => event.key === "Enter" && event.currentTarget.blur()}
        data-testid={`input-broll-description-${asset.id}`}
      />
      {state === "failed" && <p className="text-xs text-destructive" role="alert">The description could not be saved.</p>}
    </>
  );
}

export function BrollPanel(props: {
  projectId: string;
  assets: readonly AssetInfo[];
  overlays: readonly Overlay[];
  /** The placements as they fall on the timeline now. */
  pieces: readonly OverlayPiece[];
  selectedId: string | null;
  onSelect(overlayId: string): void;
  onPlace(asset: AssetInfo): void;
  onRemove(overlay: Overlay, asset: AssetInfo): void;
  /** Take a file out of the project; its placements go first, as one undoable step. */
  onRemoveFile(asset: AssetInfo): void;
  onLibraryChanged(): Promise<void>;
}) {
  const files = props.assets.filter((asset) => asset.kind === "broll");
  const [upload, setUpload] = useState<{ name: string; percent: number; retrying: boolean } | null>(null);
  const [error, setError] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const add = async (file: File) => {
    setError("");
    abort.current = new AbortController();
    setUpload({ name: file.name, percent: 0, retrying: false });
    try {
      await uploadFile(
        file,
        abort.current.signal,
        (sent, retrying) => setUpload({ name: file.name, percent: Math.round((sent / file.size) * 100), retrying }),
        { projectId: props.projectId, kind: "broll" },
      );
      await props.onLibraryChanged();
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError"))
        setError(e instanceof UploadFailure ? e.message : "The clip could not be added.");
    } finally {
      setUpload(null);
    }
  };
  const removeFile = async (asset: AssetInfo) => {
    setError("");
    props.onRemoveFile(asset);
    try {
      await apiRequest("DELETE", `/api/assets/${asset.id}`);
      await props.onLibraryChanged();
    } catch (e) {
      setError(errorMessage(e, "The clip could not be removed."));
    }
  };
  const placed = props.overlays.flatMap((overlay) => {
    const asset = files.find((file) => file.id === overlay.assetId);
    return asset ? [{ overlay, asset, pieces: props.pieces.filter((piece) => piece.overlayId === overlay.id) }] : [];
  });

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-sm font-medium">B-roll</h2>
        <p className="text-xs text-muted-foreground">
          Extra clips that cover the picture while the talking goes on. They fill the frame, play without their own sound, and stay on the
          words they were put over when you cut.
        </p>
      </div>
      {files.length > 0 && (
        <ul className="space-y-3">
          {files.map((asset) => (
            <li key={asset.id} className="flex gap-2" data-testid={`broll-${asset.id}`}>
              <img src={`${API_BASE}/api/assets/${asset.id}/poster`} alt="" className="h-[4.5rem] w-24 shrink-0 rounded-sm border bg-muted object-cover" />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-baseline gap-2 text-sm">
                  <span className="min-w-0 flex-1 truncate" title={asset.name}>{asset.name}</span>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{formatTime(asset.durationMs)}</span>
                </div>
                <Description asset={asset} onSaved={props.onLibraryChanged} />
                <div className="flex items-center gap-1">
                  <Button size="sm" variant="secondary" className="min-w-0 flex-1 max-md:min-h-11" onClick={() => props.onPlace(asset)} data-testid={`button-place-${asset.id}`}>
                    Place at playhead
                  </Button>
                  <IconButton label={`Remove ${asset.name} from the project`} onClick={() => void removeFile(asset)} data-testid={`button-remove-broll-${asset.id}`}>
                    <Trash2 />
                  </IconButton>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
      <input ref={input} type="file" accept="video/*,.mp4,.mov,.m4v,.webm,.mkv" className="sr-only" tabIndex={-1} aria-hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void add(file);
        }}
        data-testid="input-broll" />
      {upload ? (
        <div className="flex items-center gap-2">
          <p className="min-w-0 flex-1 truncate text-sm" aria-live="polite" data-testid="status-broll-upload">
            {upload.retrying ? "Reconnecting" : upload.percent >= 100 ? "Checking" : "Uploading"} {upload.name}
            {upload.percent < 100 && ` · ${upload.percent}%`}
          </p>
          <Button size="sm" variant="outline" className="max-md:min-h-11" onClick={() => abort.current?.abort()} data-testid="button-cancel-broll">Cancel</Button>
        </div>
      ) : (
        <Button size="sm" variant="outline" className="w-full max-md:min-h-11" onClick={() => input.current?.click()} data-testid="button-add-broll">
          <Plus /> Add a B-roll clip
        </Button>
      )}
      {error && <p className="text-sm text-destructive" role="alert" data-testid="text-broll-error">{error}</p>}
      {!files.length && !upload && (
        <p className="text-xs text-muted-foreground" data-testid="text-broll-empty">
          Add a clip, then move the playhead to where it should appear and place it. A short note on what each clip shows lets the AI
          edit suggest where to use it.
        </p>
      )}
      {placed.length > 0 && (
        <section className="space-y-1 border-t pt-4" aria-label="B-roll on the timeline">
          <h2 className="text-sm font-medium">On the timeline</h2>
          <ul className="space-y-0.5">
            {placed.map(({ overlay, asset, pieces }) => (
              <li key={overlay.id} className="flex items-center gap-1">
                <button
                  type="button"
                  aria-pressed={overlay.id === props.selectedId}
                  disabled={!pieces.length}
                  className={cn(
                    "flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent max-md:min-h-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-60 max-md:min-h-11",
                    overlay.id === props.selectedId && "bg-accent font-medium",
                  )}
                  onClick={() => props.onSelect(overlay.id)}
                  data-testid={`placement-${overlay.id}`}
                >
                  <Film className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 truncate" title={asset.name}>{asset.name}</span>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                    {pieces.length ? `${formatTime(pieces[0].startMs)} · ${formatTime(pieces.reduce((t, p) => t + p.endMs - p.startMs, 0))}` : "cut out"}
                  </span>
                </button>
                <IconButton label={`Take ${asset.name} off the timeline`} onClick={() => props.onRemove(overlay, asset)} data-testid={`button-remove-placement-${overlay.id}`}>
                  <Trash2 />
                </IconButton>
              </li>
            ))}
          </ul>
          <p className="text-xs text-muted-foreground">
            On the timeline, drag a B-roll clip to move it and drag its edges to change its length. Delete removes the selected one.
          </p>
        </section>
      )}
    </div>
  );
}
