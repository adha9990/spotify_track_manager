import { CLAP_AUDIO_BATCH_SIZE, CLAP_AUDIO_DIMENSIONS, SpotifyIdSchema, type ClapAudioVectors } from "@stm/shared";
import { fetchClapVectors } from "../api/client";
import type { IndexedSong } from "./similar-tracks";
import type { IndexCoverage } from "./song-vector-index";

function decodeVector(encoded: string): Float32Array | undefined {
  const bytes = Uint8Array.from(atob(encoded), char => char.charCodeAt(0));
  if (bytes.byteLength !== CLAP_AUDIO_DIMENSIONS * Float32Array.BYTES_PER_ELEMENT) return;
  const view = new DataView(bytes.buffer);
  const vector = new Float32Array(CLAP_AUDIO_DIMENSIONS);
  let squaredNorm = 0;
  for (let i = 0; i < vector.length; i++) {
    const value = view.getFloat32(i * 4, true);
    vector[i] = value;
    squaredNorm += value * value;
  }
  if (Math.abs(squaredNorm - 1) < 0.001) return vector;
}

function waitForBatch(ms: number, signal: AbortSignal) {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { signal.removeEventListener("abort", stop); resolve(); }, ms);
    function stop() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener("abort", stop, { once: true });
  });
}

/** Load only on a comparison request. SQLite owns the persistent cross-feature cache. */
export async function loadClapAudio(songs: IndexedSong[], initial: IndexCoverage, signal: AbortSignal,
  onProgress?: (coverage: IndexCoverage) => void): Promise<IndexCoverage> {
  const unresolved = songs.filter(song => song.audio === undefined);
  const coverage = { ...initial, pending: unresolved.length, unavailable: 0, retryAfterMs: 0,
    audio: songs.filter(song => song.audio).length, missing: songs.filter(song => song.audio === null).length };
  const progress = () => onProgress?.({ ...coverage });
  signal.throwIfAborted();
  progress();
  for (let start = 0; start < unresolved.length; start += CLAP_AUDIO_BATCH_SIZE) {
    let batch = unresolved.slice(start, start + CLAP_AUDIO_BATCH_SIZE).filter(song => {
      if (SpotifyIdSchema.safeParse(song.id).success) return true;
      song.audio = null;
      coverage.missing++;
      coverage.pending--;
      return false;
    });
    while (batch.length) {
      signal.throwIfAborted();
      let response: ClapAudioVectors;
      try {
        response = await fetchClapVectors(batch.map(song => song.id), signal);
      } catch {
        signal.throwIfAborted();
        // Stop queuing requests when the local API or its wire contract is unavailable.
        coverage.unavailable += coverage.pending;
        coverage.pending = 0;
        progress();
        return coverage;
      }
      signal.throwIfAborted();
      const found = new Map(response.vectors.map(row => [row.id, row.vector]));
      const missing = new Set(response.missingIds);
      const pending = new Set(response.pendingIds);
      const unavailable = new Set(response.unavailableIds);
      const next: IndexedSong[] = [];
      for (const song of batch) {
        const id = song.id;
        const categories = Number(found.has(id)) + Number(missing.has(id)) + Number(pending.has(id)) + Number(unavailable.has(id));
        if (categories === 1 && pending.has(id)) {
          next.push(song);
          continue;
        }
        coverage.pending--;
        if (categories === 1 && missing.has(id)) {
          song.audio = null;
          coverage.missing++;
        } else {
          const encoded = found.get(id);
          if (categories === 1 && encoded) song.audio = decodeVector(encoded);
          if (song.audio) coverage.audio++;
          else coverage.unavailable++;
        }
      }
      if (unavailable.size) coverage.retryAfterMs = Math.max(coverage.retryAfterMs, response.retryAfterMs);
      progress();
      batch = next;
      if (batch.length) await waitForBatch(unavailable.size ? 250 : Math.max(250, response.retryAfterMs), signal);
    }
  }
  progress();
  return coverage;
}
