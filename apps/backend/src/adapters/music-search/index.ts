import path from "node:path";
import type { AudioVectorLookup, MusicSearch } from "../../ports/semantic-search";
import { createModelPackage } from "../semantic/model-package";
import { createSongCorpus } from "./corpus";
import { loadTextTower, MODEL_REVISION, MUSIC_MODEL_ARTIFACTS } from "./encoder";

export { MUSIC_EMBEDDING_SPACE, MUSIC_MODEL_ARTIFACTS, MUSIC_MODEL_NAME } from "./encoder";

export function createMusicSearch(cacheDir: string): MusicSearch & { audioVectors: AudioVectorLookup; close(): Promise<void> } {
  const modelDir = path.join(cacheDir, MODEL_REVISION);
  const installer = createModelPackage(modelDir, MUSIC_MODEL_ARTIFACTS);
  const corpus = createSongCorpus(cacheDir);
  const lifetime = new AbortController();
  const active = new Set<Promise<unknown>>();
  let tower: ReturnType<typeof loadTextTower> | undefined;
  let lastQuery: { text: string; vector: Promise<Float32Array> } | undefined;

  return {
    audioVectors: corpus.audioVectors,
    status: installer.status,
    install: installer.install,
    search(tracks, q, requestSignal) {
      const signal = requestSignal ? AbortSignal.any([lifetime.signal, requestSignal]) : lifetime.signal;
      const task = (async () => {
        signal.throwIfAborted();
        if ((await installer.status()).state !== "installed") throw new Error("請先安裝歌曲聲音搜尋模型。");
        signal.throwIfAborted();
        if (!tracks.length) return { coveredTracks: 0, results: [] };
        return corpus.score(new Set(tracks.map(track => track.id)), async () => {
          tower ??= loadTextTower(modelDir).catch(error => { tower = undefined; throw error; });
          const model = await tower;
          signal.throwIfAborted();
          if (lastQuery?.text !== q) {
            const vector = model.encode(q).catch(error => { if (lastQuery?.vector === vector) lastQuery = undefined; throw error; });
            lastQuery = { text: q, vector };
          }
          return lastQuery.vector;
        }, signal);
      })().finally(() => active.delete(task));
      active.add(task);
      return task;
    },
    async close() {
      lifetime.abort();
      await Promise.allSettled([installer.close(), corpus.close(), ...active]);
      if (tower) await (await tower).close();
    },
  };
}
