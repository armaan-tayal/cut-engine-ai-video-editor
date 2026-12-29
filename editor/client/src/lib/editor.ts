import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { clipOffsets, locate, type Clip } from "@shared/timeline";

/** A value that changes every frame, read without re-rendering the whole app. */
export type Store<T> = { get(): T; set(value: T): void; subscribe(listener: () => void): () => void };
export function createStore<T>(value: T): Store<T> {
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set(next) {
      if (next === value) return;
      value = next;
      listeners.forEach((listener) => listener());
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
export const useStore = <T,>(store: Store<T>) => useSyncExternalStore(store.subscribe, store.get);

/** 83450 -> "01:23.4", with hours only when needed. */
export function formatTime(ms: number) {
  const tenths = Math.floor(Math.max(0, ms) / 100);
  const pad = (n: number) => String(n).padStart(2, "0");
  const short = `${pad(Math.floor(tenths / 600) % 60)}:${pad(Math.floor(tenths / 10) % 60)}.${tenths % 10}`;
  const hours = Math.floor(tenths / 36000);
  return hours ? `${hours}:${short}` : short;
}

/** 1536000 -> "1.5 MB". */
export function formatBytes(bytes: number) {
  const units = ["bytes", "KB", "MB", "GB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit && value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** "5 minutes ago", "yesterday". */
export function timeAgo(timestamp: number) {
  const seconds = Math.round((timestamp - Date.now()) / 1000);
  const format = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
  if (Math.abs(seconds) < 60) return "just now";
  if (Math.abs(seconds) < 3600) return format.format(Math.round(seconds / 60), "minute");
  if (Math.abs(seconds) < 86400) return format.format(Math.round(seconds / 3600), "hour");
  return format.format(Math.round(seconds / 86400), "day");
}

export function decodeLevels(base64?: string) {
  if (!base64) return null;
  const binary = atob(base64);
  const levels = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) levels[i] = binary.charCodeAt(i);
  return levels;
}

/** Server error bodies look like `422: {"message":"..."}`. */
export function errorMessage(error: unknown, fallback: string) {
  try {
    const text = String((error as Error).message);
    return JSON.parse(text.slice(text.indexOf(":") + 1)).message || fallback;
  } catch {
    return fallback;
  }
}

/**
 * Plays the edited timeline through one <video> element: when the source
 * reaches the end of a clip it jumps to the start of the next one. The file
 * itself is never changed.
 */
export function usePlayer(clips: readonly Clip[]) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const playhead = useRef(createStore(0)).current;
  const clipsRef = useRef(clips);
  const indexRef = useRef(0);
  const [playing, setPlaying] = useState(false);

  const seek = useCallback(
    (timelineMs: number) => {
      const all = clipsRef.current;
      const total = clipOffsets(all)[all.length];
      const target = Math.min(Math.max(timelineMs, 0), total);
      const { index, sourceMs } = locate(all, target);
      indexRef.current = index;
      playhead.set(target);
      const video = videoRef.current;
      if (video && Math.abs(video.currentTime * 1000 - sourceMs) > 5) video.currentTime = sourceMs / 1000;
    },
    [playhead],
  );

  // After an edit, keep the playhead at the same timeline time.
  useEffect(() => {
    clipsRef.current = clips;
    seek(playhead.get());
  }, [clips, seek, playhead]);

  /** Move on to the next clip. Returns false at the end of the timeline. */
  const advance = useCallback(() => {
    const video = videoRef.current!;
    const all = clipsRef.current;
    const next = all[indexRef.current + 1];
    const offsets = clipOffsets(all);
    if (!next) {
      video.pause();
      playhead.set(offsets[all.length]);
      return false;
    }
    indexRef.current++;
    playhead.set(offsets[indexRef.current]);
    if (Math.abs(next.startMs - video.currentTime * 1000) > 30) video.currentTime = next.startMs / 1000;
    if (video.paused) void video.play().catch(() => {});
    return true;
  }, [playhead]);

  useEffect(() => {
    if (!playing) return;
    let frame = 0;
    const tick = () => {
      const video = videoRef.current;
      // Paused: stop here, so an edit made right after pausing cannot restart playback.
      if (!video || video.paused) return;
      const all = clipsRef.current;
      const index = Math.min(indexRef.current, all.length - 1);
      const clip = all[index];
      if (!video.seeking) {
        const sourceMs = video.currentTime * 1000;
        if (sourceMs >= clip.endMs - 8) {
          if (!advance()) return;
        } else if (sourceMs >= clip.startMs - 50) {
          playhead.set(clipOffsets(all)[index] + Math.max(0, sourceMs - clip.startMs));
        }
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, playhead, advance]);

  const toggle = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!video.paused) return video.pause();
    const all = clipsRef.current;
    if (playhead.get() >= clipOffsets(all)[all.length] - 30) seek(0);
    void video.play().catch(() => {});
  }, [playhead, seek]);

  return {
    videoRef,
    playhead,
    playing,
    seek,
    toggle,
    videoEvents: {
      onPlay: () => setPlaying(true),
      onPause: () => setPlaying(false),
      // The file ended but the timeline may continue with an earlier part.
      onEnded: () => void advance(),
    },
  };
}
