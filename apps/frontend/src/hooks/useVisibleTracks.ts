import type { SemanticSearchMode, SongSemanticSearchResponse, Track } from "@stm/shared";
import fuzzysort from "fuzzysort";
import { useMemo } from "react";
import { useUi, type SortDir, type SortKey } from "../store/ui";

type Prepared = ReturnType<typeof fuzzysort.prepare>;

// A "prepared" track caches the joined artist string and fuzzysort's pre-indexed
// targets so search over 1700+ rows stays instant on every keystroke.
export interface PreparedTrack {
  track: Track;
  artist: string;
  _name: Prepared;
  _artist: Prepared;
  _album: Prepared;
}

const KEYS: (keyof PreparedTrack)[] = ["_name", "_artist", "_album"];

export function prepareTracks(tracks: Track[]): PreparedTrack[] {
  return tracks.map((track) => {
    const artist = track.artists.join(", ");
    return {
      track,
      artist,
      _name: fuzzysort.prepare(track.name.normalize("NFKC")),
      _artist: fuzzysort.prepare(artist.normalize("NFKC")),
      _album: fuzzysort.prepare(track.album.normalize("NFKC")),
    };
  });
}

const collator = new Intl.Collator(["zh-Hant", "en"], { numeric: true, sensitivity: "base" });

function compare(a: Track, b: Track, key: SortKey): number {
  switch (key) {
    case "name":
      return collator.compare(a.name, b.name);
    case "artist":
      return collator.compare(a.artists[0] ?? "", b.artists[0] ?? "");
    case "popularity":
      return a.popularity - b.popularity;
    case "added":
      return (a.addedAt ?? "").localeCompare(b.addedAt ?? "");
  }
}

function sortTracks(tracks: Track[], key: SortKey, dir: SortDir): Track[] {
  const sign = dir === "asc" ? 1 : -1;
  // id is the final tie-break, so equal rows keep a deterministic order.
  return [...tracks].sort((a, b) => compare(a, b, key) * sign || a.id.localeCompare(b.id));
}

/** Combine each channel's rank without comparing distances from different models. */
function rankedMatches(prepared: PreparedTrack[], query: string, mode: SemanticSearchMode,
  lyrics: ReadonlyMap<string, string>, semantic: Partial<SongSemanticSearchResponse>) {
  const metadata = mode === "all" ? fuzzysort.go(query, prepared, { keys: KEYS }).map((r) => r.obj) : [];
  const needle = query.toLowerCase();
  const literalMetadata = metadata.filter((p) =>
    [p._name, p._artist, p._album].some((field) => field.target.toLowerCase().includes(needle)));
  const literalLyrics = mode === "music" ? new Map<string, string>() : lyrics;
  const lyricMeaning = new Map(mode !== "music" && semantic.lyrics?.installed
    ? semantic.lyrics.results.map(({ trackId, snippet }) => [trackId, snippet]) : []);
  const music = new Set(mode !== "lyrics" && semantic.music?.installed
    ? semantic.music.results.map(({ trackId }) => trackId) : []);
  const metaIds = new Set(metadata.map(({ track }) => track.id));
  const lexical = new Set([...literalMetadata.map(({ track }) => track.id), ...literalLyrics.keys(), ...metaIds]);
  const ranks = new Map<string, number>();
  for (const channel of [lexical, lyricMeaning.keys(), music]) {
    let rank = 0;
    for (const id of channel) {
      rank++;
      ranks.set(id, (ranks.get(id) ?? 0) + 1 / (60 + rank));
    }
  }
  // Stable tie breaks preserve the order returned by each installed model.
  const byId = new Map(prepared.map(({ track }) => [track.id, track]));
  const tracks: Track[] = [];
  const evidence = new Map<string, string>();
  for (const [id] of [...ranks].sort((left, right) => right[1] - left[1])) {
    const track = byId.get(id);
    if (!track) continue;
    tracks.push(track);
    const literal = literalLyrics.get(id);
    const meaning = lyricMeaning.get(id);
    const labels: string[] = [];
    if (metaIds.has(id)) labels.push("歌曲資料");
    if (music.has(id)) labels.push("歌曲聲音");
    if (literal) labels.push("歌詞", literal);
    if (meaning && literal === meaning) labels.push("歌詞意涵相近");
    else if (meaning) labels.push("歌詞意涵", meaning);
    evidence.set(id, labels.join(" · "));
  }
  return { tracks, evidence };
}

export function useVisibleTracks(prepared: PreparedTrack[], lyrics: ReadonlyMap<string, string>,
  semantic: Partial<SongSemanticSearchResponse>, mode: SemanticSearchMode) {
  const search = useUi((s) => s.search);
  const sortKey = useUi((s) => s.sortKey);
  const sortDir = useUi((s) => s.sortDir);

  return useMemo(() => {
    const query = search.normalize("NFKC").trim();
    if (!query) return { tracks: sortTracks(prepared.map((p) => p.track), sortKey, sortDir), evidence: new Map<string, string>() };
    return rankedMatches(prepared, query, mode, lyrics, semantic);
  }, [prepared, search, sortKey, sortDir, lyrics, semantic, mode]);
}
