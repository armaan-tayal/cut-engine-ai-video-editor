import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ChevronDown, ChevronUp, Search } from "lucide-react";
import { spokenWords, wordMiddle, type IndexStatus, type Word } from "@shared/schema";
import { readAudio, selectionCut } from "@shared/plan";
import { speakerOfWords, type SpeakersData } from "@shared/speakers";
import { durationOf, locate, sourceRangesToTimeline, sourceToTimeline, type Clip, type Range } from "@shared/timeline";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { IconButton } from "@/components/icon-button";
import { formatTime, type Store } from "@/lib/editor";
import { cn } from "@/lib/utils";

/** A pause this long starts a new paragraph. */
const PARAGRAPH_GAP_MS = 1500;
const plain = (text: string) => text.toLowerCase().replace(/[\s.,!?;:"“”()\[\]…-]/g, "");

type Selection = { anchor: number; focus: number };
/** `speaker` is set on the first paragraph of each turn, when several voices were told apart. */
type Paragraph = { from: number; to: number; speaker?: number };

function splitParagraphs(words: readonly Word[], speakers: Uint8Array | null): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  let from = 0;
  for (let i = 1; i <= words.length; i++) {
    const length = i - from;
    const sentenceEnd = /[.?!]$/.test(words[i - 1].t);
    const turn = !!speakers && i < words.length && speakers[i] !== speakers[i - 1];
    if (i === words.length || turn || words[i].s - words[i - 1].e > PARAGRAPH_GAP_MS || (length >= 60 && sentenceEnd) || length >= 140) {
      const starts = speakers && (from === 0 || speakers[from] !== speakers[from - 1]);
      paragraphs.push({ from, to: i, ...(starts && { speaker: speakers[from] }) });
      from = i;
    }
  }
  return paragraphs;
}

/** One flag per word: 1 if its middle is still on the timeline. */
function keptWords(words: readonly Word[], clips: readonly Clip[]) {
  const spans = [...clips].sort((a, b) => a.startMs - b.startMs);
  const kept = new Uint8Array(words.length);
  let span = 0;
  spokenWords(words).forEach((word, i) => {
    const middle = wordMiddle(word);
    while (span < spans.length && spans[span].endMs <= middle) span++;
    // Clips can overlap after a trim, so look ahead past the first candidate.
    for (let k = span; k < spans.length && spans[k].startMs <= middle; k++)
      if (middle < spans[k].endMs) {
        kept[i] = 1;
        break;
      }
  });
  return kept;
}

const ParagraphView = memo(function ParagraphView(props: {
  words: readonly Word[];
  from: number;
  /** "1" or "0" per word of this paragraph. */
  kept: string;
  /** Selected words, as indexes into `words`; -1 when none are in this paragraph. */
  selectedFrom: number;
  selectedTo: number;
  /** Set when a new speaker starts here. */
  speaker?: number;
}) {
  return (
    <p className={cn("py-1.5 leading-7 [contain-intrinsic-size:auto_6rem] [content-visibility:auto]", props.speaker && props.from > 0 && "mt-1.5 border-t pt-2.5")}>
      {props.speaker && (
        <button
          type="button"
          data-turn={props.from}
          title="Select everything this speaker says here"
          className="-ml-1 flex items-center rounded-sm px-1 text-xs font-medium leading-5 text-muted-foreground outline-none hover:bg-foreground/10 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring max-md:min-h-11"
          data-testid={`button-speaker-${props.from}`}
        >
          Speaker {props.speaker}
        </button>
      )}
      <span className="mr-2 font-mono text-xs tabular-nums text-muted-foreground">{formatTime(props.words[props.from].s)}</span>
      {Array.from(props.kept, (flag, k) => {
        const i = props.from + k;
        return (
          <span
            key={i}
            data-w={i}
            className={cn(
              "cursor-pointer rounded-sm py-0.5 hover:bg-foreground/10 data-[now]:bg-foreground/20",
              flag === "0" && "text-muted-foreground line-through decoration-destructive",
              i >= props.selectedFrom && i <= props.selectedTo && "bg-primary/35 hover:bg-primary/35 data-[now]:bg-primary/50",
            )}
          >
            {props.words[i].t}{" "}
          </span>
        );
      })}
    </p>
  );
});

export function TranscriptPanel(props: {
  words: readonly Word[];
  status: IndexStatus;
  /** Who says what, once the voices have been compared. */
  speakers: SpeakersData | undefined;
  speakersStatus: IndexStatus;
  hasAudio: boolean;
  clips: readonly Clip[];
  /** The loudness curve of the source, so that a deletion starts and ends in the pauses around the words. */
  levels: Uint8Array | null;
  bucketMs: number;
  sourceDurationMs: number;
  playhead: Store<number>;
  onSeek(timelineMs: number): void;
  /** Cut a span of the source (the words it covers are quoted in `label`). */
  onDelete(source: Range, label: string): void;
}) {
  const { words, status, clips, playhead } = props;
  const scrollerRef = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  const moved = useRef(false);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [query, setQuery] = useState("");
  const [match, setMatch] = useState(-1);

  const speakerOf = useMemo(() => speakerOfWords(props.speakers, words.length), [props.speakers, words.length]);
  const paragraphs = useMemo(() => splitParagraphs(words, speakerOf), [words, speakerOf]);
  const kept = useMemo(() => keptWords(words, clips), [words, clips]);
  const first = selection ? Math.min(selection.anchor, selection.focus) : -1;
  const last = selection ? Math.max(selection.anchor, selection.focus) : -1;
  let selectedKept = 0;
  for (let i = Math.max(first, 0); i <= last && i < words.length; i++) selectedKept += kept[i];
  // What deleting the selection takes out: the words, with both edges moved into the
  // pause (or the quietest moment) between them and the words that stay.
  const audio = useMemo(() => readAudio(props.levels, props.bucketMs, props.sourceDurationMs), [props.levels, props.bucketMs, props.sourceDurationMs]);
  const selectedCut = useMemo(
    () => (first >= 0 && last < words.length ? selectionCut(words, audio, first, last) : null),
    [words, audio, first, last],
  );
  const selectedMs = selectedCut ? durationOf(sourceRangesToTimeline(clips, [selectedCut])) : 0;

  const wordElement = (index: number) => scrollerRef.current?.querySelector<HTMLElement>(`[data-w="${index}"]`);
  const reveal = (index: number) => {
    const scroller = scrollerRef.current;
    const element = wordElement(index);
    if (!scroller || !element) return;
    const top = element.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    if (top < 8 || top > scroller.clientHeight - 40) scroller.scrollTop += top - scroller.clientHeight / 3;
  };
  const seekToWord = (index: number) => {
    const at = sourceToTimeline(clips, words[index].s);
    if (at !== null) props.onSeek(at);
  };

  // The word being spoken is marked straight in the page, because the
  // playhead moves every frame and the transcript can be thousands of words.
  const latest = useRef({ words, clips });
  latest.current = { words, clips };
  const nowRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    const mark = () => {
      const { words, clips } = latest.current;
      const sourceMs = locate(clips, playhead.get()).sourceMs;
      let low = 0;
      let high = words.length - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (words[middle].s <= sourceMs) low = middle;
        else high = middle - 1;
      }
      const spoken = words.length && words[low].s <= sourceMs && sourceMs < words[low].e + 400 ? low : -1;
      const element = spoken >= 0 ? (wordElement(spoken) ?? null) : null;
      if (element === nowRef.current) return;
      nowRef.current?.removeAttribute("data-now");
      element?.setAttribute("data-now", "");
      nowRef.current = element;
      // Follow playback, unless the reader is busy in the panel.
      if (element && !dragging.current && !scrollerRef.current?.matches(":hover, :focus-within")) reveal(spoken);
    };
    mark();
    return playhead.subscribe(mark);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playhead, words, clips]);

  const matches = useMemo(() => {
    const tokens = query.split(/\s+/).map(plain).filter(Boolean);
    if (!tokens.length) return [];
    const normal = words.map((word) => plain(word.t));
    const found: number[] = [];
    for (let i = 0; i + tokens.length <= normal.length; i++)
      if (tokens.every((token, k) => (k === tokens.length - 1 ? normal[i + k].startsWith(token) : normal[i + k] === token)))
        found.push(i);
    return found;
  }, [words, query]);
  const tokenCount = query.split(/\s+/).map(plain).filter(Boolean).length;
  const goToMatch = (step: number) => {
    if (!matches.length) return;
    const next = (Math.max(match, step > 0 ? -1 : 0) + step + matches.length) % matches.length;
    setMatch(next);
    setSelection({ anchor: matches[next], focus: matches[next] + tokenCount - 1 });
    seekToWord(matches[next]);
    reveal(matches[next]);
  };

  const wordAt = (event: { target: EventTarget }) => {
    const element = (event.target as HTMLElement).closest<HTMLElement>("[data-w]");
    return element ? Number(element.dataset.w) : -1;
  };
  const onPointerDown = (event: PointerEvent) => {
    const index = wordAt(event);
    if (index < 0 || event.button !== 0) return;
    moved.current = false;
    // With a mouse, Shift extends. On a touch screen a second tap extends.
    const extend = selection && (event.shiftKey || (event.pointerType !== "mouse" && (index < first || index > last)));
    if (extend) {
      moved.current = true;
      setSelection({ anchor: selection.anchor, focus: index });
    } else {
      dragging.current = event.pointerType === "mouse";
      setSelection({ anchor: index, focus: index });
    }
  };
  const onPointerMove = (event: PointerEvent) => {
    const index = wordAt(event);
    if (!dragging.current || index < 0 || !selection || index === selection.focus) return;
    moved.current = true;
    setSelection({ anchor: selection.anchor, focus: index });
  };
  const onPointerUp = (event: PointerEvent) => {
    const index = wordAt(event);
    dragging.current = false;
    if (!moved.current && index >= 0) seekToWord(index);
  };

  /** A click on a speaker's name selects that speaker's whole turn. */
  const selectTurn = (event: { target: EventTarget }) => {
    const button = (event.target as HTMLElement).closest<HTMLElement>("[data-turn]");
    if (!button) return;
    const from = Number(button.dataset.turn);
    const next = paragraphs.find((paragraph) => paragraph.from > from && paragraph.speaker);
    setSelection({ anchor: from, focus: (next ? next.from : words.length) - 1 });
  };

  const deleteSelection = () => {
    if (!selection || !selectedKept || !selectedCut) return;
    const text = words.slice(first, last + 1).map((word) => word.t).join(" ");
    const quote = text.length > 60 ? `${text.slice(0, 40).trimEnd()} … ${text.slice(-15).trimStart()}` : text;
    props.onDelete(selectedCut, `Deleted ${selectedKept} ${selectedKept === 1 ? "word" : "words"}: “${quote}”`);
    setSelection(null);
  };

  const onKeyDown = (event: KeyboardEvent) => {
    if (!words.length || event.ctrlKey || event.metaKey || event.altKey) return;
    // Enter and Space on a speaker's name press that button.
    if ((event.key === "Enter" || event.key === " ") && (event.target as HTMLElement).closest("[data-turn]")) return;
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step) {
      const from = selection ? selection.focus : Number(nowRef.current?.dataset.w ?? (step > 0 ? -1 : 1));
      const focus = Math.min(Math.max(from + step, 0), words.length - 1);
      setSelection({ anchor: event.shiftKey && selection ? selection.anchor : focus, focus });
      reveal(focus);
    } else if (event.key === "Enter" && selection) seekToWord(first);
    else if ((event.key === "Delete" || event.key === "Backspace") && selection) deleteSelection();
    else if (event.key === "Escape" && selection) setSelection(null);
    else return;
    event.preventDefault();
  };

  const working = status.status === "pending" || status.status === "running";
  const percent = Math.round(status.progress * 100);
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="panel-transcript">
      {working && (
        <div className="space-y-1.5 border-b px-3 py-2 text-sm" aria-live="polite" data-testid="status-transcript">
          <p>
            {status.note ?? (status.status === "pending" ? "Waiting to transcribe" : "Preparing to transcribe")}
            {status.status === "running" && percent > 0 && ` · ${percent}%`}
          </p>
          <Progress className={cn("h-1", !percent && "animate-pulse")} value={percent || 100} />
        </div>
      )}
      {!working && words.length > 0 && props.speakersStatus.status !== "ready" && props.speakersStatus.status !== "skipped" && (
        <p className="border-b px-3 py-1.5 text-xs text-muted-foreground" aria-live="polite" data-testid="status-speakers">
          {props.speakersStatus.status === "failed"
            ? "The voices could not be compared, so there are no speaker labels."
            : `${props.speakersStatus.note ?? "Waiting to tell the voices apart"}${props.speakersStatus.progress > 0 ? ` · ${Math.round(props.speakersStatus.progress * 100)}%` : ""}`}
        </p>
      )}
      {words.length > 0 && (
        <form
          className="flex items-center gap-1 border-b px-3 py-2"
          role="search"
          onSubmit={(event) => {
            event.preventDefault();
            goToMatch(1);
          }}
        >
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
            <Input
              type="search"
              aria-label="Search the transcript"
              placeholder="Search words"
              className="pl-8 max-md:h-11"
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
                setMatch(-1);
              }}
              data-testid="input-transcript-search"
            />
          </div>
          {query.trim() && (
            <>
              <p className="shrink-0 px-1 font-mono text-xs tabular-nums text-muted-foreground" aria-live="polite" data-testid="text-match-count">
                {match >= 0 && matches.length ? `${match + 1}/${matches.length}` : `${matches.length} found`}
              </p>
              <IconButton type="button" label="Previous match" disabled={!matches.length} onClick={() => goToMatch(-1)} data-testid="button-match-prev">
                <ChevronUp />
              </IconButton>
              <IconButton type="button" label="Next match (Enter)" disabled={!matches.length} onClick={() => goToMatch(1)} data-testid="button-match-next">
                <ChevronDown />
              </IconButton>
            </>
          )}
        </form>
      )}
      <div
        ref={scrollerRef}
        tabIndex={words.length ? 0 : undefined}
        role="group"
        aria-label="Transcript. Arrow keys move between words, Shift extends the selection, Enter plays from the word, Delete cuts the selection."
        data-transcript
        className="min-h-0 flex-1 select-none overflow-y-auto px-3 py-1 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-lg:max-h-96"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => (dragging.current = false)}
        onClick={selectTurn}
        onKeyDown={onKeyDown}
        data-testid="transcript-words"
      >
        {paragraphs.map(({ from, to, speaker }) => {
          let flags = "";
          for (let i = from; i < to; i++) flags += kept[i];
          const touched = last >= from && first < to;
          return (
            <ParagraphView key={from} words={words} from={from} kept={flags} selectedFrom={touched ? first : -1} selectedTo={touched ? last : -1} speaker={speaker} />
          );
        })}
        {!words.length && !working && (
          <p className="py-2 text-muted-foreground" data-testid="text-transcript-empty">
            {status.status === "failed"
              ? `The transcript could not be made (${status.error ?? "unknown error"}). Timeline editing, silences and export still work.`
              : props.hasAudio
                ? "No speech was found in this video."
                : "This video has no audio track, so there is no transcript."}
          </p>
        )}
        {!words.length && working && (
          <div className="space-y-2 py-2" aria-busy="true">
            {[0, 1, 2, 3].map((i) => <div key={i} className="h-4 animate-pulse rounded bg-muted" style={{ width: `${90 - i * 12}%` }} />)}
          </div>
        )}
      </div>
      {words.length > 0 && (
        <div className="flex min-h-12 flex-wrap items-center gap-2 border-t px-3 py-2 text-sm" aria-live="polite">
          {selection ? (
            <>
              <Button size="sm" className="max-md:min-h-11" disabled={!selectedKept} onClick={deleteSelection} data-testid="button-delete-words">
                {selectedKept ? `Delete ${selectedKept} ${selectedKept === 1 ? "word" : "words"}` : "Already cut"}
              </Button>
              <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setSelection(null)} data-testid="button-clear-words">
                Clear
              </Button>
              <p className="ml-auto font-mono text-xs tabular-nums text-muted-foreground" data-testid="text-selection-length">
                {formatTime(selectedMs)}
              </p>
            </>
          ) : (
            <p className="text-xs text-muted-foreground">
              <span className="[@media(pointer:coarse)]:hidden">
                Click a word to jump to it. Drag or Shift-click to select words, then delete them like text.
                {speakerOf && " Click a speaker's name to select that whole turn."}
              </span>
              <span className="hidden [@media(pointer:coarse)]:inline">
                Tap a word to jump to it. Tap a second word to select everything in between, then delete it like text.
                {speakerOf && " Tap a speaker's name to select that whole turn."}
              </span>
            </p>
          )}
        </div>
      )}
    </div>
  );
}
