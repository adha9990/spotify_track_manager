import type { Track } from "@stm/shared";

export type LyricsState = "pending" | "indexed" | "missing" | "unavailable";
export type FinishedLyricsState = Exclude<LyricsState, "pending">;

export interface LyricsHit {
  trackId: string;
  snippet: string;
}

export interface LyricsIndex {
  states(tracks: readonly Track[]): Map<string, LyricsState>;
  ensure(track: Track, signal?: AbortSignal): Promise<FinishedLyricsState>;
  search(tracks: readonly Track[], query: string): LyricsHit[];
  retryAfterMs?(): number;
}
