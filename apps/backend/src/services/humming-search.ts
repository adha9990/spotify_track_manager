import type { HummingSearchResponse, PlaylistContents, Track } from "@stm/shared";
import type { MelodyCatalog, MelodyEngine, MelodyReference } from "../ports/humming";

export interface HummingFilters {
  artist?: string;
  language?: "zh" | "en";
}

function normalizeArtist(text: string) {
  return text.normalize("NFKC").trim().toLowerCase();
}

export function createHummingSearch(catalog: MelodyCatalog, engine: MelodyEngine) {
  function prepare({ entries }: PlaylistContents) {
    const unique = new Map<string, { track: Track; positions: number[] }>();
    for (const { track, position } of entries) {
      const existing = unique.get(track.id);
      if (existing) existing.positions.push(position);
      else unique.set(track.id, { track, positions: [position] });
    }
    const descriptions = catalog.identify([...unique.values()].map(({ track }) => track));
    const covered = [...unique.values()].flatMap((item) => {
      const description = descriptions.get(item.track.id);
      return description ? [{ ...item, description }] : [];
    });
    return { totalTracks: unique.size, coveredTracks: covered.length, covered };
  }

  return {
    coverage(playlist: PlaylistContents) {
      const { totalTracks, coveredTracks } = prepare(playlist);
      return { totalTracks, coveredTracks };
    },
    async search(playlist: PlaylistContents, samples: Int16Array, filters: HummingFilters, signal?: AbortSignal): Promise<HummingSearchResponse> {
      signal?.throwIfAborted();
      const { totalTracks, coveredTracks, covered } = prepare(playlist);
      const artist = normalizeArtist(filters.artist ?? "");
      const byArtist = artist
        ? covered.filter(({ track }) => track.artists.some((name) => normalizeArtist(name).includes(artist)))
        : covered;
      const candidates = filters.language
        ? byArtist.filter(({ description }) => description.language === filters.language)
        : byArtist;
      const unknownLanguageTracks = filters.language
        ? byArtist.filter(({ description }) => description.language === "unknown").length
        : 0;
      const summary = { totalTracks, coveredTracks, eligibleTracks: 0, unavailableTracks: 0, unknownLanguageTracks };
      if (!candidates.length) return { ...summary, results: [] };
      const { references, unavailableTrackIds } = await catalog.lookup(candidates.map(({ track }) => track), signal);
      signal?.throwIfAborted();
      const eligible = candidates.flatMap((item) => {
        const melody = references.get(item.track.id);
        if (melody) return [{ ...item, melody }];
        if (unavailableTrackIds.has(item.track.id)) summary.unavailableTracks++;
        else summary.coveredTracks--; // The score was readable but has no usable melody.
        return [];
      });
      summary.eligibleTracks = eligible.length;
      if (!eligible.length) {
        if (summary.unavailableTracks) throw new Error("No eligible melody reference could be loaded");
        return { ...summary, results: [] };
      }

      // Different releases can reference the same transcription. Score it once,
      // then restore the actual Spotify tracks and positions in this playlist.
      const distinct = new Map<string, MelodyReference>();
      const byKey = new Map<string, typeof eligible>();
      for (const item of eligible) {
        const key = item.melody.key;
        distinct.set(key, item.melody);
        const releases = byKey.get(key);
        if (releases) releases.push(item);
        else byKey.set(key, [item]);
      }
      const ranked = await engine.search(samples, [...distinct.values()], signal);
      signal?.throwIfAborted();
      const results = ranked.flatMap(({ key, offsetSeconds, score }) =>
        (byKey.get(key) ?? []).map(({ track, positions, melody }) => ({
          track, positions, language: melody.language, offsetSeconds, score,
        }))).slice(0, 5);
      return { ...summary, results };
    },
  };
}
export type HummingSearch = ReturnType<typeof createHummingSearch>;
