import { prepareSongIndex, type IndexCoverage } from "./song-vector-index";
import { loadClapAudio } from "./clap-audio";
import { compareSongs, groupSimilarPairs, type IndexedSong, type SimilarGroup, type SimilarPair, type SongEntry } from "./similar-tracks";

export type SimilarityCommand =
  | { kind: "index"; entries: SongEntry[] }
  | { kind: "audio" | "cancel-audio" }
  | { kind: "query"; threshold: number };

export type SimilarityResponse =
  | { kind: "indexed"; coverage: IndexCoverage }
  | { kind: "coverage"; coverage: IndexCoverage }
  | { kind: "results"; threshold: number; groups: SimilarGroup[] }
  | { kind: "error"; stage: "index" | "query" };

let songs: IndexedSong[] = [];
let matches: { threshold: number; pairs: SimilarPair[] } | undefined;
let coverage: IndexCoverage | undefined;
let audioRequest: AbortController | undefined;
let generation = 0;
let publishedAudio = 0;

function respond(message: SimilarityResponse) {
  self.postMessage(message);
}

self.addEventListener("message", async ({ data }: MessageEvent<SimilarityCommand>) => {
  try {
    if (data.kind === "index") {
      const current = ++generation;
      audioRequest?.abort();
      audioRequest = undefined;
      coverage = undefined;
      const result = await prepareSongIndex(data.entries);
      if (generation !== current) return;
      songs = result.songs;
      matches = undefined;
      publishedAudio = 0;
      coverage = result.coverage;
      respond({ kind: "indexed", coverage });
    } else if (data.kind === "audio") {
      if (audioRequest || !coverage) return;
      const request = new AbortController();
      audioRequest = request;
      let lastRefresh = -Infinity;
      let timer: ReturnType<typeof setTimeout> | undefined;
      function publishIfChanged() {
        timer = undefined;
        if (request.signal.aborted || !coverage || publishedAudio === coverage.audio) return;
        publishedAudio = coverage.audio;
        matches = undefined;
        lastRefresh = performance.now();
        respond({ kind: "indexed", coverage });
      }
      try {
        await loadClapAudio(songs, coverage, request.signal, partial => {
          coverage = partial;
          respond({ kind: "coverage", coverage: partial });
          if (publishedAudio !== partial.audio && timer === undefined) {
            const remaining = lastRefresh + 3000 - performance.now();
            if (remaining <= 0) publishIfChanged();
            else timer = setTimeout(publishIfChanged, remaining);
          }
        });
        clearTimeout(timer);
        publishIfChanged();
      } catch (error) {
        if (!request.signal.aborted) throw error;
      } finally {
        clearTimeout(timer);
        if (audioRequest === request) audioRequest = undefined;
      }
    } else if (data.kind === "cancel-audio") {
      audioRequest?.abort();
      audioRequest = undefined;
    } else if (data.kind === "query") {
      if (!matches || data.threshold < matches.threshold) {
        matches = { threshold: data.threshold, pairs: compareSongs(songs, data.threshold) };
      }
      respond({ kind: "results", threshold: data.threshold, groups: groupSimilarPairs(matches.pairs, data.threshold) });
    }
  } catch {
    respond({ kind: "error", stage: data.kind === "query" ? "query" : "index" });
  }
});
