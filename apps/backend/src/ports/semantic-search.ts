import type { ClapAudioVectors, SemanticSearchMode, SongSemanticSearchResponse, Track } from "@stm/shared";
import type { HummingModelInstaller } from "./humming";

export interface LyricEncoder extends HummingModelInstaller {
  encode(texts: readonly string[]): Promise<Float32Array[]>;
}

export interface MusicSearch extends HummingModelInstaller {
  search(tracks: readonly Track[], q: string, signal?: AbortSignal): Promise<{
    coveredTracks: number;
    results: { trackId: string; score: number }[];
    pendingTracks?: number;
    error?: string;
  }>;
}

export type AudioVectorLookup = (ids: readonly string[], signal?: AbortSignal) => Promise<ClapAudioVectors>;

export interface SemanticLyrics {
  nextDocuments(tracks: readonly Track[], revision: string, limit: number): { id: number; body: string }[];
  savePassages(id: number, revision: string, texts: readonly string[], embeddings: readonly Float32Array[]): void;
  nearest(tracks: readonly Track[], revision: string, vector: Float32Array):
    Omit<SongSemanticSearchResponse["lyrics"], "installed">;
}

export interface SemanticSearch {
  search(tracks: readonly Track[], q: string, mode: SemanticSearchMode, signal?: AbortSignal): Promise<SongSemanticSearchResponse>;
  close(): Promise<void>;
}
