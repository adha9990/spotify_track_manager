import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Midi } from "@tonejs/midi/dist/Midi.js";
import type { HummingLanguage, Track } from "@stm/shared";
import type { MelodyCatalog, MelodyReference } from "../../ports/humming";
import index from "./catalog-index.json";
import annotations from "./catalog-languages.json";
import artistCredits from "./catalog-artist-ids.json";

const maximumMidiBytes = 512 * 1024;
const parallelDownloads = 4;

interface ScoreFile {
  blob: string;
  url: string;
  pop: boolean;
  language: HummingLanguage;
}

function rawUrl(source: string[], path: string) {
  return `https://raw.githubusercontent.com/${source.join("/")}/${path}`;
}

function normalize(text: string) {
  return text.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");
}

const languages = new Map<string, HummingLanguage>();
for (const [key, record] of Object.entries(annotations)) {
  if (record.language === "zh" || record.language === "en") languages.set(key, record.language);
}

// A title/artist pair shared by multiple transcriptions is ambiguous. Keep it unavailable.
const byTitleAndArtist = new Map<string, ScoreFile | null>();
const byTrackId = new Map<string, ScoreFile>();
const byArtistId = new Map(Object.entries(artistCredits).map(([id, artist]) => [id, artist.name]));
function registerCredit(title: string, artist: string, source: ScoreFile) {
  const key = `${normalize(title)}\0${normalize(artist)}`;
  const existing = byTitleAndArtist.get(key);
  byTitleAndArtist.set(key, existing === undefined || existing?.blob === source.blob ? source : null);
}
for (const [id, entry] of Object.entries(index.billboard)) {
  const source: ScoreFile = { blob: entry.blob, url: rawUrl(index.billboardSource, entry.path),
    pop: false, language: languages.get(id) ?? "unknown" };
  byTrackId.set(id, source);
  registerCredit(entry.title, entry.artist, source);
}
for (const entry of index.pop) {
  const source: ScoreFile = { blob: entry.blob, url: rawUrl(index.popSource, `POP909/${entry.id}/${entry.id}.mid`),
    pop: true, language: languages.get(`POP909/${entry.id}`) ?? "unknown" };
  for (const title of entry.titles) {
    for (const artist of entry.artists) registerCredit(title, artist, source);
  }
}

// The same composition on a live/remix/instrumental release can differ substantially.
const differentArrangement = /(?:\b(?:live|remix|acoustic|instrumental|karaoke|demo|cover|medley|unplugged)\b|演唱[會会]|現場|现场|伴奏|重混|翻唱|不插電|不插电)/iu;

function fileForTrack(track: Track) {
  const exact = byTrackId.get(track.id);
  if (exact) return exact;
  if (track.artists.length !== 1 || differentArrangement.test(track.name) || differentArrangement.test(track.album)) return;
  const performer = (track.primaryArtistId && byArtistId.get(track.primaryArtistId)) || track.artists[0]!;
  return byTitleAndArtist.get(`${normalize(track.name)}\0${normalize(performer)}`) ?? undefined;
}

function validBlob(file: ScoreFile, bytes: Buffer) {
  // Verify the content against the pinned upstream Git object, including the Git blob header.
  return bytes.length <= maximumMidiBytes && createHash("sha1").update(`blob ${bytes.length}\0`)
    .update(bytes).digest("hex") === file.blob;
}

function parseReference(file: ScoreFile, bytes: Buffer): MelodyReference | undefined {
  let midi: Midi;
  try {
    midi = new Midi(bytes);
  } catch {
    // A verified upstream blob in an unsupported MIDI format cannot supply a melody.
    return;
  }
  const pitched = midi.tracks.filter((t) => t.notes.length && !t.instrument.percussion);
  const melody = file.pop ? pitched.find((t) => t.name.trim().toUpperCase() === "MELODY")
    : pitched.length === 1 ? pitched[0] : undefined;
  if (!melody) return;
  const notes = melody.notes.filter((n) => n.duration > 0).map((n) =>
    [n.time, n.time + n.duration, n.midi] as const);
  if (notes.length === 0) return;
  return { key: file.blob, language: file.language, notes };
}

export async function loadReference(cacheDir: string, file: ScoreFile, fetchFile: typeof fetch) {
  const filename = join(cacheDir, file.blob + ".mid");
  const cached = await readFile(filename).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (cached && validBlob(file, cached)) return parseReference(file, cached);
  const response = await fetchFile(file.url, { signal: AbortSignal.timeout(20_000) });
  if (!response.ok) throw new Error(`旋律曲庫暫時無法下載（HTTP ${response.status}）。請稍後重試。`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!validBlob(file, bytes)) throw new Error("下載的旋律曲譜未通過完整性檢查。請重試。");
  const reference = parseReference(file, bytes);
  await mkdir(cacheDir, { recursive: true });
  const temp = filename + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, bytes, { flag: "wx" });
    await rename(temp, filename);
  } finally {
    await rm(temp, { force: true });
  }
  return reference;
}

type ScoreJob = { callers: Set<AbortSignal | undefined>; promise: Promise<MelodyReference | undefined> };

export function createMelodyCatalog(cacheRoot: string, fetchFile: typeof fetch = fetch): MelodyCatalog {
  const cacheDir = join(cacheRoot, "scores");
  const unsupported = new Set<string>();
  const pending = new Map<string, ScoreJob>();
  const queue: (() => void)[] = [];
  let active = 0;

  function match(tracks: readonly Track[]) {
    const matches = new Map<string, ScoreFile>();
    for (const track of tracks) {
      const file = fileForTrack(track);
      if (file && !unsupported.has(file.blob)) matches.set(track.id, file);
    }
    return matches;
  }

  function get(file: ScoreFile, signal?: AbortSignal) {
    const shared = pending.get(file.blob);
    if (shared) {
      shared.callers.add(signal);
      return shared.promise;
    }
    const callers = new Set([signal]);
    const promise = (async () => {
      if (active < parallelDownloads) active++;
      else await new Promise<void>((resume) => queue.push(resume));
      try {
        // A cancelled request may still share this file with a different active request.
        if (![...callers].some((caller) => !caller?.aborted)) return;
        const reference = await loadReference(cacheDir, file, fetchFile);
        if (!reference) unsupported.add(file.blob);
        return reference;
      } finally {
        pending.delete(file.blob);
        const next = queue.shift();
        if (next) next();
        else active--;
      }
    })();
    pending.set(file.blob, { callers, promise });
    return promise;
  }

  return {
    identify(tracks) {
      const sources = match(tracks);
      return new Map(Array.from(sources, ([id, file]) => [id, { key: file.blob, language: file.language }]));
    },
    async lookup(tracks, signal) {
      signal?.throwIfAborted();
      const matches = match(tracks);
      const entries = matches.entries();
      const references = new Map<string, MelodyReference>();
      const unavailableTrackIds = new Set<string>();
      async function worker() {
        for (const [id, file] of entries) {
          signal?.throwIfAborted();
          try {
            const reference = await get(file, signal);
            if (reference) references.set(id, reference);
          } catch {
            unavailableTrackIds.add(id);
          }
        }
      }
      const workers = Promise.all(Array.from({ length: Math.min(parallelDownloads, matches.size) }, worker));
      if (signal) {
        let onAbort: (() => void) | undefined;
        const abort = new Promise<never>((_, reject) => {
          onAbort = () => reject(signal.reason);
          signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
          await Promise.race([workers, abort]);
        } finally {
          if (onAbort) signal.removeEventListener("abort", onAbort);
        }
        signal.throwIfAborted();
      } else {
        await workers;
      }
      return { references, unavailableTrackIds };
    },
  };
}
