import { tmpdir } from "node:os";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { HUMMING_SAMPLE_RATE } from "@stm/shared";
import { HummingModelRequiredError } from "../../domain/humming";
import { createHummingEngine, UnusableHummingError } from "./engine";
import { referenceContour, segments, singingContour } from "./contours";
import * as model from "./model";
import { createLocalSearch } from "./search";

afterEach(() => vi.restoreAllMocks());

it("compares key-normalized phrases while retaining their original location in the song", () => {
  const original = segments(referenceContour([[5, 6, 60], [6, 7, 62], [7.2, 8, 67]]));
  const transposed = segments(referenceContour([[8, 9, 65], [9, 10, 67], [10.2, 11, 72]]));
  expect(original[0]?.features).toEqual(transposed[0]?.features);
  expect(original[0]?.offset).toBe(5);
  expect(transposed[0]?.offset).toBe(8);
});

const notes = [60, 64, 62, 67];

function phrase() {
  const samples = new Int16Array(4 * HUMMING_SAMPLE_RATE);
  for (let i = 0; i < samples.length; i++) {
    const midi = notes[Math.floor(i / HUMMING_SAMPLE_RATE)]!;
    const hz = 440 * 2 ** ((midi - 69) / 12);
    samples[i] = Math.round(12000 * Math.sin(2 * Math.PI * hz * i / HUMMING_SAMPLE_RATE));
  }
  return samples;
}

it("detects a four-note phrase in PCM", () => {
  const pitch = singingContour(phrase());
  notes.forEach((midi, second) => expect(Math.abs(pitch[second * 50 + 25]! - midi)).toBeLessThan(0.5));
});

it("returns a typed missing-model error across the worker boundary without installing on search", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "melody-no-model-"));
  const engine = createHummingEngine(dir);
  try {
    await expect(engine.search(phrase(), [{ key: "song", notes: [[0, 4, 60]] }]))
      .rejects.toBeInstanceOf(HummingModelRequiredError);
  } finally {
    await engine.close();
    await rm(dir, { recursive: true, force: true });
  }
});

it("drops a cancelled queued request before cloning its playlist and resumes after an active cancellation", async () => {
  const engine = createHummingEngine(tmpdir());
  const first = new AbortController();
  const second = new AbortController();
  let wasCloned = false;
  const queuedSong = { get key() { wasCloned = true; return "queued"; }, notes: [] };
  try {
    const active = engine.search(phrase(), [], first.signal);
    await Promise.resolve(); // The worker has been created and its first job posted.
    const waiting = engine.search(phrase(), [queuedSong], second.signal);
    first.abort();
    second.abort();
    await expect(active).rejects.toMatchObject({ name: "AbortError" });
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    await expect(engine.search(phrase(), [])).resolves.toEqual([]);
    expect(wasCloned).toBe(false);
  } finally { await engine.close(); }
});

it("stops after the current indexing batch and can retry the incomplete reference", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "melody-cancel-"));
  const flag = new Int32Array(new SharedArrayBuffer(4));
  const encode = vi.fn(async (batch: readonly Float32Array[]) => {
    if (encode.mock.calls.length === 2) Atomics.store(flag, 0, 1);
    return new Float32Array(batch.length * model.EMBEDDING_SIZE);
  });
  vi.spyOn(model, "createEncoder").mockReturnValue(encode);
  const search = createLocalSearch(dir);
  const long = { key: "long", notes: [[0, 90, 60] as const] };
  try {
    await expect(search(phrase(), [long], flag)).rejects.toMatchObject({ name: "AbortError" });
    expect(encode).toHaveBeenCalledTimes(2); // Query plus the first of three reference batches.
    await expect(search(phrase(), [long])).resolves.toMatchObject([{ key: "long" }]);
    expect(encode).toHaveBeenCalledTimes(6);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("ranks negative cosine similarities before clamping them for display", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "melody-ranking-"));
  const cosine = [1, -0.9, -0.1, -0.8, -0.2, -0.7, -0.3];
  vi.spyOn(model, "createEncoder").mockReturnValue(async () => {
    const output = new Float32Array(model.EMBEDDING_SIZE);
    output[0] = cosine.shift()!;
    output[1] = Math.sqrt(1 - output[0]! ** 2);
    return output;
  });
  const songs = Array.from({ length: 6 }, (_, i) => ({ key: String(i), notes: [[0, 3, 60 + i] as const] }));
  try {
    const result = await createLocalSearch(dir)(phrase(), songs);
    expect(result.map(x => x.key)).toEqual(["1", "3", "5", "4", "2"]);
    expect(result.map(x => x.score)).toEqual([0, 0, 0, 0, 0]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it("returns typed errors from the worker and closes cleanly with queued requests", async () => {
  const engine = createHummingEngine(tmpdir());
  const silent = new Int16Array(2 * HUMMING_SAMPLE_RATE);
  try {
    const outcomes = await Promise.allSettled([engine.search(silent, []), engine.search(silent, [])]);
    for (const outcome of outcomes) {
      expect(outcome.status).toBe("rejected");
      if (outcome.status === "rejected") expect(outcome.reason).toBeInstanceOf(UnusableHummingError);
    }
  } finally {
    await engine.close();
  }
});
