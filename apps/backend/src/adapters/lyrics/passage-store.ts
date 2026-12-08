import type Database from "better-sqlite3";
import type { Track } from "@stm/shared";
import type { SemanticLyrics } from "../../ports/semantic-search";

// These vectors belong to a recording and encoder revision, independent of the
// playlist(s) holding it. SQLite membership joins restrict every read to its source.
export function createPassageStore(db: Database.Database, keys: (tracks: readonly Track[]) => string): SemanticLyrics {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lyric_vector_docs (
      song INTEGER NOT NULL, revision TEXT NOT NULL, PRIMARY KEY(song, revision)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS lyric_passages (
      song INTEGER NOT NULL, revision TEXT NOT NULL, seq INTEGER NOT NULL, snippet TEXT NOT NULL, vector BLOB NOT NULL,
      PRIMARY KEY(song, revision, seq)
    ) WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS invalidate_lyric_vectors AFTER UPDATE OF body ON lyric_cache
    WHEN OLD.body <> NEW.body BEGIN
      DELETE FROM lyric_vector_docs WHERE song=NEW.id;
      DELETE FROM lyric_passages WHERE song=NEW.id;
    END;
  `);
  const scope = "c.state='indexed' AND c.cache_key IN (SELECT value FROM json_each(?))";
  const pending = db.prepare("SELECT c.id, c.body FROM lyric_cache c LEFT JOIN lyric_vector_docs v ON v.song=c.id AND v.revision=? " +
    `WHERE ${scope} AND v.song IS NULL ORDER BY c.id LIMIT ?`);
  const counts = db.prepare("SELECT COUNT(*) AS total, COUNT(v.song) AS covered FROM lyric_cache c " +
    `LEFT JOIN lyric_vector_docs v ON v.song=c.id AND v.revision=? WHERE ${scope}`);
  const rows = db.prepare("SELECT c.track_id, p.snippet, p.vector FROM lyric_passages p " +
    `JOIN lyric_cache c ON p.song=c.id WHERE p.revision=? AND ${scope}`);
  const already = db.prepare("SELECT 1 FROM lyric_vector_docs WHERE song=? AND revision=?");
  const insert = db.prepare("INSERT INTO lyric_passages VALUES (?, ?, ?, ?, ?)");
  const finish = db.prepare("INSERT INTO lyric_vector_docs VALUES (?, ?)");
  const save = db.transaction((song: number, revision: string, texts: readonly string[], vectors: readonly Float32Array[]) => {
    if (already.get(song, revision)) return;
    if (!texts.length || texts.length !== vectors.length) throw new Error("歌詞片段向量數量不符。");
    texts.forEach((text, i) => {
      const vector = vectors[i]!;
      if (vector.length !== 384 || !vector.every(Number.isFinite)) throw new Error("歌詞向量格式無效。");
      const points = Array.from(text);
      const length = Math.min(72, texts.length === 1 ? Math.ceil(points.length * 0.75) : points.length);
      const snippet = points.slice(0, length).join("") + (length < points.length ? "…" : "");
      insert.run(song, revision, i, snippet, Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength));
    });
    finish.run(song, revision);
  });
  return {
    nextDocuments: (tracks, revision, limit) => pending.all(revision, keys(tracks), limit) as { id: number; body: string }[],
    savePassages: save,
    nearest(tracks, revision, query) {
      const trackKeys = keys(tracks);
      const { total, covered } = counts.get(revision, trackKeys) as { total: number; covered: number };
      const best = new Map<string, { trackId: string; score: number; snippet: string }>();
      for (const row of rows.iterate(revision, trackKeys) as Iterable<{ track_id: string; snippet: string; vector: Buffer }>) {
        if (row.vector.byteLength !== query.length * 4) continue;
        const bytes = row.vector;
        let score = 0;
        // Both encoder outputs use L2 normalization, so their dot product is cosine similarity.
        for (let i = 0; i < query.length; i++) score += bytes.readFloatLE(i * 4) * query[i]!;
        if (score >= 0.30 && score > (best.get(row.track_id)?.score ?? -1)) {
          best.set(row.track_id, { trackId: row.track_id, score, snippet: row.snippet });
        }
      }
      return { coveredTracks: covered, pendingTracks: total - covered,
        results: [...best.values()].sort((a, b) => b.score - a.score).slice(0, 30) };
    },
  };
}
