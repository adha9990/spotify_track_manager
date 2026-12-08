// @vitest-environment node
import "fake-indexeddb/auto";
import { CLAP_AUDIO_DIMENSIONS, CLAP_AUDIO_REVISION, CLAP_AUDIO_SPACE, type Track } from "@stm/shared";
import { Buffer } from "node:buffer";
import { afterEach, expect, it, vi } from "vitest";
import type { SimilarityCommand, SimilarityResponse } from "./similarity.worker";

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("publishes usable partial rankings, coalesces updates and skips a second fetch or rerank after completion", async () => {
  const messages: SimilarityResponse[] = [];
  const worker = Object.assign(new EventTarget(), { postMessage: (message: SimilarityResponse) => messages.push(message) });
  vi.stubGlobal("self", worker);
  await import("./similarity.worker");
  const send = (data: SimilarityCommand) => worker.dispatchEvent(new MessageEvent("message", { data }));
  const indexed = () => messages.flatMap(message => message.kind === "indexed" ? [message.coverage.audio] : []);
  const ids = ["a", "b", "c", "d"];
  const entries = ids.map((id) => ({ track: { id, name: id, artists: [id], album: id, albumId: id, durationMs: 120000,
    isPlayable: true, isrc: null, popularity: 0, addedAt: null, releaseDate: null } satisfies Track }));
  const bytes = Buffer.alloc(CLAP_AUDIO_DIMENSIONS * 4);
  bytes.writeFloatLE(1);
  const vector = bytes.toString("base64");
  const reply = (found: string[], pendingIds: string[]) => Response.json({
    space: CLAP_AUDIO_SPACE, revision: CLAP_AUDIO_REVISION, vectors: found.map(id => ({ id, vector })),
    missingIds: [], pendingIds, unavailableIds: [], retryAfterMs: 250,
  });
  let finish!: (reply: Response) => void;
  const fetcher = vi.fn().mockResolvedValueOnce(reply(["a", "b"], ["c", "d"]))
    .mockResolvedValueOnce(reply(["c"], ["d"])).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.stubGlobal("fetch", fetcher);
  send({ kind: "index", entries });
  await vi.waitFor(() => expect(indexed()).toEqual([0]));
  expect(fetcher).not.toHaveBeenCalled();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  send({ kind: "audio" });
  await vi.advanceTimersByTimeAsync(0);
  expect(indexed()).toEqual([0, 2]);
  send({ kind: "query", threshold: 80 });
  expect(messages.at(-1)).toMatchObject({ kind: "results", groups: [{ ids: ["a", "b"] }] });
  await vi.advanceTimersByTimeAsync(500);
  expect(indexed()).toEqual([0, 2]);
  await vi.advanceTimersByTimeAsync(2500);
  expect(indexed()).toEqual([0, 2, 3]);
  finish(reply(["d"], []));
  await vi.advanceTimersByTimeAsync(0);
  expect(indexed()).toEqual([0, 2, 3, 4]);
  send({ kind: "audio" });
  await vi.advanceTimersByTimeAsync(4000);
  expect(fetcher).toHaveBeenCalledTimes(3);
  expect(indexed()).toEqual([0, 2, 3, 4]);
});
