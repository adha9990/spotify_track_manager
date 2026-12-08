import type { Track } from "@stm/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTrack } from "../domain/fixtures";
import type { FinishedLyricsState, LyricsIndex } from "../ports/lyrics-index";
import { createTextSearch } from "./text-search";

const tracks = (...ids: string[]) => ids.map(id => makeTrack({ id }));
const settle = () => new Promise<void>(resolve => setImmediate(resolve));

afterEach(() => vi.useRealTimers());

describe("source-scoped lyric search", () => {
  it("deduplicates occurrences, reuses the trusted selection and resolves new membership on refresh", async () => {
    const lists: Record<string, Track[]> = { "playlist:p": tracks("a", "a", "b"), library: tracks("c") };
    const load = vi.fn(async (source: string) => lists[source]!);
    const ensure = vi.fn<LyricsIndex["ensure"]>();
    const service = createTextSearch({
      states: members => new Map(members.map(track => [track.id, "indexed"])),
      ensure,
      search: (members, q) => members.map(({ id }) => ({ trackId: id, snippet: q })),
    }, load);
    expect(await service.start("playlist:p")).toMatchObject({ totalTracks: 2, indexedTracks: 2, running: false });
    for (const word of ["one", "two"]) {
      expect((await service.search("playlist:p", word)).results.map(hit => hit.trackId)).toEqual(["a", "b"]);
    }
    expect(load).toHaveBeenCalledTimes(1);
    expect((await service.search("library", "two")).results.map(hit => hit.trackId)).toEqual(["c"]);
    lists["playlist:p"] = tracks("b", "d");
    await service.start("playlist:p", true);
    expect(load).toHaveBeenLastCalledWith("playlist:p", true);
    expect((await service.search("playlist:p", "two")).results.map(hit => hit.trackId)).toEqual(["b", "d"]);
    expect(ensure).not.toHaveBeenCalled();
    await service.close();
  });

  it("bounds provider concurrency, pauses an abandoned source, and resumes on the next poll", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const base = Date.now();
    const done: ((state: FinishedLyricsState) => void)[] = [];
    const ensure = vi.fn<LyricsIndex["ensure"]>((_track, signal) =>
      new Promise((resolve, reject) => {
        done.push(resolve);
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }));
    const service = createTextSearch({ states: () => new Map([["a", "indexed"]]), ensure, search: () => [] },
      async () => tracks("a", "b", "c", "d", "e", "f", "g", "h"));
    expect(await service.start("library")).toMatchObject({ indexedTracks: 1, pendingTracks: 7, running: true });
    expect(ensure.mock.calls.map(([track]) => track.id)).toEqual(["b", "c", "d"]);
    vi.setSystemTime(base + 30_000);
    done[0]!("missing");
    done[1]!("indexed");
    done[2]!("unavailable");
    await settle();
    expect(ensure).toHaveBeenCalledTimes(3);
    expect(await service.progress("library")).toEqual({
      totalTracks: 8, indexedTracks: 2, missingTracks: 1, unavailableTracks: 1, pendingTracks: 4, running: true,
    });
    expect(ensure.mock.calls.map(([track]) => track.id)).toEqual(["b", "c", "d", "e", "f", "g"]);
    await service.close();
    expect(ensure.mock.calls.slice(3).every(([, signal]) => signal?.aborted)).toBe(true);
    expect(ensure).toHaveBeenCalledTimes(6);
  });

  it("retains pending songs across a provider cooldown and coalesces simultaneous source loads", async () => {
    let cooldown = 5000;
    const ensure = vi.fn<LyricsIndex["ensure"]>(async () => "indexed");
    const load = vi.fn(async () => tracks("x", "y"));
    const service = createTextSearch({
      states: () => new Map(), ensure, search: () => [], retryAfterMs: () => cooldown,
    }, load);
    await Promise.all([service.start("library"), service.start("library")]);
    expect(load).toHaveBeenCalledOnce();
    expect(await service.progress("library")).toMatchObject({ pendingTracks: 2, running: true });
    expect(ensure).not.toHaveBeenCalled();
    cooldown = 0;
    await service.progress("library");
    await settle();
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(await service.progress("library")).toMatchObject({ indexedTracks: 2, pendingTracks: 0, running: false });
    await service.close();
  });

  it("uses the server's latest table listing once and fetches a subsequent explicit refresh", async () => {
    const load = vi.fn(async () => tracks("new"));
    const service = createTextSearch({
      states: members => new Map(members.map(track => [track.id, "indexed"])), ensure: async () => "indexed",
      search: members => members.map(member => ({ trackId: member.id, snippet: "" })),
    }, load);
    service.observeListing("playlist:p", tracks("first", "second"));
    await service.start("playlist:p", true);
    expect(await service.search("playlist:p", "line")).toEqual({ results: [
      { trackId: "first", snippet: "" }, { trackId: "second", snippet: "" },
    ] });
    expect(load).not.toHaveBeenCalled();
    await service.start("playlist:p", true);
    expect(load).toHaveBeenCalledWith("playlist:p", true);
    expect(await service.search("playlist:p", "line")).toEqual({ results: [{ trackId: "new", snippet: "" }] });
    await service.close();
  });

  it("resumes indexing from a polling tab after a library mutation invalidates its old selection", async () => {
    let members = tracks("existing");
    const ensure = vi.fn<LyricsIndex["ensure"]>(async () => "indexed");
    const service = createTextSearch({
      states: () => new Map([["existing", "indexed"]]), ensure, search: () => [],
    }, async () => members);
    expect(await service.start("library")).toMatchObject({ indexedTracks: 1, pendingTracks: 0 });
    members = tracks("existing", "added");
    service.invalidate("library");
    await service.progress("library");
    await settle();
    expect(ensure).toHaveBeenCalledOnce();
    expect((await service.progress("library")).indexedTracks).toBe(2);
    await service.close();
  });
});
