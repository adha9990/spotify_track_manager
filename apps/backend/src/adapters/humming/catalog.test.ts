import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Midi } from "@tonejs/midi/dist/Midi.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTrack } from "../../domain/fixtures";
import { createMelodyCatalog, loadReference } from "./catalog";

let tmp: string;
beforeEach(async () => { tmp = await mkdtemp(join(tmpdir(), "stm-catalog-")); });
afterEach(async () => { await rm(tmp, { recursive: true, force: true }); });

function scoreFixture() {
  const midi = new Midi();
  const piano = midi.addTrack();
  piano.name = "PIANO";
  piano.addNote({ midi: 45, time: 0, duration: 4 });
  const melody = midi.addTrack();
  melody.name = "MELODY";
  melody.addNote({ midi: 64, time: 1, duration: 0.5 });
  const bytes = Buffer.from(midi.toArray());
  const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  const file = { blob, url: "https://example.invalid/score.mid", pop: true, language: "zh" as const };
  return { file, bytes };
}

describe("reference melody catalog", () => {
  it("uses only the melody track and recovers a corrupt cache across process restarts", async () => {
    const { file, bytes } = scoreFixture();
    const fetchFile = vi.fn(async () => new Response(new Uint8Array(bytes)));
    expect((await loadReference(tmp, file, fetchFile))?.notes).toEqual([[1, 1.5, 64]]);
    await loadReference(tmp, file, fetchFile);
    expect(fetchFile).toHaveBeenCalledTimes(1);
    const path = join(tmp, file.blob + ".mid");
    await writeFile(path, "truncated");
    await loadReference(tmp, file, fetchFile);
    expect(fetchFile).toHaveBeenCalledTimes(2);
    expect(await readFile(path)).toEqual(bytes);
  });

  it("rejects data that differs from the pinned blob", async () => {
    const { file } = scoreFixture();
    await expect(loadReference(tmp, file, async () => new Response("bad"))).rejects.toThrow("完整性");
  });

  it("omits a score whose published MIDI has several tracks but no designated lead", async () => {
    const { file, bytes } = scoreFixture();
    const fetchFile = vi.fn(async () => new Response(new Uint8Array(bytes)));
    expect(await loadReference(tmp, { ...file, pop: false }, fetchFile)).toBeUndefined();
    expect(await loadReference(tmp, { ...file, pop: false }, fetchFile)).toBeUndefined();
    expect(fetchFile).toHaveBeenCalledTimes(1);
  });

  it("skips unindexed songs, wrong performers, covers and ambiguous versions without downloading", async () => {
    const fetchFile = vi.fn(async () => new Response(null, { status: 500 }));
    const catalog = createMelodyCatalog(tmp, fetchFile);
    const result = await catalog.lookup([
      makeTrack({ id: "missing", name: "Unknown song" }),
      makeTrack({ id: "wrong", name: "晴天", artists: ["別的歌手"] }),
      makeTrack({ id: "joint", name: "晴天", artists: ["周杰倫", "另一位歌手"] }),
      makeTrack({ id: "live", name: "晴天 - Live", artists: ["周杰倫"] }),
      makeTrack({ id: "tour", name: "晴天", artists: ["周杰倫"], album: "巡迴演唱會" }),
      makeTrack({ id: "uk-live", name: "Shape of You", artists: ["Ed Sheeran"], album: "Live at Wembley" }),
      makeTrack({ id: "uk-remix", name: "Shape of You (Remix)", artists: ["Ed Sheeran"] }),
    ]);
    expect(result.references.size).toBe(0);
    expect(result.unavailableTrackIds.size).toBe(0);
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it("shares an in-flight fetch across traditional/simplified credits and allows retry after an upstream error", async () => {
    const fetchFile = vi.fn(async () => new Response(null, { status: 503 }));
    const catalog = createMelodyCatalog(tmp, fetchFile);
    const traditional = makeTrack({ id: "a", name: "晴天", artists: ["周杰倫"] });
    const simplified = makeTrack({ id: "b", name: "晴天", artists: ["周杰伦"] });
    const results = await Promise.all([catalog.lookup([traditional]), catalog.lookup([simplified])]);
    expect(results.map((r) => [...r.unavailableTrackIds])).toEqual([["a"], ["b"]]);
    expect(fetchFile).toHaveBeenCalledTimes(1);
    expect(fetchFile).toHaveBeenCalledWith(expect.stringContaining("/POP909/516/516.mid"), expect.anything());
    expect((await catalog.lookup([traditional])).unavailableTrackIds.has("a")).toBe(true);
    expect(fetchFile).toHaveBeenCalledTimes(2);
  });

  it("resolves an exact Spotify track even with different display metadata", async () => {
    const fetchFile = vi.fn(async () => new Response(null, { status: 503 }));
    const catalog = createMelodyCatalog(tmp, fetchFile);
    const id = "0VjIjW4GlUZAMYd2vXMi3b";
    const tracks = [makeTrack({ id })];
    expect(catalog.identify(tracks).get(id)?.language).toBe("en");
    expect(fetchFile).not.toHaveBeenCalled();
    expect((await catalog.lookup(tracks)).unavailableTrackIds.has(id)).toBe(true);
    expect(fetchFile).toHaveBeenCalledWith(expect.stringContaining("/2020/1/2020_01_full.mid"), expect.anything());
  });

  it("matches a unique Billboard title with the same artist on another release", async () => {
    const fetchFile = vi.fn(async () => new Response(null, { status: 503 }));
    const catalog = createMelodyCatalog(tmp, fetchFile);
    const result = await catalog.lookup([makeTrack({ id: "alternate", name: "Shape of You", artists: ["Ed Sheeran"] })]);
    expect(result.unavailableTrackIds.has("alternate")).toBe(true);
    expect(fetchFile).toHaveBeenCalledWith(expect.stringContaining("/2017/1/2017_01_full.mid"), expect.anything());
  });

  it("uses a verified Spotify artist ID when the display credit is romanized", () => {
    const catalog = createMelodyCatalog(tmp);
    const track = makeTrack({ id: "alternate-zh", name: "晴天", artists: ["Jay Chou"],
      primaryArtistId: "2elBjNSdBE2Y3f0j1mjrql" });
    expect(catalog.identify([track]).get(track.id)?.language).toBe("zh");
  });

  it("stops starting work on an aborted playlist while letting a shared request finish", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const fetchFile = vi.fn(async () => {
      await pending;
      return new Response(null, { status: 503 });
    });
    const catalog = createMelodyCatalog(tmp, fetchFile);
    const tracks = [
      makeTrack({ id: "0VjIjW4GlUZAMYd2vXMi3b" }), makeTrack({ id: "1c8gk2PeTE04A1pIDH9YMk" }),
      makeTrack({ id: "7qiZfU4dY1lWllzX7mPBI3" }), makeTrack({ id: "qing", name: "晴天", artists: ["周杰倫"] }),
      makeTrack({ id: "unused", name: "I Believe", artists: ["范逸臣"] }),
    ];
    const controller = new AbortController();
    const first = catalog.lookup(tracks, controller.signal);
    const shared = catalog.lookup(tracks.slice(0, 1));
    await vi.waitFor(() => expect(fetchFile).toHaveBeenCalledTimes(4));
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    finish();
    expect((await shared).unavailableTrackIds).toEqual(new Set([tracks[0]!.id]));
    expect(fetchFile).toHaveBeenCalledTimes(4);
  });
});
