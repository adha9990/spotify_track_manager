import { createHash } from "node:crypto";
import path from "node:path";
import { UnusableHummingError } from "../../domain/humming";
import type { MelodySong } from "../../ports/humming";
import { checkCancellation } from "./cancellation";
import { referenceContour, segments, singingContour } from "./contours";
import { createEncoder, EMBEDDING_SIZE } from "./model";
import { MODEL_REVISION, readCached, saveCached } from "./model-files";

const ROW = EMBEDDING_SIZE + 1; // Reference melody offset in seconds, then the L2-normalized embedding.
const INDEX_VERSION = "8s-4s-hop-v1";

export function createLocalSearch(cacheRoot: string) {
  const encode = createEncoder(cacheRoot);

  async function index(song: MelodySong, flag?: Int32Array) {
    const digest = createHash("sha256").update(JSON.stringify(song.notes)).digest("hex");
    const file = path.join(cacheRoot, "vectors", MODEL_REVISION, INDEX_VERSION, digest + ".f32");
    const cached = await readCached(file);
    checkCancellation(flag);
    if (cached && cached.byteLength % (4 * ROW) === 0) {
      return new Float32Array(cached.buffer.slice(cached.byteOffset, cached.byteOffset + cached.byteLength));
    }
    const windows = segments(referenceContour(song.notes));
    const vectors = new Float32Array(windows.length * ROW);
    // Bound attention memory even for long references.
    for (let start = 0; start < windows.length; start += 8) {
      checkCancellation(flag);
      const batch = windows.slice(start, start + 8);
      const embeddings = await encode(batch.map(window => window.features), flag);
      for (const [i, window] of batch.entries()) {
        const row = (start + i) * ROW;
        vectors[row] = window.offset;
        vectors.set(embeddings.subarray(i * EMBEDDING_SIZE, (i + 1) * EMBEDDING_SIZE), row + 1);
      }
    }
    await saveCached(file, new Uint8Array(vectors.buffer));
    return vectors;
  }

  return async (samples: Int16Array, songs: readonly MelodySong[], flag?: Int32Array) => {
    const windows = segments(singingContour(samples, flag));
    if (!windows.length) throw new UnusableHummingError("錄音中找不到可比對的旋律。");
    if (!songs.length) return [];
    const query = await encode(windows.map(window => window.features), flag);
    const matches = [];
    for (const song of songs) {
      checkCancellation(flag);
      const reference = await index(song, flag);
      checkCancellation(flag);
      if (reference.length === 0) continue;
      let total = 0, best = -Infinity, offsetSeconds = 0;
      for (let q = 0; q < query.length; q += EMBEDDING_SIZE) {
        checkCancellation(flag);
        let windowBest = -Infinity;
        for (let start = 0; start < reference.length; start += ROW) {
          let similarity = 0;
          for (let i = 0; i < EMBEDDING_SIZE; i++) similarity += query[q + i]! * reference[start + 1 + i]!;
          windowBest = Math.max(windowBest, similarity);
          if (similarity > best) { best = similarity; offsetSeconds = reference[start]!; }
        }
        total += windowBest;
      }
      matches.push({ key: song.key, offsetSeconds, score: total / windows.length });
    }
    return matches.sort((a, b) => b.score - a.score).slice(0, 5)
      .map(match => ({ ...match, score: Math.min(1, Math.max(0, match.score)) }));
  };
}
