import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SearchModelId, SemanticSearchMode, Track } from "@stm/shared";
import { afterEach, expect, it, vi } from "vitest";
import App from "../App";
import { useUi } from "../store/ui";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useUi.getState().setSearch("");
});

function track(id: string, name: string): Track {
  return { id, name, artists: ["演唱者"], album: "專輯", albumId: "album", isPlayable: true,
    popularity: 30, durationMs: 120_000, isrc: null, addedAt: null, releaseDate: null };
}

const words = track("words", "月台邊");
const sound = track("sound", "午夜樂團");
const titled = track("title", "鋼琴舊夢");
const entries = [titled, sound, words, sound].map((item, i) => ({ track: item, position: i + 1 }));
type Query = { source: string; q: string; mode: SemanticSearchMode };

async function openFixture(semantic: (query: Query, signal?: AbortSignal | null) => Promise<Response>,
  installed: SearchModelId[] = []) {
  const models = new Set(installed);
  const installs: string[] = [];
  vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
    if (path === "/api/status") return Response.json({ connected: true, user: "Tester", product: null });
    if (path === "/api/library") return Response.json({ tracks: [words], fetchedAt: "2026-12-08T00:00:00Z" });
    if (path === "/api/playlists") return Response.json({ playlists: [{ id: "night", name: "夜車", itemCount: 4 }] });
    if (path === "/api/playlists/night/items") return Response.json({ entries, skipped: 0 });
    if (path.startsWith("/api/models/")) {
      const id = path.split("/").at(-1) as SearchModelId;
      if (init?.method === "POST") { installs.push(id); models.add(id); }
      return Response.json({ state: models.has(id) ? "installed" : "absent", totalBytes: 2_000_000,
        downloadedBytes: models.has(id) ? 2_000_000 : 0, name: `測試模型 ${id}` });
    }
    if (path === "/api/song-search/index") return Response.json({ totalTracks: 3, indexedTracks: 3,
      missingTracks: 0, unavailableTracks: 0, pendingTracks: 0, running: false });
    if (path === "/api/song-search/query") {
      const { q } = JSON.parse(String(init?.body)) as Query;
      return Response.json({ results: q === "鋼琴" ? [{ trackId: words.id, snippet: "一架銀色的鋼琴" }] : [] });
    }
    if (path === "/api/song-search/semantic") return semantic(JSON.parse(String(init?.body)) as Query, init?.signal);
    return new Response(null, { status: 404 });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><App /></QueryClientProvider>);
  const user = userEvent.setup();
  const selector = await screen.findByRole("combobox", { name: "歌曲來源" });
  await screen.findByRole("option", { name: "夜車" });
  await user.selectOptions(selector, "night");
  const box = await screen.findByRole("searchbox", { name: "搜尋歌曲" });
  return { user, box, installs, selector };
}

const unavailable = { installed: false, coveredTracks: 0, results: [] };
const music = { installed: true, coveredTracks: 2, results: [{ trackId: sound.id, score: 0.02 }] };
const lyrics = { installed: true, coveredTracks: 3, results: [
  { trackId: words.id, score: 0.99, snippet: "半夜的火車已經離站" },
  { trackId: sound.id, score: 0.98, snippet: "鐵軌響起熟悉的拍子" },
] };

it("keeps literal lyrics available and installs each optional model only on its own request", async () => {
  const semantic = vi.fn(async ({ mode }: Query) => Response.json({ music: mode === "lyrics" ? unavailable : music,
    lyrics: mode === "music" ? unavailable : lyrics }));
  const { user, box, installs } = await openFixture(semantic);
  await user.type(box, "鋼琴");
  await screen.findByText("歌詞 · 一架銀色的鋼琴");
  await user.click(screen.getByRole("radio", { name: "歌曲聲音" }));
  const settings = await screen.findByRole("button", { name: "管理歌曲聲音模型" });
  expect(screen.queryByRole("link", { name: titled.name })).not.toBeInTheDocument();
  expect(semantic).not.toHaveBeenCalled();
  await user.click(settings);
  let dialog = within(screen.getByRole("dialog", { name: "模型管理" }));
  expect(dialog.getByRole("radio", { name: "歌曲聲音" })).toBeChecked();
  expect(installs).toEqual([]);
  await user.click(dialog.getByRole("button", { name: "下載並安裝模型" }));
  await dialog.findByText("模型已安裝。");
  await user.click(dialog.getByRole("button", { name: "關閉" }));
  expect(await screen.findAllByRole("link", { name: sound.name })).toHaveLength(2);
  expect(screen.getByText("歌曲聲音可比對 2 首")).toBeInTheDocument();
  expect(screen.queryByRole("link", { name: words.name })).not.toBeInTheDocument();
  expect(installs).toEqual(["music"]);
  await user.click(screen.getByRole("radio", { name: "歌詞" }));
  await screen.findByText("歌詞 · 一架銀色的鋼琴");
  expect(screen.queryByRole("link", { name: sound.name })).not.toBeInTheDocument();
  await user.clear(box);
  await user.type(box, "等不到的列車");
  await user.click(screen.getByRole("button", { name: "管理歌詞意涵模型" }));
  dialog = within(screen.getByRole("dialog"));
  await user.click(dialog.getByRole("button", { name: "下載並安裝模型" }));
  await dialog.findByText("模型已安裝。");
  await user.click(dialog.getByRole("button", { name: "關閉" }));
  expect(await screen.findByText("歌詞意涵 · 半夜的火車已經離站")).toBeVisible();
  expect(installs).toEqual(["music", "lyrics"]);
  await user.click(screen.getByRole("radio", { name: "全部" }));
  const table = within(screen.getByRole("table"));
  await screen.findAllByText("歌曲聲音 · 歌詞意涵 · 鐵軌響起熟悉的拍子");
  const rows = table.getAllByRole("row").slice(1);
  expect(rows.map((row) => within(row).getAllByRole("cell")[0]?.textContent)).toEqual(["2", "4", "3"]);
});

it("polls partial semantic coverage and drops late replies when the search or source changes", async () => {
  let polls = 0;
  let finishStale!: (value: Response) => void;
  let staleSignal: AbortSignal | null | undefined;
  const semantic = vi.fn(async ({ source, q }: Query, signal?: AbortSignal | null) => {
    if (q === "過期查詢") {
      staleSignal = signal;
      return new Promise<Response>((resolve) => { finishStale = resolve; });
    }
    const first = polls++ === 0;
    return Response.json({ music: unavailable, lyrics: source === "library" ? { ...unavailable, installed: true }
      : first ? { installed: true, coveredTracks: 0, pendingTracks: 2, results: [] } : lyrics });
  });
  const { user, box, selector, installs } = await openFixture(semantic, ["lyrics"]);
  await user.click(screen.getByRole("radio", { name: "歌詞" }));
  await user.type(box, "月夜旅人");
  await screen.findByText(/還有 2 首待建立索引/);
  await screen.findByText("歌詞意涵 · 半夜的火車已經離站", {}, { timeout: 3500 });
  await user.clear(box);
  await user.type(box, "過期查詢");
  await waitFor(() => expect(staleSignal).toBeDefined());
  await user.selectOptions(selector, "");
  await waitFor(() => expect(staleSignal?.aborted).toBe(true));
  await act(async () => { finishStale(Response.json({ music: unavailable, lyrics })); });
  expect(screen.getByRole("searchbox")).toHaveValue("");
  expect(screen.queryByText(/半夜的火車/)).not.toBeInTheDocument();
  expect(installs).toEqual([]);
});

it("keeps successful results from other channels when the audio catalog cannot be read", async () => {
  let failed = true;
  let lyricsRequests = 0;
  let musicRequests = 0;
  const { user, box, installs } = await openFixture(async ({ mode }) => {
    if (mode === "lyrics") return Response.json({ lyrics: { ...lyrics, coveredTracks: ++lyricsRequests === 1 ? 2 : 3,
      pendingTracks: lyricsRequests === 1 ? 1 : 0 }, music: unavailable });
    musicRequests++;
    return Response.json({ lyrics: unavailable, music: failed
      ? { ...music, results: [], pendingTracks: 3, error: "音訊索引暫時無法讀取。" } : music });
  }, ["lyrics", "music"]);
  await user.type(box, "深夜的月台");
  const retry = await screen.findByRole("button", { name: "重新比對歌曲聲音" });
  expect(screen.getByText("歌詞意涵 · 半夜的火車已經離站")).toBeVisible();
  await screen.findByText("歌詞意涵可比對 3 首", {}, { timeout: 3500 });
  expect([lyricsRequests, musicRequests]).toEqual([2, 1]);
  failed = false;
  await user.click(retry);
  await screen.findByText("歌曲聲音可比對 2 首");
  expect(screen.queryByText(/音訊索引暫時無法讀取/)).not.toBeInTheDocument();
  expect([lyricsRequests, musicRequests]).toEqual([2, 2]);
  expect(installs).toEqual([]);
});
