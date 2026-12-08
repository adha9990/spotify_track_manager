import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import type { Track } from "@stm/shared";
import type { FinishedLyricsState, LyricsHit, LyricsIndex, LyricsState } from "../../ports/lyrics-index";
import { fetchLyrics, ProviderUnavailable } from "./lrclib";
import { hanTerms, makeSnippet, normalizeLyric, shortHanTerm } from "./text";
import { createPassageStore } from "./passage-store";

const missingTtlMs = 7 * 24 * 60 * 60_000;
const temporaryTtlMs = 60_000;

function recordingKey(track: Track): string {
  return createHash("sha256").update(JSON.stringify([
    track.id, track.name, track.artists, track.album, Math.round(track.durationMs / 1000),
  ])).digest("hex");
}

interface CacheRow {
  track_id: string;
  state: FinishedLyricsState;
  retry_at: number;
}

interface Job {
  controller: AbortController;
  promise: Promise<FinishedLyricsState>;
  users: number;
}

function waitFor<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export class SqliteLyricsIndex implements LyricsIndex {
  private readonly db: Database.Database;
  private readonly jobs = new Map<string, Job>();
  private readonly scopeKeys = new WeakMap<readonly Track[], string>();

  constructor(databasePath: string, private readonly fetchFile: typeof fetch = fetch) {
    this.db = new Database(databasePath);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS lyric_cache (" +
      "id INTEGER PRIMARY KEY, cache_key TEXT UNIQUE NOT NULL, track_id TEXT NOT NULL, " +
      "state TEXT NOT NULL, retry_at INTEGER NOT NULL, body TEXT NOT NULL);" +
      "CREATE VIRTUAL TABLE IF NOT EXISTS lyrics_fts USING fts5(normalized, tokenize='trigram');" +
      "CREATE TABLE IF NOT EXISTS lyrics_provider (id INTEGER PRIMARY KEY, retry_at INTEGER NOT NULL);"
    );
    this.db.transaction(() => {
      const version = Number(this.db.pragma("user_version", { simple: true }));
      if (version < 1) {
        this.db.exec("CREATE VIRTUAL TABLE lyrics_han USING fts5(terms, content='', contentless_delete=1, detail=none)");
        this.db.function("han_search_terms", { deterministic: true }, (value: string) => hanTerms(value));
        this.db.exec("INSERT INTO lyrics_han(rowid, terms) SELECT rowid, han_search_terms(normalized) FROM lyrics_fts");
      }
      if (version < 2) {
        // Previous releases only tried the exact album. Give their misses a fresh lookup.
        this.db.exec("UPDATE lyric_cache SET retry_at=0 WHERE state='missing'");
        this.db.pragma("user_version = 2");
      }
    })();
  }

  private keys(tracks: readonly Track[]): string {
    const cached = this.scopeKeys.get(tracks);
    if (cached !== undefined) return cached;
    const keys = JSON.stringify(tracks.map(recordingKey));
    this.scopeKeys.set(tracks, keys);
    return keys;
  }

  semanticPassages() {
    return createPassageStore(this.db, tracks => this.keys(tracks));
  }

  states(tracks: readonly Track[]): Map<string, LyricsState> {
    const states = new Map(tracks.map((track) => [track.id, "pending" as LyricsState]));
    if (!tracks.length) return states;
    const rows = this.db.prepare(
      "SELECT track_id, state, retry_at FROM lyric_cache WHERE cache_key IN (SELECT value FROM json_each(?))"
    ).all(this.keys(tracks)) as CacheRow[];
    const now = Date.now();
    for (const row of rows) {
      if (row.state === "indexed" || row.retry_at > now) states.set(row.track_id, row.state);
    }
    return states;
  }

  retryAfterMs(): number {
    const row = this.db.prepare("SELECT retry_at FROM lyrics_provider WHERE id=1").get() as
      { retry_at: number } | undefined;
    return Math.max(0, (row?.retry_at ?? 0) - Date.now());
  }

  async ensure(track: Track, signal?: AbortSignal): Promise<FinishedLyricsState> {
    signal?.throwIfAborted();
    const state = this.states([track]).get(track.id);
    if (state && state !== "pending") return state;
    const key = recordingKey(track);
    let job = this.jobs.get(key);
    if (!job) {
      if (this.retryAfterMs() > 0) return "unavailable";
      const controller = new AbortController();
      const promise = this.load(track, key, controller.signal).finally(() => {
        if (this.jobs.get(key)?.controller === controller) this.jobs.delete(key);
      });
      job = { controller, promise, users: 0 };
      this.jobs.set(key, job);
    }
    job.users++;
    try {
      return await waitFor(job.promise, signal);
    } finally {
      job.users--;
      if (job.users === 0 && this.jobs.get(key) === job) {
        this.jobs.delete(key);
        job.controller.abort();
      }
    }
  }

  private async load(track: Track, key: string, signal: AbortSignal): Promise<FinishedLyricsState> {
    let body: string | null;
    try {
      body = await fetchLyrics(track, this.fetchFile, AbortSignal.any([signal, AbortSignal.timeout(12_000)]));
    } catch (error) {
      signal.throwIfAborted();
      const cooldown = error instanceof ProviderUnavailable ? error.cooldownMs : 10_000;
      const retryAt = Date.now() + cooldown;
      this.db.prepare(
        "INSERT INTO lyrics_provider VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET retry_at = max(retry_at, excluded.retry_at)"
      ).run(retryAt);
      this.save(key, track.id, "unavailable", Math.max(Date.now() + temporaryTtlMs, retryAt), "", "");
      return "unavailable";
    }
    signal.throwIfAborted();
    const normalized = body ? normalizeLyric(body) : "";
    const state = normalized ? "indexed" : "missing";
    this.save(key, track.id, state, normalized ? 0 : Date.now() + missingTtlMs, body ?? "", normalized);
    return state;
  }

  private save(key: string, trackId: string, state: FinishedLyricsState, retryAt: number, body: string, normalized: string) {
    this.db.transaction(() => {
      const row = this.db.prepare(
        "INSERT INTO lyric_cache (cache_key, track_id, state, retry_at, body) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT(cache_key) DO UPDATE SET state=excluded.state, retry_at=excluded.retry_at, body=excluded.body RETURNING id"
      ).get(key, trackId, state, retryAt, body) as { id: number };
      this.db.prepare("DELETE FROM lyrics_fts WHERE rowid=?").run(row.id);
      if (normalized) this.db.prepare("INSERT INTO lyrics_fts (rowid, normalized) VALUES (?, ?)").run(row.id, normalized);
      this.db.prepare("DELETE FROM lyrics_han WHERE rowid=?").run(row.id);
      const terms = hanTerms(normalized);
      if (terms) this.db.prepare("INSERT INTO lyrics_han (rowid, terms) VALUES (?, ?)").run(row.id, terms);
    })();
  }

  search(tracks: readonly Track[], query: string): LyricsHit[] {
    const phrase = normalizeLyric(query);
    if (!phrase || !tracks.length) return [];
    const useTrigram = Array.from(phrase).length >= 3;
    const shortHan = shortHanTerm(phrase);
    const sql = "SELECT c.track_id, c.body, f.normalized FROM lyric_cache AS c JOIN lyrics_fts AS f ON f.rowid=c.id " +
      (shortHan ? "JOIN lyrics_han AS h ON h.rowid=c.id WHERE lyrics_han MATCH ? "
        : useTrigram ? "WHERE lyrics_fts MATCH ? " : "WHERE instr(f.normalized, ?) > 0 ") +
      "AND c.cache_key IN (SELECT value FROM json_each(?))";
    const rows = this.db.prepare(sql).all(
      shortHan ?? (useTrigram ? '"' + phrase.replaceAll('"', '""') + '"' : phrase),
      this.keys(tracks),
    ) as { track_id: string; body: string; normalized: string }[];
    return rows.map((row) => ({ trackId: row.track_id, snippet: makeSnippet(row.body, row.normalized, phrase) }));
  }

  close(): void {
    for (const job of this.jobs.values()) job.controller.abort();
    this.jobs.clear();
    this.db.close();
  }
}
