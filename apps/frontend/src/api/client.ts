import {
  ClapAudioVectorsSchema,
  HistoryBatchSchema, HummingCoverageSchema, HummingModelStatusSchema, HummingSearchResponseSchema, LibrarySchema, PlaylistContentsSchema, PlaylistSummarySchema,
  SearchResultSchema, SongSearchProgressSchema, SongSearchResponseSchema, SongSemanticSearchResponseSchema,
  WebPlaybackTokenSchema, type PlayTrackRequest, type SearchModelId, type SemanticSearchMode,
} from "@stm/shared";
import { z } from "zod";

// Thin typed wrapper over the local backend (vite proxies /api → 127.0.0.1:8765).
// Every call throws on a non-2xx so TanStack Query surfaces it as an error state.

export interface Status {
  connected: boolean;
  user: string | null;
  product: string | null;
  error?: string;
}

export class RequestError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const ErrorBody = z.object({ error: z.string().optional(), message: z.string().optional() });
const PlaylistList = z.object({ playlists: z.array(PlaylistSummarySchema) });
const HistoryList = z.object({ batches: z.array(HistoryBatchSchema) });
const SearchResults = z.object({ results: z.array(SearchResultSchema) });

async function json<T>(input: string, init?: RequestInit): Promise<T> {
  const res = await fetch(input, {
    ...init,
    headers: { "Content-Type": "application/json", ...init?.headers },
  });
  if (!res.ok) {
    const detail = ErrorBody.safeParse(await res.json().catch(() => null));
    const message = detail.success ? detail.data.message ?? detail.data.error : undefined;
    throw new RequestError(res.status, message ?? `連線失敗（${res.status}）`);
  }
  return (await res.json()) as T;
}

export const getStatus = () => json<Status>("/api/status");

export const fetchClapVectors = async (ids: string[], signal: AbortSignal) =>
  ClapAudioVectorsSchema.parse(await json<unknown>("/api/song-search/audio-vectors", {
    method: "POST", body: JSON.stringify({ ids }), signal,
  }));

export const logout = () =>
  json<{ ok: boolean }>("/api/auth/logout", { method: "POST", body: "{}" });

export const getPlaylists = async () =>
  PlaylistList.parse(await json<unknown>("/api/playlists")).playlists;

export const getPlaylist = async (id: string) =>
  PlaylistContentsSchema.parse(await json<unknown>(`/api/playlists/${encodeURIComponent(id)}/items`));

export interface HummingFilters {
  artist: string;
  language: "" | "zh" | "en";
}

export const getSearchModelStatus = async (id: SearchModelId, signal: AbortSignal) =>
  HummingModelStatusSchema.parse(await json<unknown>(`/api/models/${id}`, { signal }));

export const installSearchModel = async (id: SearchModelId) =>
  HummingModelStatusSchema.parse(await json<unknown>(`/api/models/${id}`, { method: "POST", body: "{}" }));

export const searchSongSemantics = async (source: string, q: string, mode: SemanticSearchMode, signal: AbortSignal) =>
  SongSemanticSearchResponseSchema.parse(await json<unknown>("/api/song-search/semantic", {
    method: "POST", body: JSON.stringify({ source, q, mode }), signal,
  }));

function hummingPath(id: string) {
  return id ? `/api/playlists/${encodeURIComponent(id)}/humming` : "/api/library/humming";
}

export async function getHummingCoverage(id: string, signal: AbortSignal) {
  return HummingCoverageSchema.parse(await json<unknown>(hummingPath(id), { signal }));
}

export async function searchPlaylistHumming(id: string, pcm: ArrayBuffer, filters: HummingFilters, signal: AbortSignal) {
  const query = new URLSearchParams();
  if (filters.artist.trim()) query.set("artist", filters.artist.trim());
  if (filters.language) query.set("language", filters.language);
  const path = hummingPath(id);
  return HummingSearchResponseSchema.parse(await json<unknown>(query.size ? `${path}?${query}` : path, {
    method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: pcm, signal,
  }));
}

export const startSongSearchIndex = async (source: string, refresh: boolean, signal: AbortSignal) =>
  SongSearchProgressSchema.parse(await json<unknown>("/api/song-search/index", {
    method: "POST", body: JSON.stringify({ source, refresh }), signal,
  }));

export const getSongSearchProgress = async (source: string, signal: AbortSignal) =>
  SongSearchProgressSchema.parse(await json<unknown>(`/api/song-search/index?source=${encodeURIComponent(source)}`, { signal }));

export const searchSongLyrics = async (source: string, q: string, signal: AbortSignal) =>
  SongSearchResponseSchema.parse(await json<unknown>("/api/song-search/query", {
    method: "POST", body: JSON.stringify({ source, q }), signal,
  }));

export const getLibrary = async (refresh = false) =>
  LibrarySchema.parse(await json<unknown>(`/api/library${refresh ? "?refresh=1" : ""}`));

export const deleteTracks = (ids: string[]) =>
  json<{ deleted: number }>("/api/tracks/delete", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });

export const addTracks = (ids: string[]) =>
  json<{ added: number }>("/api/tracks/add", {
    method: "POST",
    body: JSON.stringify({ ids }),
  });

export const searchTracks = async (q: string, signal: AbortSignal) =>
  SearchResults.parse(await json<unknown>(`/api/search?q=${encodeURIComponent(q)}`, { signal })).results;

export const playTrack = (request: PlayTrackRequest) =>
  json<{ ok: boolean }>("/api/play", { method: "POST", body: JSON.stringify(request) });

export const pauseWebPlayback = (deviceId: string, signal: AbortSignal) =>
  json<{ ok: boolean }>("/api/playback", { method: "POST", body: JSON.stringify({ action: "pause", deviceId }), signal });

export async function getWebPlaybackToken(signal: AbortSignal): Promise<string> {
  const response = await json<unknown>("/api/playback/token", {
    method: "POST", body: "{}", cache: "no-store", signal,
  });
  return WebPlaybackTokenSchema.parse(response).accessToken;
}

export const getHistory = async () =>
  HistoryList.parse(await json<unknown>("/api/history")).batches;

export const undoBatch = (batchId: string) =>
  json<{ undone: number }>("/api/history/undo", {
    method: "POST",
    body: JSON.stringify({ batchId }),
  });
