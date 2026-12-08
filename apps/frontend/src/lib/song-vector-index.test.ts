// @vitest-environment node
import "fake-indexeddb/auto";
import { CLAP_AUDIO_DIMENSIONS, CLAP_AUDIO_SPACE, CLAP_AUDIO_REVISION, type Track } from "@stm/shared";
import { Buffer } from "node:buffer";
import { createStore, get, keys, set } from "idb-keyval";
import { afterEach, expect, it, vi } from "vitest";
import { prepareSongIndex, scoreTrackCandidates, type IndexCoverage } from "./song-vector-index";
import { loadClapAudio } from "./clap-audio";
import type { TrackVector } from "./similar-tracks";

const track: Track = {
  id: "fixture", name: "寶貝", artists: ["張懸"], isrc: null, durationMs: 180_000,
  isPlayable: true, popularity: 0, album: "", albumId: "", addedAt: null, releaseDate: null,
};

afterEach(() => vi.unstubAllGlobals());

function wireVector(x: number) {
  const bytes = Buffer.alloc(CLAP_AUDIO_DIMENSIONS * 4);
  bytes.writeFloatLE(x, 0);
  bytes.writeFloatLE(Math.sqrt(1 - x * x), 4);
  return bytes.toString("base64");
}
const envelope = { space: CLAP_AUDIO_SPACE, revision: CLAP_AUDIO_REVISION, vectors: [], missingIds: [],
  pendingIds: [], unavailableIds: [], retryAfterMs: 0 };

it("persists one vector per Spotify track and reuses it until the indexed fields change", async () => {
  const source = [{ track, position: 1 }, { track, position: 2 }];
  const store = createStore("stm-song-vectors", "tracks");
  const first = await prepareSongIndex(source);
  const persisted = await get<{ vector: TrackVector }>(track.id, store);
  expect(first.coverage).toEqual({ indexed: 1, reused: 0, audio: 0 });
  expect(first.songs[0]?.durationsMs).toEqual([180_000, 180_000]);
  expect(persisted?.vector.titleVector).toBeInstanceOf(Uint32Array);
  expect(await keys(store)).toEqual([track.id]);

  const reload = await prepareSongIndex(source);
  expect(reload.coverage.reused).toBe(1);
  expect(reload.songs[0]?.vector).toEqual(first.songs[0]?.vector);

  const changed = await prepareSongIndex([{ track: { ...track, name: "另一個標題" } }]);
  expect(changed.coverage.reused).toBe(0);
  expect((await get<{ vector: TrackVector }>(track.id, store))?.vector).toEqual(changed.songs[0]?.vector);
});

it("indexes metadata offline and obtains only the current Spotify IDs in bounded batches when audio is requested", async () => {
  const requests: string[][] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    expect(url).toBe("/api/song-search/audio-vectors");
    const { ids } = JSON.parse(String(init.body)) as { ids: string[] };
    requests.push(ids);
    if (requests.length === 1) return Response.json({ ...envelope, vectors: [{ id: "t0", vector: wireVector(1) }],
      pendingIds: ["t1"], unavailableIds: ["t2"], missingIds: ids.slice(3), retryAfterMs: 30_000 });
    if (ids.length === 1) return Response.json({ ...envelope, vectors: [{ id: ids[0], vector: wireVector(0.8) }] });
    return Response.json({ ...envelope, missingIds: ids });
  });
  const entries = Array.from({ length: 103 }, (_, i) => ({ track: { ...track, id: "t" + i } }));
  const { songs, coverage } = await prepareSongIndex([...entries, entries[0]!]);
  expect(requests).toEqual([]);
  const stages: IndexCoverage[] = [];
  const signal = new AbortController().signal;
  const complete = await loadClapAudio(songs, coverage, signal, partial => stages.push(partial));
  expect(requests.map(row => row.length)).toEqual([100, 1, 3]);
  expect(complete).toMatchObject({ indexed: 103, audio: 2, pending: 0, unavailable: 1, missing: 100, retryAfterMs: 30_000 });
  expect(stages[0]?.pending).toBe(103);
  expect(songs[1]?.audio?.[0]).toBeCloseTo(0.8);
  expect(songs[1]?.audio?.length).toBe(512);
  const retry = await loadClapAudio(songs, complete, signal);
  expect(requests.at(-1)).toEqual(["t2"]);
  expect(retry).toMatchObject({ audio: 3, missing: 100, unavailable: 0 });
});

it("ignores legacy audio, preserves metadata on version and network errors, and refuses malformed vectors", async () => {
  const ids = ["archive", "edition"];
  const legacyStore = createStore("stm-audio-index", "recordings");
  const legacyKey = "discogs-multi-bs64-1/audio-v1/archive";
  await set(legacyKey, { title: track.name, artist: track.artists[0], isrcs: [], durationMs: track.durationMs,
    vector: new Float32Array(1280).fill(1) }, legacyStore);
  const fetcher = vi.fn().mockResolvedValueOnce(Response.json({ ...envelope, revision: "retired",
    vectors: ids.map(id => ({ id, vector: wireVector(1) })) }))
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(Response.json({ ...envelope, vectors: [{ id: "archive", vector: wireVector(Number.NaN) }],
      missingIds: ["edition"] }));
  vi.stubGlobal("fetch", fetcher);
  for (const unavailable of [2, 2, 1]) {
    const partial = vi.fn();
    const scored = await scoreTrackCandidates({ ...track, id: ids[0]! }, [{ ...track, id: ids[1]! }],
      new AbortController().signal, partial);
    expect(partial.mock.calls[0]?.[0].pairs.get("edition")).toMatchObject({ audioSimilarity: null });
    expect(scored.coverage).toMatchObject({ audio: 0, pending: 0, unavailable });
    expect(scored.pairs.get("edition")).toMatchObject({ similarity: 96, audioSimilarity: null });
  }
  expect(await get(legacyKey, legacyStore)).toBeDefined();
});

it("cancels a pending audio batch without another poll or marking the tracks missing", async () => {
  const fetcher = vi.fn(async () => Response.json({ ...envelope, pendingIds: ["later"], retryAfterMs: 5000 }));
  vi.stubGlobal("fetch", fetcher);
  const { songs, coverage } = await prepareSongIndex([{ track: { ...track, id: "later" } }]);
  const controller = new AbortController();
  const loading = loadClapAudio(songs, coverage, controller.signal, () => {
    if (fetcher.mock.calls.length) controller.abort();
  });
  await expect(loading).rejects.toMatchObject({ name: "AbortError" });
  expect(songs[0]?.audio).toBeUndefined();
  expect(fetcher).toHaveBeenCalledOnce();
});
