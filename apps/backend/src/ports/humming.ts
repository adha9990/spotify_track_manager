import type { HummingLanguage, HummingModelStatus, Track } from "@stm/shared";

export interface HummingModelInstaller {
  status(): Promise<HummingModelStatus>;
  install(): Promise<HummingModelStatus>;
}

export interface MelodySong {
  key: string;
  notes: readonly (readonly [startSeconds: number, endSeconds: number, midiPitch: number])[];
}

export interface MelodyReference extends MelodySong {
  language: HummingLanguage;
}

export interface MelodyCatalog {
  identify(tracks: readonly Track[]): Map<string, { key: string; language: HummingLanguage }>;
  lookup(tracks: readonly Track[], signal?: AbortSignal): Promise<{
    references: Map<string, MelodyReference>;
    unavailableTrackIds: Set<string>;
  }>;
}

export interface MelodyEngine {
  search(samples: Int16Array, songs: readonly MelodySong[], signal?: AbortSignal): Promise<{
    key: string;
    offsetSeconds: number;
    score: number;
  }[]>;
}
