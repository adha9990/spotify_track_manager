import { HUMMING_SAMPLE_RATE, HummingSearchResponseSchema, type HummingModelStatus, type Track } from "@stm/shared";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { makeTrack } from "../domain/fixtures";
import { UnusableHummingError } from "../domain/humming";
import type { MelodyReference, MelodySong } from "../ports/humming";
import { createHummingSearch } from "../services/humming-search";
import { registerHummingRoutes } from "./humming-routes";

const first = makeTrack({ id: "first", artists: ["Lead", "Guest"] });
const alternate = makeTrack({ id: "alternate", artists: ["Guest"] });
const unavailable = makeTrack({ id: "unavailable" });
const ref: MelodyReference = { key: "reference", notes: [[0, 1, 70]], language: "zh" };

function setup() {
  const app = Fastify();
  const fetchPlaylistEntries = vi.fn(async () => ({
    entries: [first, unavailable, first, alternate].map((track, i) => ({ track, position: i + 1 })),
    skipped: 0,
  }));
  const known = new Map([[first.id, ref], [alternate.id, ref]]);
  const identify = vi.fn((tracks: readonly Track[]) => new Map(tracks.flatMap(({ id }) => {
    const reference = known.get(id);
    return reference ? [[id, reference] as const] : [];
  })));
  const lookup = vi.fn(async (tracks: readonly Track[], _signal?: AbortSignal) => ({
    references: identify(tracks), unavailableTrackIds: new Set<string>(),
  }));
  const search = vi.fn(async (_samples: Int16Array, _songs: readonly MelodySong[]) =>
    [{ key: ref.key, offsetSeconds: 60, score: 0.9 }]);
  const model = {
    status: vi.fn(async (): Promise<HummingModelStatus> => ({ state: "installed", downloadedBytes: 10, totalBytes: 10 })),
    install: vi.fn(async (): Promise<HummingModelStatus> => ({ state: "installing", downloadedBytes: 0, totalBytes: 10 })),
  };
  registerHummingRoutes(app, (req) => {
    if (req.headers["x-test-session"] !== "connected") throw Object.assign(new Error("請先連線 Spotify"), { statusCode: 401 });
    return { fetchPlaylistEntries };
  }, createHummingSearch({ identify, lookup }, { search }), model, async () => ({
    entries: [{ track: alternate, position: 1 }], skipped: 0,
  }));
  const headers = { "x-test-session": "connected", "content-type": "application/octet-stream" };
  const url = "/api/playlists/list1/humming";
  const pcm = Buffer.alloc(HUMMING_SAMPLE_RATE * 2 * 2);
  pcm.writeInt16LE(-1025);
  return { app, headers, url, pcm, fetchPlaylistEntries, known, lookup, search, model };
}

describe("playlist humming search", () => {
  it("makes installation an explicit local action and blocks audio searches before fetching any song", async () => {
    const { app, model, headers, url, pcm, fetchPlaylistEntries, lookup, search } = setup();
    const modelUrl = "/api/models/humming";
    model.status.mockResolvedValue({ state: "absent", downloadedBytes: 0, totalBytes: 10 });
    try {
      expect((await app.inject(modelUrl)).json().state).toBe("absent");
      expect((await app.inject({ method: "POST", url, headers, payload: pcm })).statusCode).toBe(409);
      expect(lookup).not.toHaveBeenCalled();
      expect(search).not.toHaveBeenCalled();
      expect(fetchPlaylistEntries).not.toHaveBeenCalled();
      expect((await app.inject({ method: "POST", url: modelUrl, payload: { url: "unrecognized" } })).statusCode).toBe(400);
      expect((await app.inject({ method: "POST", url: modelUrl, payload: {}, headers: { "sec-fetch-site": "cross-site" } })).statusCode).toBe(403);
      expect(model.install).not.toHaveBeenCalled();
      expect((await app.inject({ method: "POST", url: modelUrl, payload: {} })).statusCode).toBe(202);
      expect(model.install).toHaveBeenCalledOnce();
    } finally {
      await app.close();
    }
  });

  it("uses only Liked Songs for a recording made from the library search bar", async () => {
    const { app, headers, pcm, fetchPlaylistEntries, lookup } = setup();
    const url = "/api/library/humming";
    try {
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect((await app.inject({ url, headers })).json()).toEqual({ totalTracks: 1, coveredTracks: 1 });
      const result = await app.inject({ method: "POST", url, headers, payload: pcm });
      expect(HummingSearchResponseSchema.parse(result.json()).results).toMatchObject([
        { track: { id: alternate.id }, positions: [1] },
      ]);
      expect(lookup).toHaveBeenCalledWith([alternate], expect.any(AbortSignal));
      expect(fetchPlaylistEntries).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("counts unique playlist tracks and restores every occurrence after ranking eligible references", async () => {
    const { app, url, headers, pcm, lookup, search, fetchPlaylistEntries } = setup();
    try {
      const coverage = await app.inject({ method: "GET", url, headers });
      expect(coverage.json()).toEqual({ totalTracks: 3, coveredTracks: 2 });
      expect(search).not.toHaveBeenCalled();
      expect(lookup).not.toHaveBeenCalled();
      const res = await app.inject({ method: "POST", url: url + "?artist=GUEST&language=zh", headers, payload: pcm });
      expect(res.statusCode).toBe(200);
      const data = HummingSearchResponseSchema.parse(res.json());
      expect(data.eligibleTracks).toBe(2);
      expect(data.results.map(({ track, positions }) => [track.id, positions])).toEqual([
        ["first", [1, 3]], ["alternate", [4]],
      ]);
      expect(search.mock.calls[0]?.[0][0]).toBe(-1025);
      expect(search.mock.calls[0]?.[1]).toEqual([ref]);
      expect(lookup).toHaveBeenCalledWith([first, alternate], expect.any(AbortSignal));
      expect(fetchPlaylistEntries).toHaveBeenCalledWith("list1");
      const empty = await app.inject({ method: "POST", url: url + "?language=en", headers, payload: pcm });
      expect(empty.json()).toEqual({
        totalTracks: 3, coveredTracks: 2, eligibleTracks: 0, unavailableTracks: 0, unknownLanguageTracks: 0, results: [],
      });
      expect(search).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it("rejects an invalid upload, expired session and oversized body before loading a catalog", async () => {
    const { app, url, headers, pcm, lookup } = setup();
    try {
      expect((await app.inject({ url })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url, headers, payload: pcm.subarray(0, -1) })).statusCode).toBe(400);
      expect((await app.inject({ method: "POST", url, headers, payload: Buffer.alloc(480_002) })).statusCode).toBe(413);
      expect((await app.inject({ method: "POST", url, headers: { ...headers, "content-type": "application/json" }, payload: {} })).statusCode).toBe(415);
      expect((await app.inject({ method: "POST", url: url + "?language=invalid", headers, payload: pcm })).statusCode).toBe(400);
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("distinguishes a recording without a melody from a failed reference download", async () => {
    const { app, url, headers, pcm, lookup, search } = setup();
    try {
      search.mockRejectedValueOnce(new UnusableHummingError());
      expect((await app.inject({ method: "POST", url, headers, payload: pcm })).statusCode).toBe(422);
      lookup.mockResolvedValueOnce({ references: new Map(), unavailableTrackIds: new Set([first.id, alternate.id]) });
      expect((await app.inject({ method: "POST", url, headers, payload: pcm })).statusCode).toBe(503);
    } finally {
      await app.close();
    }
  });

  it("ranks ready tracks during a partial failure and filters before requesting references", async () => {
    const { app, url, headers, pcm, known, lookup } = setup();
    try {
      known.set(alternate.id, { ...ref, language: "unknown" });
      lookup.mockResolvedValueOnce({ references: new Map([[first.id, ref]]), unavailableTrackIds: new Set([alternate.id]) });
      const post = (query = "") => app.inject({ method: "POST", url: url + query, headers, payload: pcm });
      const partial = await post();
      expect(partial.statusCode).toBe(200);
      expect(partial.json()).toMatchObject({ coveredTracks: 2, eligibleTracks: 1, unavailableTracks: 1, results: [{ positions: [1, 3] }] });
      expect((await post("?artist=lead")).json()).toMatchObject({ eligibleTracks: 1, unavailableTracks: 0 });
      expect(lookup).toHaveBeenLastCalledWith([first], expect.any(AbortSignal));
      expect((await post("?language=zh")).json()).toMatchObject({ eligibleTracks: 1, unknownLanguageTracks: 1 });
      expect(lookup).toHaveBeenLastCalledWith([first], expect.any(AbortSignal));
    } finally {
      await app.close();
    }
  });
});
