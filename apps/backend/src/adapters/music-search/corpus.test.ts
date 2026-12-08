import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ClapAudioVectorsSchema } from "@stm/shared";
import { makeTrack } from "../../domain/fixtures";
import { createSongCorpus, fingerprint, indexRows } from "./corpus";
import { loadTextTower } from "./encoder";
import { createMusicSearch } from "./index";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "music-search-")); });
afterEach(async () => { vi.useRealTimers(); await rm(dir, { recursive: true, force: true }); });

const a = "53ErZun9BFfUwC6UNKdxiE";
const b = "1le5KVGTF1xWf2aUj7ruLy";
const c = "4z0oGEB1pZUvY6F6ee2ruu";
const dim = 512;
const revision = "772c685804712a0063557561d57af1f1056d6d96";
const rowResponse = (row: unknown, atRevision = revision) => Response.json({ rows: [row] }, { headers: { "x-revision": atRevision } });
const vector = (axis: number) => { const result = new Float32Array(dim); result[axis] = 1; return result; };
const packed = (ids: string[]) => {
  const result = Buffer.alloc(ids.length * 4);
  ids.forEach((id, i) => result.writeUInt32LE(fingerprint(id), i * 4));
  return result;
};

it("does not start an install or a corpus request when the model is absent", async () => {
  const app = createMusicSearch(dir);
  try {
    expect((await app.status()).state).toBe("absent");
    await expect(app.search([makeTrack({ id: a })], "heavy guitars")).rejects.toThrow("安裝");
    expect(await readdir(dir)).toEqual([]);
  } finally { await app.close(); }
});

it("retrieves only scoped tracks, ranks aligned dimensions, and reuses persistent vectors on restart", async () => {
  const all = [a,b,c];
  const fetchFile = vi.fn<typeof fetch>(async input => {
    const row = Number(new URL(input.toString()).searchParams.get("offset"));
    return rowResponse({ row_idx: row, row: { id: all[row], embedding: [...vector(row)] } });
  });
  const locator = async () => packed(all);
  let corpus = createSongCorpus(dir, fetchFile, locator);
  try {
    const ids = new Set([a,b]);
    expect(indexRows(await locator())(a)).toEqual([0]);
    expect((await corpus.score(ids, async () => vector(1))).results.map(hit => hit.trackId)).toEqual([b,a]);
    expect(fetchFile).toHaveBeenCalledTimes(2);
    await corpus.close();
    corpus = createSongCorpus(dir, fetchFile, locator);
    expect((await corpus.score(ids, async () => vector(0))).results.map(hit => hit.trackId)).toEqual([a,b]);
    expect(fetchFile).toHaveBeenCalledTimes(2);
    expect(await corpus.score(new Set(["outside"]), async () => vector(1))).toMatchObject({ coveredTracks: 0, results: [] });
  } finally { await corpus.close(); }
});

it("rejects a mismatched upstream recording and retries without counting it as covered", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const respond = (id: string) => rowResponse({ row_idx: 0, row: { id, embedding: [...vector(0)] } });
  const fetchFile = vi.fn<typeof fetch>().mockResolvedValueOnce(respond(b)).mockResolvedValueOnce(respond(a));
  const corpus = createSongCorpus(dir, fetchFile, async () => packed([a]));
  try {
    const ids = new Set([a]);
    expect(await corpus.score(ids, async () => vector(0))).toMatchObject({ coveredTracks: 0, pendingTracks: 1, error: expect.any(String) });
    expect((await corpus.score(ids, async () => vector(0))).error).toBeDefined();
    expect(fetchFile).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 31_000);
    expect(await corpus.score(ids, async () => vector(0))).toMatchObject({ coveredTracks: 1, pendingTracks: 0, results: [{trackId: a, score: 1}] });
  } finally { await corpus.close(); }
});

it("loads more than one fetch wave, emits normalized little-endian vectors and reuses them for text ranking", async () => {
  const all = Array.from({ length: 20 }, (_, i) => String(i).padStart(22, "0"));
  const fetchFile = vi.fn<typeof fetch>(async input => {
    const offset = Number(new URL(input.toString()).searchParams.get("offset"));
    return rowResponse({ row_idx: offset, row: { id: all[offset], embedding: [...vector(offset).map(x => x * 2)] } });
  });
  const corpus = createSongCorpus(dir, fetchFile, async () => packed(all));
  try {
    const loaded = ClapAudioVectorsSchema.parse(await corpus.audioVectors([...all, "unknown", all[0]!]));
    expect(loaded.vectors).toHaveLength(20);
    expect(loaded.missingIds).toEqual(["unknown"]);
    expect(loaded.pendingIds).toEqual([]);
    expect(loaded.unavailableIds).toEqual([]);
    for (const item of loaded.vectors) {
      const bytes = Buffer.from(item.vector, "base64");
      expect(bytes).toHaveLength(2048);
      expect(bytes.readFloatLE(4 * all.indexOf(item.id))).toBe(1);
    }
    expect((await corpus.score(new Set(all), async () => vector(15))).results[0]).toEqual({ trackId: all[15], score: 1 });
    expect(fetchFile).toHaveBeenCalledTimes(20);
  } finally { await corpus.close(); }
});

it("coalesces row requests across lookup types and releases an aborted requester independently", async () => {
  let done!: (response: Response) => void;
  const fetchFile = vi.fn<typeof fetch>(() => new Promise(resolve => { done = resolve; }));
  const corpus = createSongCorpus(dir, fetchFile, async () => packed([a]));
  const controller = new AbortController();
  try {
    const abandoned = corpus.audioVectors([a], controller.signal);
    await vi.waitFor(() => expect(fetchFile).toHaveBeenCalledOnce());
    const other = corpus.score(new Set([a]), async () => vector(0));
    controller.abort();
    await expect(abandoned).rejects.toMatchObject({ name: "AbortError" });
    done(rowResponse({ row_idx: 0, row: { id: a, embedding: [...vector(0)] } }));
    expect((await other).coveredTracks).toBe(1);
    expect(fetchFile).toHaveBeenCalledOnce();
  } finally { await corpus.close(); }
});

it("returns pending IDs within a batch deadline and reuses that original download on retry", async () => {
  let done!: (response: Response) => void;
  const fetchFile = vi.fn<typeof fetch>(() => new Promise(resolve => { done = resolve; }));
  const corpus = createSongCorpus(dir, fetchFile, async () => packed([a]));
  try {
    expect(await corpus.audioVectors([a])).toMatchObject({ vectors: [], pendingIds: [a], unavailableIds: [], retryAfterMs: 250 });
    done(rowResponse({ row_idx: 0, row: { id: a, embedding: [...vector(0)] } }));
    expect((await corpus.audioVectors([a])).vectors[0]?.id).toBe(a);
    expect(fetchFile).toHaveBeenCalledOnce();
  } finally { await corpus.close(); }
});

it("reports an exact miss for a matching 32-bit fingerprint only after verifying the real recording", async () => {
  const actual = "0000000000000000048348", collision = "0000000000000000116471";
  expect(fingerprint(actual)).toBe(fingerprint(collision));
  const fetchFile = vi.fn<typeof fetch>().mockResolvedValueOnce(rowResponse({
    row_idx: 0, row: { id: actual, embedding: [...vector(0)] },
  }));
  const corpus = createSongCorpus(dir, fetchFile, async () => packed([actual]));
  try {
    expect(await corpus.audioVectors([collision])).toMatchObject({ vectors: [], missingIds: [collision], unavailableIds: [] });
    expect((await corpus.audioVectors([actual])).vectors[0]?.id).toBe(actual);
    expect(fetchFile).toHaveBeenCalledOnce();
  } finally { await corpus.close(); }
});

it("distinguishes upstream rate limiting from definite misses and honors its retry time", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const fetchFile = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "60" } }))
    .mockResolvedValueOnce(rowResponse({ row_idx: 0, row: { id: a, embedding: [...vector(0)] } }));
  const corpus = createSongCorpus(dir, fetchFile, async () => packed([a]));
  try {
    expect(await corpus.audioVectors([a,"missing"])).toMatchObject({
      vectors: [], unavailableIds: [a], missingIds: ["missing"], pendingIds: [], retryAfterMs: 60000,
    });
    vi.setSystemTime(Date.now() + 30000);
    expect(await corpus.audioVectors([a])).toMatchObject({ unavailableIds: [a], retryAfterMs: 30000 });
    expect(fetchFile).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 30001);
    expect((await corpus.audioVectors([a])).vectors[0]?.id).toBe(a);
  } finally { await corpus.close(); }
});

it("rejects a changed corpus revision and backs off the provider even for other songs", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const row = { row_idx: 0, row: { id: a, embedding: [...vector(0)] } };
  const fetchFile = vi.fn<typeof fetch>().mockResolvedValueOnce(rowResponse(row, "different")).mockResolvedValueOnce(rowResponse(row));
  const corpus = createSongCorpus(dir, fetchFile, async () => packed([a,b]));
  try {
    expect(await corpus.score(new Set([a]), async () => vector(0))).toMatchObject({ coveredTracks: 0, error: expect.any(String) });
    expect((await corpus.score(new Set([b]), async () => vector(0))).error).toBeDefined();
    expect(fetchFile).toHaveBeenCalledOnce();
    vi.setSystemTime(Date.now() + 61_000);
    expect(await corpus.score(new Set([a]), async () => vector(0))).toMatchObject({ coveredTracks: 1, pendingTracks: 0 });
  } finally { await corpus.close(); }
});

it("keeps filling later sources when the first group of individual rows cannot be read", async () => {
  const ids = Array.from({ length: 7 }, (_, i) => String(i).padStart(22, "0"));
  const fetchFile = vi.fn<typeof fetch>(async input => {
    const offset = Number(new URL(input.toString()).searchParams.get("offset"));
    return offset < 6 ? rowResponse({ row_idx: offset, row: { id: ids[offset], embedding: [] } })
      : rowResponse({ row_idx: offset, row: { id: ids[offset], embedding: [...vector(0)] } });
  });
  const corpus = createSongCorpus(dir, fetchFile, async () => packed(ids));
  try {
    const first = await corpus.score(new Set(ids), async () => vector(0));
    expect(first).toMatchObject({ pendingTracks: 7, coveredTracks: 0 });
    expect(first.error).toBeUndefined();
    expect(await corpus.score(new Set(ids), async () => vector(0))).toMatchObject({
      pendingTracks: 6, coveredTracks: 1, error: expect.any(String), results: [{ trackId: ids[6] }],
    });
    expect(fetchFile).toHaveBeenCalledTimes(7);
  } finally { await corpus.close(); }
});

it.runIf(process.env.STM_CLAP_TEST_MODEL_DIR)("preserves the shipped music text tower's tokenization and projected coordinates", async () => {
  const model = await loadTextTower(process.env.STM_CLAP_TEST_MODEL_DIR!);
  try {
    const queries = [
      ["gentle acoustic pop song with a female singer and soft guitar", [-0.076193, -0.020307, -0.040172, 0.076269, -0.029345]],
      ["rap music, rapping over a hip hop beat", [-0.011180, 0.067538, -0.018052, -0.020201, 0.027234]],
    ] as const;
    for (const [query, expected] of queries) {
      const embedding = await model.encode(query);
      expect(embedding).toHaveLength(512);
      [0,43,154,401,511].forEach((coordinate, index) => expect(embedding[coordinate]).toBeCloseTo(expected[index]!, 4));
    }
  } finally { await model.close(); }
}, 30_000);
