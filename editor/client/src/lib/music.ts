// The music bed in the preview: a second player kept in step with the
// timeline. The export mixes the music exactly; this is close enough to
// judge the level and hear the ducking while editing.
import { useEffect, useRef } from "react";
import { spokenWords, type AssetInfo, type Word } from "@shared/schema";
import { LEVEL_FLOOR_DB, locate, type Clip, type Music } from "@shared/timeline";
import type { Store } from "./editor";

/** How far the export lowers the music under speech, about. */
const DUCK_DB = -12;
const TARGET_LUFS = -16;
const PEAK_OVER_LOUDNESS_DB = 11;

/**
 * Rough loudness of the source's speech from its level track, gated the way
 * loudness meters are: silence does not count, nor anything 10 dB under the
 * average of the rest. The track holds peaks, and the peaks of speech sit
 * about 11 dB over its loudness (9 and 13 dB on the two test recordings).
 */
export function estimateLoudness(levels: Uint8Array | null) {
  if (!levels?.length) return TARGET_LUFS;
  const mean = (floorDb: number) => {
    let sum = 0;
    let count = 0;
    for (let i = 0; i < levels.length; i++) {
      const db = LEVEL_FLOOR_DB + (levels[i] / 255) * -LEVEL_FLOOR_DB;
      if (db <= floorDb) continue;
      sum += 10 ** (db / 10);
      count++;
    }
    return count ? 10 * Math.log10(sum / count) : -Infinity;
  };
  const gated = mean(mean(-70) - 10);
  return Number.isFinite(gated) ? gated - PEAK_OVER_LOUDNESS_DB : TARGET_LUFS;
}

/** Volume (0 to 1) at which the music player matches the export's mix, before ducking. */
export function previewVolume(asset: AssetInfo, music: Music, speechLufs: number | null) {
  const level = speechLufs === null ? TARGET_LUFS : speechLufs + music.volumeDb;
  return Math.min(1, 10 ** ((level - asset.loudnessLufs) / 20));
}

/** True while a word is being spoken at this source time (with a little room around it). */
export function speakingAt(words: readonly Word[], sourceMs: number) {
  let low = 0;
  let high = words.length - 1;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (words[middle].e + 100 < sourceMs) low = middle + 1;
    else high = middle;
  }
  const word = words[low];
  return !!word && sourceMs >= word.s - 100 && sourceMs <= word.e + 100;
}

/**
 * Plays `asset` through the returned <audio> ref whenever the timeline plays:
 * at the timeline's own time (the music runs on across cuts, as in the
 * export), repeating if it is shorter, lower while someone speaks.
 */
export function useMusicPreview(options: {
  asset: AssetInfo | null;
  music: Music;
  /** Loudness of the source's speech, or null for a video without sound. */
  speechLufs: number | null;
  words: readonly Word[];
  clips: readonly Clip[];
  playhead: Store<number>;
  playing: boolean;
}) {
  const ref = useRef<HTMLAudioElement>(null);
  const latest = useRef(options);
  latest.current = options;
  const spoken = useRef<Word[]>([]);
  useEffect(() => {
    spoken.current = spokenWords(options.words);
  }, [options.words]);

  const { asset, playing, playhead } = options;
  useEffect(() => {
    const audio = ref.current;
    if (!audio || !asset) return;
    if (!playing) return audio.pause();
    const length = asset.durationMs / 1000;
    let last = performance.now();
    let duck = 1;
    const follow = () => {
      const { music, speechLufs, clips } = latest.current;
      const want = (playhead.get() / 1000) % length;
      const off = Math.abs(audio.currentTime - want);
      // Out of step after a seek; a gap of nearly the whole length is only the music starting over.
      if (off > 0.25 && off < length - 0.25) audio.currentTime = want;
      const now = performance.now();
      const seconds = Math.min(0.25, (now - last) / 1000);
      last = now;
      const goal = music.duck && speechLufs !== null && speakingAt(spoken.current, locate(clips, playhead.get()).sourceMs) ? 10 ** (DUCK_DB / 20) : 1;
      // Down quickly when a word starts, back up slowly, as the export does.
      duck += (goal - duck) * (1 - Math.exp(-seconds / (goal < duck ? 0.03 : 0.7)));
      audio.volume = Math.max(0, Math.min(1, previewVolume(asset, music, speechLufs) * duck));
    };
    follow();
    void audio.play().catch(() => {});
    const stop = playhead.subscribe(follow);
    return () => {
      stop();
      audio.pause();
    };
  }, [asset, playing, playhead]);
  return ref;
}
