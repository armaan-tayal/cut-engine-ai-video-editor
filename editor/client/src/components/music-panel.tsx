// The music bed: the project's music files, which one plays under the edit,
// how loud, and whether it gives way to speech. Choosing is an undoable step;
// the files themselves belong to the project, not to a step.
import { useEffect, useId, useRef, useState } from "react";
import { Music as MusicIcon, Plus, Trash2 } from "lucide-react";
import type { AssetInfo } from "@shared/schema";
import type { Music } from "@shared/timeline";
import { IconButton } from "@/components/icon-button";
import { Button } from "@/components/ui/button";
import { Slider } from "@/components/ui/slider";
import { Switch } from "@/components/ui/switch";
import { errorMessage, formatBytes, formatTime } from "@/lib/editor";
import { apiRequest } from "@/lib/queryClient";
import { UploadFailure, uploadFile } from "@/lib/upload";
import { cn } from "@/lib/utils";

const row =
  "flex min-h-9 w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent max-md:min-h-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11";

export function MusicSection(props: {
  projectId: string;
  assets: readonly AssetInfo[];
  music: Music;
  /** False for a video without sound of its own: nothing to set the music against. */
  hasAudio: boolean;
  onChange(label: string, music: Music): void;
  /** Called after a file was added or removed, with the id of a new file. */
  onLibraryChanged(addedId?: string): Promise<void>;
}) {
  const { assets, music } = props;
  const files = assets.filter((asset) => asset.kind === "music");
  const chosen = files.find((asset) => asset.id === music.assetId);
  const [upload, setUpload] = useState<{ name: string; percent: number; retrying: boolean } | null>(null);
  const [error, setError] = useState("");
  const [level, setLevel] = useState(music.volumeDb);
  useEffect(() => setLevel(music.volumeDb), [music.volumeDb]);
  // One history step once the slider has rested for a moment, not one per notch.
  const latest = useRef(props);
  latest.current = props;
  useEffect(() => {
    if (level === music.volumeDb) return;
    const timer = setTimeout(() => latest.current.onChange(`Music level ${level} dB`, { ...latest.current.music, volumeDb: level }), 500);
    return () => clearTimeout(timer);
  }, [level, music.volumeDb]);
  const input = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  const duckId = useId();

  const add = async (file: File) => {
    setError("");
    abort.current = new AbortController();
    setUpload({ name: file.name, percent: 0, retrying: false });
    try {
      const assetId = await uploadFile(
        file,
        abort.current.signal,
        (sent, retrying) => setUpload({ name: file.name, percent: Math.round((sent / file.size) * 100), retrying }),
        { projectId: props.projectId, kind: "music" },
      );
      await props.onLibraryChanged(assetId);
    } catch (e) {
      if (!(e instanceof DOMException && e.name === "AbortError"))
        setError(e instanceof UploadFailure ? e.message : "The music file could not be added.");
    } finally {
      setUpload(null);
    }
  };
  const remove = async (asset: AssetInfo) => {
    setError("");
    if (asset.id === music.assetId) props.onChange("Music off", { ...music, assetId: null });
    try {
      await apiRequest("DELETE", `/api/assets/${asset.id}`);
      await props.onLibraryChanged();
    } catch (e) {
      setError(errorMessage(e, "The file could not be removed."));
    }
  };

  return (
    <section className="space-y-3 border-t pt-4" aria-label="Music">
      <div>
        <h2 className="text-sm font-medium">Music</h2>
        <p className="text-xs text-muted-foreground">
          Plays under the whole edit from its start, repeats if it is shorter, and fades out at the end.
        </p>
      </div>
      {music.assetId && !chosen && (
        <p className="text-xs text-muted-foreground" data-testid="text-music-missing">
          The music used at this step was removed from the project, so it plays without music.
        </p>
      )}
      <div role="radiogroup" aria-label="Music file" className="space-y-0.5">
        <button type="button" role="radio" aria-checked={!chosen} className={cn(row, !chosen && "bg-accent font-medium")}
          onClick={() => chosen && props.onChange("Music off", { ...music, assetId: null })} data-testid="music-none">
          <span className={cn("size-1.5 shrink-0 rounded-full", !chosen ? "bg-primary" : "bg-border")} />
          No music
        </button>
        {files.map((asset) => (
          <div key={asset.id} className="flex items-center gap-1">
            <button type="button" role="radio" aria-checked={asset === chosen} className={cn(row, "min-w-0 flex-1", asset === chosen && "bg-accent font-medium")}
              onClick={() => asset !== chosen && props.onChange(`Music: ${asset.name}`.slice(0, 120), { ...music, assetId: asset.id })}
              data-testid={`music-${asset.id}`}>
              <span className={cn("size-1.5 shrink-0 rounded-full", asset === chosen ? "bg-primary" : "bg-border")} />
              <MusicIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <span className="min-w-0 flex-1 truncate" title={asset.name}>{asset.name}</span>
              <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{formatTime(asset.durationMs)}</span>
            </button>
            <IconButton label={`Remove ${asset.name} from the project`} onClick={() => void remove(asset)} data-testid={`button-remove-music-${asset.id}`}>
              <Trash2 />
            </IconButton>
          </div>
        ))}
      </div>
      <input ref={input} type="file" accept="audio/*,.mp3,.m4a,.aac,.wav,.ogg,.oga,.opus,.flac" className="sr-only" tabIndex={-1} aria-hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) void add(file);
        }}
        data-testid="input-music" />
      {upload ? (
        <div className="flex items-center gap-2">
          <p className="min-w-0 flex-1 truncate text-sm" aria-live="polite" data-testid="status-music-upload">
            {upload.retrying ? "Reconnecting" : upload.percent >= 100 ? "Checking" : "Uploading"} {upload.name}
            {upload.percent < 100 && ` · ${upload.percent}%`}
          </p>
          <Button size="sm" variant="outline" className="max-md:min-h-11" onClick={() => abort.current?.abort()} data-testid="button-cancel-music">Cancel</Button>
        </div>
      ) : (
        <Button size="sm" variant="outline" className="w-full max-md:min-h-11" onClick={() => input.current?.click()} data-testid="button-add-music">
          <Plus /> Add a music file
        </Button>
      )}
      {error && <p className="text-sm text-destructive" role="alert" data-testid="text-music-error">{error}</p>}
      {chosen && (props.hasAudio ? (
        <>
          <div className="space-y-2">
            <div className="flex items-baseline justify-between text-sm">
              <span>Music level against speech</span>
              <span className="font-mono text-xs tabular-nums text-muted-foreground" data-testid="text-music-level">{level === 0 ? "equal" : `${level} dB`}</span>
            </div>
            <Slider aria-label="Music level against speech" min={-30} max={0} step={1} value={[level]}
              onValueChange={([value]) => setLevel(value)}
              data-testid="slider-music-level" />
          </div>
          <div className="flex items-start gap-3">
            <div className="min-w-0 flex-1">
              <label htmlFor={duckId} className="text-sm font-medium">Lower the music under speech</label>
              <p className="text-xs text-muted-foreground">Drops it by about 12 dB while someone talks and brings it back in the pauses.</p>
            </div>
            <Switch id={duckId} checked={music.duck} onCheckedChange={(duck) => props.onChange(duck ? "Music lowered under speech" : "Music at one level", { ...music, duck })} data-testid="switch-duck" />
          </div>
          <p className="text-xs text-muted-foreground">
            The preview plays the music at about the level of the export; the export sets it exactly. {chosen.name} is {formatBytes(chosen.sizeBytes)}.
          </p>
        </>
      ) : (
        <p className="text-xs text-muted-foreground" data-testid="text-music-only">
          This video has no sound of its own, so the music is its whole soundtrack, at the usual level for online video.
        </p>
      ))}
    </section>
  );
}
