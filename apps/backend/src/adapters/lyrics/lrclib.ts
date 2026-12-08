import type { Track } from "@stm/shared";
import { z } from "zod";
import { normalizeLyric } from "./text";

const recording = z.object({
  trackName: z.string(),
  artistName: z.string(),
  albumName: z.string(),
  duration: z.number().finite(),
  instrumental: z.boolean(),
  plainLyrics: z.string().nullable(),
  syncedLyrics: z.string().nullable(),
});
type Recording = z.infer<typeof recording>;

// An album qualifier can be the only indication that an otherwise identically
// titled track is a different performance, backing track, demo, or re-recording.
const variantAlbum = /\b(?:live|concert|unplugged|acoustic|remix(?:es)?|karaoke|instrumental|demo(?:s)?|session(?:s)?|tour|remaster(?:ed)?|radio edit|re-?recorded)\b|現場|现场|演唱會|演唱会|伴奏|不插電|不插电|重新錄製|重新录制/iu;

const headers = {
  Accept: "application/json",
  "User-Agent": "SpotifyTrackManager/0.1 (https://github.com/adha9990/spotify_track_manager)",
};

function name(value: string): string {
  return value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
}

export class ProviderUnavailable extends Error {
  constructor(readonly cooldownMs = 10_000) {
    super("LRCLIB lookup temporarily unavailable");
  }
}

function retryMs(response: Response): number {
  const header = response.headers.get("retry-after")?.trim();
  if (header && /^\d+$/u.test(header)) return Math.max(1000, Number(header) * 1000);
  if (header) {
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(1000, date - Date.now());
  }
  return response.status === 429 ? 60_000 : 10_000;
}

function plainFromLrc(lyrics: string): string {
  return lyrics.split(/\r?\n/u).map((line) =>
    line.replace(/^\s*\[[a-z]+:[^\]]*\]\s*$/iu, "")
      .replace(/(?:\[\d+:\d+(?:[.:]\d+)?\]|<\d+:\d+(?:[.:]\d+)?>)/gu, "")
      .trim()
  ).filter(Boolean).join("\n");
}

function lyricText(item: Recording): string {
  return item.plainLyrics?.trim() || plainFromLrc(item.syncedLyrics ?? "");
}

export async function fetchLyrics(track: Track, fetchFile: typeof fetch, signal: AbortSignal): Promise<string | null> {
  const artists = track.artists.map((v) => v.trim()).filter(Boolean);
  const primary = artists[0];
  const title = track.name.trim();
  const album = track.album.trim();
  const seconds = Math.round(track.durationMs / 1000);
  if (!primary || !title || seconds <= 0 || seconds > 3600) return null;
  // LRCLIB often stores only the primary artist for Spotify collaborations.
  const credits = [...new Set([artists.join(", "), primary])];
  const fullCredits = [artists.join(", "), artists.join(" & "), artists.join(" feat. ")].map(name);
  const matchesRecording = (item: Recording) =>
    name(item.trackName) === name(title) && Math.abs(item.duration - seconds) <= 2;
  for (const credit of credits) {
    const url = new URL("https://lrclib.net/api/get");
    url.searchParams.set("track_name", title);
    url.searchParams.set("artist_name", credit);
    if (album) url.searchParams.set("album_name", album);
    url.searchParams.set("duration", String(seconds));
    const response = await fetchFile(url, { headers, signal });
    if (response.status === 404) continue;
    if (!response.ok) throw new ProviderUnavailable(retryMs(response));
    const item = recording.parse(await response.json());
    if (!matchesRecording(item) || (album && name(item.albumName) !== name(album))) continue;
    const artist = name(item.artistName);
    if (!fullCredits.includes(artist) && !(album && artist === name(primary))) continue;
    if (item.instrumental) return null;
    const lyrics = lyricText(item);
    if (normalizeLyric(lyrics)) return lyrics;
  }

  // LRCLIB's search endpoint looks across releases. Use the title + artist
  // query only for discovery; verify each row against the supplied recording.
  const url = new URL("https://lrclib.net/api/search");
  url.searchParams.set("track_name", title);
  url.searchParams.set("artist_name", primary);
  const response = await fetchFile(url, { headers, signal });
  if (response.status === 404) return null;
  if (!response.ok) throw new ProviderUnavailable(retryMs(response));
  const candidates = recording.array().parse(await response.json());
  const texts = new Map<string, string>();
  for (const item of candidates) {
    if (!matchesRecording(item) || !fullCredits.includes(name(item.artistName))) continue;
    if (name(item.albumName) !== name(album) &&
        (!item.albumName.trim() || !album || variantAlbum.test(album) || variantAlbum.test(item.albumName))) continue;
    if (item.instrumental) return null;
    const lyrics = lyricText(item);
    const fingerprint = normalizeLyric(lyrics);
    if (fingerprint) texts.set(fingerprint, lyrics);
    if (texts.size > 1) return null;
  }
  return texts.values().next().value ?? null;
}
