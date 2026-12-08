import type { SongSearchProgress, Track } from "@stm/shared";
import type { LyricsIndex } from "../ports/lyrics-index";

type LoadTracks = (source: string, refresh: boolean) => Promise<Track[]>;

interface Selection {
  tracks: Track[];
  todo: Track[];
  cursor: number;
  counts: Omit<SongSearchProgress, "running">;
  controller: AbortController;
  leaseUntil: number;
  loadedAt: number;
  started: boolean;
}

const parallelRequests = 3;
const pollLeaseMs = 20_000;
const membershipTtlMs = 5 * 60_000;
const maxSelections = 8;

export function createTextSearch(index: LyricsIndex, loadTracks: LoadTracks) {
  const selections = new Map<string, Selection>();
  const loading = new Map<string, Promise<Selection>>();
  const listings = new Map<string, { tracks: Track[]; receivedAt: number }>();
  const work = new Set<Promise<void>>();
  let closed = false;

  function invalidate(source: string) {
    selections.get(source)?.controller.abort();
    selections.delete(source);
    loading.delete(source);
    listings.delete(source);
  }

  // The table and the lyric index use the same authenticated Spotify page.
  // Hand it off once so opening a large playlist doesn't fetch all its pages twice.
  function observeListing(source: string, tracks: Track[]) {
    if (closed) return;
    listings.delete(source);
    if (listings.size >= maxSelections) listings.delete(listings.keys().next().value!);
    listings.set(source, { tracks, receivedAt: Date.now() });
  }

  function takeListing(source: string) {
    const listing = listings.get(source);
    listings.delete(source);
    if (listing && Date.now() - listing.receivedAt < membershipTtlMs) return listing.tracks;
  }

  function snapshot(tracks: Track[]): Selection {
    const unique = [...new Map(tracks.map(track => [track.id, track])).values()];
    const states = index.states(unique);
    const counts = { totalTracks: unique.length, indexedTracks: 0, missingTracks: 0, unavailableTracks: 0, pendingTracks: 0 };
    const todo: Track[] = [];
    for (const track of unique) {
      switch (states.get(track.id)) {
        case "indexed": counts.indexedTracks++; break;
        case "missing": counts.missingTracks++; break;
        case "unavailable": counts.unavailableTracks++; break;
        default: counts.pendingTracks++; todo.push(track);
      }
    }
    return { tracks: unique, todo, cursor: 0, counts, controller: new AbortController(), leaseUntil: 0,
      loadedAt: Date.now(), started: false };
  }

  function install(source: string, tracks: Track[], resume: boolean) {
    const ready = snapshot(tracks);
    ready.started = resume;
    if (selections.size >= maxSelections) invalidate(selections.keys().next().value!);
    selections.set(source, ready);
    return ready;
  }

  async function selection(source: string, refresh = false): Promise<Selection> {
    if (closed) throw new Error("搜尋工作階段已結束。");
    const existing = loading.get(source);
    if (existing) return existing;
    const current = selections.get(source);
    const resume = current?.started ?? false;
    const listed = takeListing(source);
    if (listed) {
      invalidate(source);
      return install(source, listed, resume);
    }
    if (current && !refresh && Date.now() - current.loadedAt < membershipTtlMs) {
      // Retain the most recently viewed sources when the user has many tabs open.
      selections.delete(source);
      selections.set(source, current);
      return current;
    }
    if (loading.size >= maxSelections) {
      throw Object.assign(new Error("正在讀取多個歌曲來源，請稍後重試。"), { statusCode: 429 });
    }
    invalidate(source);
    const request = loadTracks(source, refresh || !!current).then(tracks => {
      if (closed || loading.get(source) !== request) {
        throw Object.assign(new Error("來源已變更，請重試。"), { statusCode: 409 });
      }
      return install(source, takeListing(source) ?? tracks, resume);
    }).finally(() => { if (loading.get(source) === request) loading.delete(source); });
    loading.set(source, request);
    return request;
  }

  async function ensureOne(scope: Selection, track: Track) {
    const signal = scope.controller.signal;
    try {
      const result = await index.ensure(track, signal);
      if (signal.aborted) return;
      if (result === "indexed") scope.counts.indexedTracks++;
      else if (result === "missing") scope.counts.missingTracks++;
      else scope.counts.unavailableTracks++;
    } catch {
      if (signal.aborted) return;
      scope.counts.unavailableTracks++;
    }
    scope.counts.pendingTracks--;
  }

  function pump() {
    while (!closed && work.size < parallelRequests) {
      if ((index.retryAfterMs?.() ?? 0) > 0) break;
      const now = Date.now();
      const scope = [...selections.values()].find(s => s.started && s.leaseUntil > now && s.cursor < s.todo.length);
      if (!scope) break;
      const task = ensureOne(scope, scope.todo[scope.cursor++]!).finally(() => { work.delete(task); pump(); });
      work.add(task);
    }
  }

  function touch(scope: Selection): SongSearchProgress {
    scope.leaseUntil = Date.now() + pollLeaseMs;
    pump();
    return { ...scope.counts, running: scope.started && scope.counts.pendingTracks > 0 };
  }

  async function start(source: string, refresh = false) {
    const scope = await selection(source, refresh);
    scope.started = true;
    return touch(scope);
  }

  return {
    start,
    async members(source: string) { return (await selection(source)).tracks; },
    // A still-open tab can outlive a membership invalidation or cache eviction.
    progress: (source: string) => start(source),
    async search(source: string, q: string) {
      const scope = await selection(source);
      touch(scope);
      return { results: index.search(scope.tracks, q) };
    },
    invalidate,
    observeListing,
    async close() {
      closed = true;
      for (const scope of selections.values()) scope.controller.abort();
      selections.clear();
      loading.clear();
      listings.clear();
      await Promise.allSettled(work);
    },
  };
}
export type TextSearch = ReturnType<typeof createTextSearch>;
