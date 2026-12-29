// Captions and sound cleanup: the caption shown over the preview, and the two
// side panels that switch them on. Every change is one undoable step.
import { useId, useSyncExternalStore, type ReactNode } from "react";
import { Download } from "lucide-react";
import { CAPTION_MARGIN, CAPTION_SIZE, cueAt, type Cue } from "@shared/captions";
import type { IndexStatus } from "@shared/schema";
import type { Extras } from "@shared/timeline";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { formatTime, type Store } from "@/lib/editor";
import { cn } from "@/lib/utils";

/**
 * The caption at the playhead, drawn where the export will burn it in. The
 * box is sized to the picture inside the letterboxed player, so the text
 * keeps the same proportions as in the exported file.
 */
export function CaptionOverlay(props: { cues: readonly Cue[]; style: Extras["captions"]; playhead: Store<number>; width: number; height: number }) {
  const { cues, style, playhead } = props;
  // Re-renders only when the caption text changes, not on every frame.
  const text = useSyncExternalStore(playhead.subscribe, () => cueAt(cues, playhead.get())?.text ?? "");
  const ratio = props.width / props.height;
  return (
    <div className="pointer-events-none absolute inset-0 flex items-center justify-center" style={{ containerType: "size" }}>
      <div
        className="relative"
        style={{ width: `min(100cqw, ${ratio * 100}cqh)`, height: `min(100cqh, ${100 / ratio}cqw)`, containerType: "size" }}
      >
        {text && (
          <p
            className="absolute inset-x-[5%] text-center leading-tight text-white"
            style={{
              [style.position === "top" ? "top" : "bottom"]: `${CAPTION_MARGIN * 100}cqh`,
              // The exported captions use a font whose letters are about 0.9 of the nominal size.
              fontSize: `max(9px, ${CAPTION_SIZE[style.size] * 90}cqh)`,
              fontFamily: "Arial, 'Liberation Sans', Helvetica, sans-serif",
            }}
            data-testid="caption-overlay"
          >
            <span className="box-decoration-clone rounded-[0.15em] bg-black/60 px-[0.35em] py-[0.1em]">{text}</span>
          </p>
        )}
      </div>
    </div>
  );
}

function Choice<T extends string>(props: { label: string; value: T; options: readonly (readonly [T, string])[]; disabled?: boolean; testId: string; onChange(value: T): void }) {
  return (
    <div className="space-y-1.5" role="radiogroup" aria-label={props.label}>
      <p className="text-sm">{props.label}</p>
      <div className="flex gap-1 rounded-md bg-muted p-1">
        {props.options.map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={value === props.value}
            disabled={props.disabled}
            className={cn(
              "min-h-8 flex-1 rounded-xs px-2 text-sm text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 max-md:min-h-11",
              value === props.value && "bg-background font-medium text-foreground shadow-xs",
            )}
            onClick={() => value !== props.value && props.onChange(value)}
            data-testid={`${props.testId}-${value}`}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}

function SwitchRow(props: { label: string; hint: string; checked: boolean; disabled?: boolean; testId: string; onChange(checked: boolean): void }) {
  const id = useId();
  return (
    <div className="flex items-start gap-3">
      <div className="min-w-0 flex-1">
        <label htmlFor={id} className="text-sm font-medium">{props.label}</label>
        <p className="text-xs text-muted-foreground">{props.hint}</p>
      </div>
      <Switch id={id} checked={props.checked} disabled={props.disabled} onCheckedChange={props.onChange} data-testid={props.testId} />
    </div>
  );
}

const SIZES = [["small", "Small"], ["medium", "Medium"], ["large", "Large"]] as const;
const POSITIONS = [["bottom", "Bottom"], ["top", "Top"]] as const;

export function CaptionsPanel(props: {
  cues: readonly Cue[];
  captions: Extras["captions"];
  status: IndexStatus;
  hasAudio: boolean;
  /** True while the finished transcript is still on its way to the browser. */
  loading: boolean;
  /** Where the SRT and VTT files of this project are served. */
  filesUrl: string;
  /** False while a change is still being saved; the files are made from the saved cut. */
  saved: boolean;
  playhead: Store<number>;
  onSeek(ms: number): void;
  onChange(label: string, captions: Extras["captions"]): void;
}) {
  const { cues, captions, status } = props;
  const now = useSyncExternalStore(props.playhead.subscribe, () => cueAt(cues, props.playhead.get()));
  if (!props.hasAudio || status.status === "failed")
    return (
      <p className="p-3 text-sm text-muted-foreground" data-testid="text-no-captions">
        {props.hasAudio
          ? "The speech could not be transcribed, so there is nothing to caption."
          : "This video has no audio track, so there is nothing to caption."}
      </p>
    );
  if (!cues.length && (status.status !== "ready" || props.loading))
    return (
      <div className="space-y-3 p-3" aria-busy="true" data-testid="status-captions-loading">
        <p className="text-sm text-muted-foreground">
          {status.status === "ready" ? "Loading the transcript…" : `Captions are ready once the transcript is. Transcribing… ${Math.round(status.progress * 100)}%`}
        </p>
        {[0, 1, 2].map((i) => <div key={i} className="h-9 animate-pulse rounded-md bg-muted" />)}
      </div>
    );
  if (!cues.length)
    return <p className="p-3 text-sm text-muted-foreground" data-testid="text-no-captions">No speech was found in what is left on the timeline, so there is nothing to caption.</p>;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="space-y-4 p-3">
        <SwitchRow
          label="Show captions"
          hint="Shown on the preview and burned into the exported video."
          checked={captions.on}
          testId="switch-captions"
          onChange={(on) => props.onChange(on ? "Captions on" : "Captions off", { ...captions, on })}
        />
        <Choice label="Size" value={captions.size} options={SIZES} disabled={!captions.on} testId="caption-size"
          onChange={(size) => props.onChange(`Caption size: ${size}`, { ...captions, size })} />
        <Choice label="Position" value={captions.position} options={POSITIONS} disabled={!captions.on} testId="caption-position"
          onChange={(position) => props.onChange(`Captions at the ${position}`, { ...captions, position })} />
        <div className="space-y-2 border-t pt-3">
          <p className="text-sm">Caption file for players and video sites, timed to this cut:</p>
          {props.saved ? (
            <div className="flex gap-2">
              {(["srt", "vtt"] as const).map((format) => (
                <Button key={format} variant="outline" size="sm" className="flex-1 max-md:min-h-11" asChild>
                  <a href={`${props.filesUrl}.${format}`} data-testid={`link-captions-${format}`}>
                    <Download /> .{format}
                  </a>
                </Button>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground" aria-live="polite">Saving the latest change…</p>
          )}
        </div>
      </div>
      <p className="border-t px-3 pt-2 text-xs text-muted-foreground" data-testid="text-caption-count">
        {cues.length} {cues.length === 1 ? "caption" : "captions"}. They follow the transcript and every cut. Click one to go there.
      </p>
      <ol className="min-h-0 flex-1 space-y-0.5 overflow-y-auto p-3 pt-2">
        {cues.map((cue, index) => (
          <li key={`${cue.startMs}-${index}`}>
            <button
              type="button"
              aria-current={cue === now ? "true" : undefined}
              className={cn(
                "flex w-full items-baseline gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11",
                cue === now && "bg-accent",
              )}
              onClick={() => props.onSeek(cue.startMs)}
              data-testid={`caption-${index}`}
            >
              <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{formatTime(cue.startMs)}</span>
              <span className="min-w-0 flex-1">{cue.text}</span>
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

export function SoundPanel(props: { audio: Extras["audio"]; hasAudio: boolean; onChange(label: string, audio: Extras["audio"]): void; children?: ReactNode }) {
  const { audio } = props;
  if (!props.hasAudio)
    return (
      <div className="space-y-4">
        <p className="text-sm text-muted-foreground" data-testid="text-no-sound">This video has no audio track, so there is no sound to clean up.</p>
        {props.children}
      </div>
    );
  return (
    <div className="space-y-4">
      <SwitchRow
        label="Reduce background noise"
        hint="Takes out steady hiss, hum and room noise. Speech stays as it is."
        checked={audio.denoise}
        testId="switch-denoise"
        onChange={(denoise) => props.onChange(denoise ? "Noise reduction on" : "Noise reduction off", { ...audio, denoise })}
      />
      <SwitchRow
        label="Even out loudness"
        hint="Brings the whole export to the level online video is played at (−16 LUFS), without clipping."
        checked={audio.normalize}
        testId="switch-normalize"
        onChange={(normalize) => props.onChange(normalize ? "Even loudness on" : "Even loudness off", { ...audio, normalize })}
      />
      <p className="text-xs text-muted-foreground">
        Sound cleanup is applied when you export. The preview plays the original sound.
      </p>
      {props.children}
    </div>
  );
}
