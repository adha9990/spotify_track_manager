import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTrack } from "../../domain/fixtures";
import { SqliteLyricsIndex } from "./index";

const track = makeTrack({ id: "one" });
const outside = makeTrack({ id: "outside" });
const body = "An invented test verse. ".repeat(4) + "綠葉，飛過遠方。 I'll follow here tonight.";
const record = { trackName: "Song", artistName: "A", albumName: "Album", duration: 200,
  instrumental: false, plainLyrics: body, syncedLyrics: null };

function ok(over: Partial<typeof record> | Record<string, unknown> = {}) {
  return Response.json({ ...record, ...over });
}

const closers: (() => void)[] = [];
function open(fetchFile: typeof fetch, path = ":memory:") {
  const db = new SqliteLyricsIndex(path, fetchFile);
  closers.push(() => db.close());
  return db;
}

afterEach(() => {
  while (closers.length) closers.pop()!();
  vi.restoreAllMocks();
});

describe("persistent LRCLIB search", () => {
  it("indexes literal phrases, including cross-word, traditional/simplified and short CJK queries, only in the selection", async () => {
    const fetchFile = vi.fn<typeof fetch>().mockImplementation(async () => ok());
    const db = open(fetchFile);
    expect(await db.ensure(track)).toBe("indexed");
    expect(await db.ensure(outside)).toBe("indexed");
    for (const query of ["绿叶", "葉", "叶飞过远", "I’LL FOLLOW", '"here" tonight', "ed test ver"]) {
      const hits = db.search([track, track], query);
      expect(hits.map(hit => hit.trackId)).toEqual(["one"]);
      expect(hits[0]!.snippet.length).toBeLessThan(body.length);
    }
    expect(db.search([track], "远 方")[0]?.snippet).toContain("遠方");
    expect(db.search([track], "far away")).toEqual([]);
    expect(db.search([track], '""*')).toEqual([]);
    expect(db.search([], "test")).toEqual([]);
    const [url, init] = fetchFile.mock.calls[0]!;
    const uri = new URL(String(url));
    expect(uri.pathname).toBe("/api/get");
    expect(Object.fromEntries(uri.searchParams)).toEqual({ artist_name: "A", track_name: "Song", album_name: "Album", duration: "200" });
    expect(new Headers(init?.headers).get("user-agent")).toContain("SpotifyTrackManager");
  });

  it("falls back from full artist credits to the primary artist with matching album and duration", async () => {
    const fetchFile = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(ok({ plainLyrics: null, syncedLyrics: "[ar:A]\n[00:01.45]Only a made-up lyric" }));
    const db = open(fetchFile);
    const joint = { ...track, artists: ["A", "B"] };
    expect(await db.ensure(joint)).toBe("indexed");
    expect(fetchFile.mock.calls.map(([url]) => new URL(String(url)).searchParams.get("artist_name"))).toEqual(["A, B", "A"]);
    expect(db.search([joint], "only a")[0]?.snippet).not.toContain("00:01");
  });

  it.each([
    { trackName: "Song - Live" }, { artistName: "Someone else" }, { albumName: "Another album" },
    { duration: 204 }, { instrumental: true }, { plainLyrics: null },
  ])("excludes a wrong version or unavailable lyrics %o", async (mismatch) => {
    const db = open(async url => new URL(String(url)).pathname.endsWith("/search")
      ? Response.json([]) : ok(mismatch));
    expect(await db.ensure(track)).toBe("missing");
    expect(db.search([track], "test")).toEqual([]);
  });

  it("finds a recording on another release after an exact 404 or empty lyrics, requiring consistent text and all performers", async () => {
    const alternate = { ...record, artistName: "A & B", albumName: "Compilation" };
    for (const exact of [new Response(null, { status: 404 }), ok({ artistName: "A & B", plainLyrics: "" })]) {
      const fetchFile = vi.fn<typeof fetch>().mockImplementation(async (url) =>
        new URL(String(url)).pathname.endsWith("/search") ? Response.json([
          alternate, { ...alternate, albumName: "Compilation II", plainLyrics: body.toUpperCase() },
          { ...alternate, artistName: "A", plainLyrics: "A different song" },
          { ...alternate, albumName: "Live In London", plainLyrics: "A live recording" },
          { ...alternate, trackName: "Song - Remix", plainLyrics: "Another recording" },
          { ...alternate, duration: 205, plainLyrics: "A different edit" },
        ]) : exact.clone());
      const db = open(fetchFile);
      const joint = { ...track, artists: ["A", "B"] };
      expect(await db.ensure(joint)).toBe("indexed");
      expect(db.search([joint], "綠葉")).toHaveLength(1);
      const url = new URL(String(fetchFile.mock.calls.at(-1)?.[0]));
      expect(url.pathname).toBe("/api/search");
      expect(Object.fromEntries(url.searchParams)).toEqual({ track_name: "Song", artist_name: "A" });
    }
  });

  it.each([
    [{ ...record, plainLyrics: "Unrelated lines with another meaning." }],
    [{ ...record, instrumental: true }],
  ])("skips ambiguous alternate releases instead of choosing by service ordering", async (conflict) => {
    const db = open(async url => new URL(String(url)).pathname.endsWith("/search")
      ? Response.json([{ ...record, albumName: "Alternative" }, conflict]) : new Response(null, { status: 404 }));
    expect(await db.ensure(track)).toBe("missing");
  });

  it("reopens with searchable text offline, and avoids returning results for changed recording metadata", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stm-lyrics-"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "lyrics.sqlite");
    const initial = new SqliteLyricsIndex(file, async () => ok());
    expect(await initial.ensure(track)).toBe("indexed");
    initial.close();
    const offline = vi.fn<typeof fetch>();
    const db = open(offline, file);
    expect(await db.ensure(track)).toBe("indexed");
    expect(offline).not.toHaveBeenCalled();
    expect(db.search([track], "綠葉")).toHaveLength(1);
    const renamed = { ...track, name: "Song - Remix" };
    expect(db.states([renamed]).get(track.id)).toBe("pending");
    expect(db.search([renamed], "綠葉")).toHaveLength(0);
  });

  it("backfills one- and two-character Han term lookups for previously indexed songs without a network request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stm-lyrics-upgrade-"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "lyrics.sqlite");
    const initial = new SqliteLyricsIndex(file, async () => ok());
    expect(await initial.ensure(track)).toBe("indexed");
    initial.close();
    const previous = new Database(file);
    previous.exec("DROP TABLE lyrics_han; PRAGMA user_version=0;");
    previous.close();
    const offline = vi.fn<typeof fetch>();
    const db = open(offline, file);
    expect(db.search([track], "綠")).toHaveLength(1);
    expect(db.search([track], "绿叶")).toHaveLength(1);
    expect(db.search([track], "綠飛")).toHaveLength(0);
    expect(offline).not.toHaveBeenCalled();
  });

  it("retries old precise-release misses after upgrade while retaining verified lyrics and provider errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stm-lyrics-matcher-"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "lyrics.sqlite");
    const missing = { ...track, id: "missing", name: "Missing" };
    const delayed = { ...track, id: "delayed", name: "Delayed" };
    const initial = new SqliteLyricsIndex(file, async url => {
      const lookup = new URL(String(url));
      if (lookup.searchParams.get("track_name") === "Missing") return new Response(null, { status: 404 });
      if (lookup.searchParams.get("track_name") === "Delayed") return new Response(null, { status: 503 });
      return ok();
    });
    expect(await initial.ensure(track)).toBe("indexed");
    expect(await initial.ensure(missing)).toBe("missing");
    expect(await initial.ensure(delayed)).toBe("unavailable");
    initial.close();
    const previous = new Database(file);
    previous.pragma("user_version = 1");
    previous.close();
    const db = open(vi.fn<typeof fetch>(), file);
    expect(db.states([missing, track, delayed])).toEqual(new Map([
      ["missing", "pending"], ["one", "indexed"], ["delayed", "unavailable"],
    ]));
  });

  it("retries cached 404s after expiry, and distinguishes temporary outages from absent lyrics", async () => {
    const now = Date.now();
    const time = vi.spyOn(Date, "now").mockReturnValue(now);
    const fetchFile = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "120" } }))
      .mockResolvedValueOnce(ok());
    const db = open(fetchFile);
    expect(await db.ensure(track)).toBe("missing");
    expect(await db.ensure(track)).toBe("missing");
    expect(fetchFile).toHaveBeenCalledTimes(2);
    const afterWeek = now + 8 * 86_400_000;
    time.mockReturnValue(afterWeek);
    expect(await db.ensure(track)).toBe("unavailable");
    expect(db.retryAfterMs()).toBe(120_000);
    expect(await db.ensure(outside)).toBe("unavailable");
    expect(db.states([track, outside])).toEqual(new Map([["one", "unavailable"], ["outside", "pending"]]));
    expect(fetchFile).toHaveBeenCalledTimes(3);
    time.mockReturnValue(afterWeek + 120_001);
    expect(await db.ensure(track)).toBe("indexed");
    expect(db.search([track], "绿叶")).toHaveLength(1);
  });

  it("cancels one subscriber while sharing a recording lookup, then caches the result", async () => {
    let finish!: (value: Response) => void;
    const fetchFile = vi.fn<typeof fetch>().mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    const db = open(fetchFile);
    const controller = new AbortController();
    const first = db.ensure(track, controller.signal);
    const second = db.ensure(track);
    controller.abort();
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchFile.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    finish(ok());
    expect(await second).toBe("indexed");
    expect(await db.ensure(track)).toBe("indexed");
    expect(fetchFile).toHaveBeenCalledTimes(1);
  });

  it("leaves abandoned lookups pending and permits a later fresh request", async () => {
    const fetchFile = vi.fn<typeof fetch>().mockImplementationOnce((_url, init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)))
    ).mockResolvedValueOnce(ok());
    const db = open(fetchFile);
    const controller = new AbortController();
    const result = db.ensure(track, controller.signal);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchFile.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(db.states([track]).get(track.id)).toBe("pending");
    expect(await db.ensure(track)).toBe("indexed");
  });
});
