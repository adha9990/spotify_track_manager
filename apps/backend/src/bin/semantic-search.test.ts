import type { HummingModelStatus } from "@stm/shared";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { SqliteLyricsIndex } from "../adapters/lyrics/index";
import { makeTrack } from "../domain/fixtures";
import { createSemanticSearch } from "../services/semantic-search";

const installed: HummingModelStatus = { state: "installed", downloadedBytes: 10, totalBytes: 10 };
const offline = { ...installed, state: "absent" as const, downloadedBytes: 0 };
const home = makeTrack({ id: "home", name: "A" });
const dance = makeTrack({ id: "dance", name: "B" });
const instrumental = makeTrack({ id: "instrumental", name: "C" });

describe("music and lyric semantic retrieval", () => {
  it("persists passages across restarts and reindexes when the text encoder revision changes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "stm-passages-"));
    const path = join(dir, "lyrics.db");
    const vec = new Float32Array(384);
    vec[0] = 1;
    const index = new SqliteLyricsIndex(path, async () => Response.json({
      trackName: "A", artistName: "A", albumName: "Album", duration: 200, instrumental: false,
      plainLyrics: "A paper boat travels downstream", syncedLyrics: null,
    }));
    try {
      await index.ensure(home);
      const store = index.semanticPassages();
      const [doc] = store.nextDocuments([home], "rev1", 1);
      store.savePassages(doc!.id, "rev1", [doc!.body], [vec]);
    } finally { index.close(); }
    const reopened = new SqliteLyricsIndex(path, vi.fn());
    try {
      const store = reopened.semanticPassages();
      expect(store.nextDocuments([home], "rev1", 1)).toEqual([]);
      expect(store.nearest([home], "rev1", vec).results[0]?.trackId).toBe(home.id);
      expect(store.nearest([dance], "rev1", vec).results).toEqual([]);
      expect(store.nearest([home], "rev2", vec)).toMatchObject({ coveredTracks: 0, pendingTracks: 1 });
    } finally { reopened.close(); await rm(dir, { recursive: true, force: true }); }
  });

  it("keeps compatible spaces separate, searches sound without lyrics, and reuses scoped passage vectors", async () => {
    const index = new SqliteLyricsIndex(":memory:", async (url) => {
      const name = new URL(String(url)).searchParams.get("track_name");
      return Response.json({ trackName: name, artistName: "A", albumName: "Album", duration: 200,
        instrumental: name === "C", plainLyrics: name === "A" ? "Waiting at the railway station for home" : "Move to the beat until dawn", syncedLyrics: null });
    });
    const encode = vi.fn(async (texts: readonly string[]) => texts.map(text => {
      const v = new Float32Array(384);
      v[text.includes("beat") ? 1 : 0] = 1;
      return v;
    }));
    const installer = { status: vi.fn(async () => installed), install: vi.fn() };
    const music = { ...installer, search: vi.fn(async () => ({ coveredTracks: 1, results: [{ trackId: instrumental.id, score: 0.4 }] })) };
    const service = createSemanticSearch(index.semanticPassages(), { ...installer, encode }, "rev1", music);
    try {
      for (const song of [dance, home, instrumental]) await index.ensure(song);
      const scope = [home, instrumental];
      const result = await service.search(scope, "思鄉", "all");
      expect(result.lyrics).toMatchObject({ coveredTracks: 1, pendingTracks: 0, results: [{ trackId: home.id }] });
      expect(result.lyrics.results[0]?.snippet).toContain("railway");
      expect(result.music.results[0]?.trackId).toBe(instrumental.id);
      expect(music.search.mock.calls[0]?.slice(0, 2)).toEqual([scope, "思鄉"]);
      expect(encode).toHaveBeenCalledTimes(2);
      await service.search(scope, "思鄉", "lyrics");
      expect(encode).toHaveBeenCalledTimes(2);
      expect(music.search).toHaveBeenCalledTimes(1);
      expect(installer.install).not.toHaveBeenCalled();
    } finally { await service.close(); index.close(); }
  });

  it("never installs models from a search and can return one working channel if the other fails", async () => {
    const store = { nextDocuments: vi.fn(), savePassages: vi.fn(), nearest: vi.fn() };
    const encoder = { status: vi.fn(async () => offline), install: vi.fn(), encode: vi.fn() };
    const music = { status: vi.fn(async () => installed), install: vi.fn(), search: vi.fn().mockRejectedValue(new Error("offline")) };
    const service = createSemanticSearch(store, encoder, "rev1", music);
    try {
      const result = await service.search([instrumental], "鋼琴", "all");
      expect(result.lyrics).toEqual({ installed: false, coveredTracks: 0, results: [] });
      expect(result.music.error).toBeTruthy();
      expect(encoder.install).not.toHaveBeenCalled();
      expect(music.install).not.toHaveBeenCalled();
      expect(store.nextDocuments).not.toHaveBeenCalled();
    } finally { await service.close(); }
  });
});
