import type { SongSemanticSearchResponse, Track } from "@stm/shared";
import type { LyricEncoder, MusicSearch, SemanticLyrics, SemanticSearch } from "../ports/semantic-search";

// Encode contiguous passages so the best verse can surface a song even when the
// chorus expresses a different idea. A single unbroken lyric also gets split.
function passages(body: string): string[] {
  const pieces: string[] = [];
  let group = "";
  for (const raw of body.split(/\r?\n/u)) {
    const line = raw.trim();
    if (!line) continue;
    const points = Array.from(line);
    for (let i = 0; i < points.length; i += 140) {
      const part = points.slice(i, i + 140).join("");
      if (group && group.length + part.length > 140) { pieces.push(group); group = ""; }
      group = group ? group + " " + part : part;
    }
  }
  if (group) pieces.push(group);
  return [...new Set(pieces)];
}

const empty = () => ({ installed: false, coveredTracks: 0, results: [] });

export function createSemanticSearch(store: SemanticLyrics, encoder: LyricEncoder, revision: string, music: MusicSearch): SemanticSearch {
  const lifetime = new AbortController();
  const active = new Set<Promise<SongSemanticSearchResponse>>();
  let batch: Promise<void> | undefined;
  let cachedQuery: { text: string; vector: Promise<Float32Array> } | undefined;

  async function indexBatch(tracks: readonly Track[], signal: AbortSignal) {
    // Polls advance the index without holding the first search for an entire library.
    const documents = store.nextDocuments(tracks, revision, 2);
    for (const doc of documents) {
      signal.throwIfAborted();
      const parts = passages(doc.body);
      const vectors: Float32Array[] = [];
      for (let i = 0; i < parts.length; i += 8) {
        signal.throwIfAborted();
        vectors.push(...await encoder.encode(parts.slice(i, i + 8)));
      }
      signal.throwIfAborted();
      store.savePassages(doc.id, revision, parts, vectors);
    }
  }

  async function lyricHits(tracks: readonly Track[], q: string, signal: AbortSignal): Promise<SongSemanticSearchResponse["lyrics"]> {
    if ((await encoder.status()).state !== "installed") return empty();
    signal.throwIfAborted();
    // The current batch may be shared by different requests. Logout stops it,
    // while replacing one text query need not discard its completed passage vectors.
    batch ??= indexBatch(tracks, lifetime.signal).finally(() => { batch = undefined; });
    await batch;
    signal.throwIfAborted();
    if (cachedQuery?.text !== q) {
      const vector = encoder.encode([q]).then(([first]) => {
        if (!first) throw new Error("查詢文字無法編碼。");
        return first;
      });
      cachedQuery = { text: q, vector };
      void vector.catch(() => { if (cachedQuery?.vector === vector) cachedQuery = undefined; });
    }
    const query = await cachedQuery.vector;
    signal.throwIfAborted();
    return { installed: true, ...store.nearest(tracks, revision, query) };
  }

  async function soundHits(tracks: readonly Track[], q: string, signal: AbortSignal): Promise<SongSemanticSearchResponse["music"]> {
    if ((await music.status()).state !== "installed") return empty();
    signal.throwIfAborted();
    return { installed: true, ...await music.search(tracks, q, signal) };
  }

  return {
    search(tracks, q, mode, requestSignal) {
      const signal = requestSignal ? AbortSignal.any([lifetime.signal, requestSignal]) : lifetime.signal;
      const task = Promise.allSettled([
        mode === "music" ? Promise.resolve(empty()) : lyricHits(tracks, q, signal),
        mode === "lyrics" ? Promise.resolve(empty()) : soundHits(tracks, q, signal),
      ]).then(([lyrics, sound]) => {
        signal.throwIfAborted();
        return {
          lyrics: lyrics.status === "fulfilled" ? lyrics.value : { ...empty(), installed: true, error: "歌詞語意搜尋暫時無法使用。" },
          music: sound.status === "fulfilled" ? sound.value : { ...empty(), installed: true, error: "歌曲聲音搜尋暫時無法使用。" },
        };
      }).finally(() => active.delete(task));
      active.add(task);
      return task;
    },
    async close() {
      lifetime.abort();
      await Promise.allSettled(active);
    },
  };
}
