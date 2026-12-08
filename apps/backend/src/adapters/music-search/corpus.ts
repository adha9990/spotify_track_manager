import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLAP_AUDIO_DIMENSIONS, CLAP_AUDIO_REVISION, CLAP_AUDIO_SPACE } from "@stm/shared";
import Database from "better-sqlite3";
import { z } from "zod";
import type { AudioVectorLookup } from "../../ports/semantic-search";

const revision = CLAP_AUDIO_REVISION;
const corpus = "talkpl-ai/TalkPlayData-Extra-audio-laion_clap";
const vectorSize = CLAP_AUDIO_DIMENSIONS;
const parallelRows = 6;
const retryDelay = 30_000;

class ProviderCooldown extends Error {
  constructor(readonly ms: number) { super("歌曲向量服務暫時無法使用。"); }
}

const rowSchema = z.object({
  rows: z.array(z.object({ row_idx: z.number().int(), row: z.object({
    id: z.string().regex(/^[0-9A-Za-z]{22}$/u), embedding: z.array(z.number().finite()).length(vectorSize),
  }) })).length(1),
});

export function fingerprint(id: string): number {
  return createHash("sha256").update(id, "ascii").digest().readUInt32LE();
}

// The bundled index contains only four digest bytes per public corpus row.
// The provider's full Spotify recording ID must match before any song can rank.
export function indexRows(locator: Buffer) {
  const bucketStarts = new Uint32Array(65537);
  const positions = new Uint32Array(locator.length / 4);
  for (let i = 0; i < positions.length; i++) {
    const next = (locator.readUInt32LE(i * 4) >>> 16) + 1;
    bucketStarts[next] = bucketStarts[next]! + 1;
  }
  for (let i = 1; i < bucketStarts.length; i++) bucketStarts[i] = bucketStarts[i]! + bucketStarts[i - 1]!;
  const cursor = bucketStarts.slice();
  for (let i = 0; i < positions.length; i++) {
    const bucket = locator.readUInt32LE(i * 4) >>> 16;
    positions[cursor[bucket]!] = i;
    cursor[bucket] = cursor[bucket]! + 1;
  }
  return (id: string) => {
    const offsets: number[] = [];
    if (!/^[0-9A-Za-z]{22}$/u.test(id)) return offsets;
    const hash = fingerprint(id);
    const bucket = hash >>> 16;
    for (let i = bucketStarts[bucket]!; i < bucketStarts[bucket + 1]!; i++) {
      const offset = positions[i]!;
      if (locator.readUInt32LE(offset * 4) === hash) offsets.push(offset);
    }
    return offsets;
  };
}

async function loadLocator() {
  const file = import.meta.url ? fileURLToPath(new URL("./talkplay-rows.bin", import.meta.url))
    : path.join(__dirname, "talkplay-rows.bin");
  const bytes = await readFile(file);
  if (bytes.length !== 1_487_560 * 4 ||
      createHash("sha256").update(bytes).digest("hex") !== "163c4481dd0aad59587e891b98f61e297f6de7f70626b74765e64d62bcb6833b") {
    throw new Error("歌曲索引檔案不完整。");
  }
  return bytes;
}

async function fetchVector(offset: number, hash: number, fetchFile: typeof fetch, lifetime: AbortSignal) {
  const url = new URL("https://datasets-server.huggingface.co/rows");
  url.search = new URLSearchParams({ dataset: corpus, config: "default", split: "train", offset: String(offset), length: "1" }).toString();
  const response = await fetchFile(url, { signal: AbortSignal.any([lifetime, AbortSignal.timeout(15_000)]) }).catch(() => {
    lifetime.throwIfAborted();
    throw new ProviderCooldown(retryDelay);
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 429 || response.status >= 500) {
      const retry = response.headers.get("retry-after") ?? "";
      const delay = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now();
      throw new ProviderCooldown(Number.isFinite(delay) ? Math.max(1000, delay) : retryDelay);
    }
    throw new Error("無法載入來源的歌曲向量。");
  }
  if (response.headers.get("x-revision") !== revision) {
    await response.body?.cancel();
    throw new ProviderCooldown(60_000);
  }
  const { rows: [entry] } = rowSchema.parse(await response.json());
  if (!entry || entry.row_idx !== offset || fingerprint(entry.row.id) !== hash) throw new Error("歌曲向量資料集已變更。");
  const vector = Float32Array.from(entry.row.embedding);
  const norm = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
  if (!(norm > 0) || !Number.isFinite(norm)) throw new Error("歌曲向量無效。");
  const bytes = Buffer.allocUnsafe(vector.length * 4);
  for (let i = 0; i < vector.length; i++) bytes.writeFloatLE(vector[i]! / norm, i * 4);
  return { trackId: entry.row.id, bytes };
}

function waitForRows(jobs: Promise<void>[], signal: AbortSignal) {
  return new Promise<void>(resolve => {
    function done() { signal.removeEventListener("abort", done); resolve(); }
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
    void Promise.allSettled(jobs).then(done);
  });
}

const fromRows = " FROM vectors WHERE row_num IN (SELECT value FROM json_each(?))";

export function createSongCorpus(cacheDir: string, fetchFile = fetch, readLocator = loadLocator) {
  let db: Database.Database | undefined;
  let locator: Promise<ReturnType<typeof indexRows>> | undefined;
  const lifetime = new AbortController();
  const inFlight = new Map<number, Promise<void>>();
  const retryAt = new Map<number, number>();
  let providerRetryAt = 0;

  function database() {
    if (!db) {
      mkdirSync(cacheDir, { recursive: true });
      db = new Database(path.join(cacheDir, "talkplay-" + revision + ".db"));
      db.pragma("journal_mode = WAL");
      db.exec("CREATE TABLE IF NOT EXISTS vectors (row_num INTEGER PRIMARY KEY, track_id TEXT NOT NULL, vector BLOB NOT NULL)");
    }
    return db;
  }

  function loadRow(offset: number, hash: number) {
    const job = fetchVector(offset, hash, fetchFile, lifetime.signal).then(row => {
      lifetime.signal.throwIfAborted();
      database().prepare("INSERT OR REPLACE INTO vectors VALUES (?,?,?)").run(offset, row.trackId, row.bytes);
      retryAt.delete(offset);
    }).catch((error: unknown) => {
      if (error instanceof ProviderCooldown) providerRetryAt = Math.max(providerRetryAt, Date.now() + error.ms);
      retryAt.set(offset, Date.now() + retryDelay);
      throw error;
    }).finally(() => { inFlight.delete(offset); });
    inFlight.set(offset, job);
    return job;
  }

  async function resolveRows(ids: ReadonlySet<string>, bulk: boolean, caller?: AbortSignal) {
    const signal = caller ? AbortSignal.any([caller, lifetime.signal]) : lifetime.signal;
    signal.throwIfAborted();
    locator ??= readLocator().then(indexRows).catch(error => { locator = undefined; throw error; });
    const locate = await locator;
    signal.throwIfAborted();
    const candidates = new Map<string, number[]>();
    const hashes = new Map<number, number>();
    for (const id of ids) {
      const offsets = locate(id);
      candidates.set(id, offsets);
      if (offsets.length) {
        const hash = fingerprint(id);
        for (const offset of offsets) hashes.set(offset, hash);
      }
    }
    const selected = JSON.stringify([...hashes.keys()]);
    function cachedTracks() {
      const known = new Map<number, string>();
      if (hashes.size) {
        const rows = database().prepare("SELECT row_num, track_id" + fromRows + " AND length(vector)=?").iterate(selected, vectorSize * 4);
        for (const raw of rows) {
          const row = raw as { row_num: number; track_id: string };
          known.set(row.row_num, row.track_id);
        }
      }
      return known;
    }
    let known = cachedTracks();
    // Provide completed rows in interactive batches while at most six requests are
    // shared across every caller. Slow outstanding fetches remain useful to the next poll.
    const budget = bulk ? AbortSignal.any([signal, AbortSignal.timeout(2200)]) : signal;
    do {
      const jobs: Promise<void>[] = [];
      for (const [offset, hash] of hashes) {
        if (providerRetryAt > Date.now()) break;
        if (known.has(offset) || (retryAt.get(offset) ?? 0) > Date.now()) continue;
        const job = inFlight.get(offset) ?? (inFlight.size < parallelRows ? loadRow(offset, hash) : undefined);
        if (job) jobs.push(job);
        if (jobs.length === parallelRows) break;
      }
      if (!jobs.length) break;
      await waitForRows(jobs, budget);
      signal.throwIfAborted();
      known = cachedTracks();
    } while (bulk && !budget.aborted);

    const confirmed: number[] = [], missingIds: string[] = [], pendingIds: string[] = [], unavailableIds: string[] = [];
    const now = Date.now();
    let nextRetry = Infinity;
    for (const [id, offsets] of candidates) {
      const exact = offsets.find(offset => known.get(offset) === id);
      if (exact !== undefined) { confirmed.push(exact); continue; }
      const unresolved = offsets.filter(offset => !known.has(offset));
      if (!unresolved.length) { missingIds.push(id); continue; }
      const eligibleAt = Math.min(...unresolved.map(offset => Math.max(providerRetryAt, retryAt.get(offset) ?? 0)));
      if (eligibleAt <= now) pendingIds.push(id);
      else { unavailableIds.push(id); nextRetry = Math.min(nextRetry, eligibleAt); }
    }
    const retryAfterMs = unavailableIds.length ? Math.min(2_147_483_647, Math.ceil(nextRetry - now)) : pendingIds.length ? 250 : 0;
    return { confirmed, missingIds, pendingIds, unavailableIds, retryAfterMs };
  }

  function* vectors(offsets: number[]) {
    if (!offsets.length) return;
    for (const raw of database().prepare("SELECT track_id, vector" + fromRows).iterate(JSON.stringify(offsets))) {
      yield raw as { track_id: string; vector: Buffer };
    }
  }

  const audioVectors: AudioVectorLookup = async (ids, signal) => {
    const { confirmed, ...state } = await resolveRows(new Set(ids), true, signal);
    signal?.throwIfAborted();
    lifetime.signal.throwIfAborted();
    return { space: CLAP_AUDIO_SPACE, revision, ...state,
      vectors: [...vectors(confirmed)].map(row => ({ id: row.track_id, vector: row.vector.toString("base64") })) };
  };

  return {
    audioVectors,
    async score(ids: ReadonlySet<string>, encode: () => Promise<Float32Array>, signal?: AbortSignal) {
      const { confirmed, pendingIds, unavailableIds } = await resolveRows(ids, false, signal);
      const results: {trackId: string; score: number}[] = [];
      if (confirmed.length) {
        const query = await encode();
        signal?.throwIfAborted();
        lifetime.signal.throwIfAborted();
        for (const { track_id: trackId, vector } of vectors(confirmed)) {
          let score = 0;
          for (let i = 0; i < vectorSize; i++) score += vector.readFloatLE(i * 4) * query[i]!;
          results.push({ trackId, score });
        }
      }
      return { coveredTracks: results.length, pendingTracks: pendingIds.length + unavailableIds.length,
        results: results.sort((a, b) => b.score - a.score).slice(0, 20),
        ...(!pendingIds.length && unavailableIds.length ? { error: "部分歌曲向量暫時無法載入，請稍後重試。" } : {}) };
    },
    async close() {
      lifetime.abort();
      await Promise.allSettled(inFlight.values());
      db?.close();
    },
  };
}
