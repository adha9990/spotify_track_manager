import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { HummingSearch } from "../components/HummingSearch";
import { SearchModelSettings } from "../components/SearchModelSettings";
import { decodeHummingFile } from "../lib/humming-audio";
import { useHummingRecorder } from "../hooks/useHummingRecorder";

const playlist = { id: "myList", name: "練唱歌單", itemCount: 3 };
const match = {
  track: { id: "song", name: "合唱曲", artists: ["甲", "乙"], album: "", albumId: "",
    isPlayable: true, popularity: 0, isrc: null, addedAt: null, releaseDate: null, durationMs: 180000 },
  positions: [1, 3], offsetSeconds: 67, score: 0.9, language: "zh",
};
const response = { totalTracks: 2, coveredTracks: 1, eligibleTracks: 1, unavailableTracks: 0, unknownLanguageTracks: 0, results: [match] };
const modelBytes = 20_700_000;
const absentModel = { state: "absent", downloadedBytes: 0, totalBytes: modelBytes };
const installedModel = { state: "installed", downloadedBytes: modelBytes, totalBytes: modelBytes };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, "mediaDevices");
});

async function openSearch(autoRecord = false) {
  const user = userEvent.setup();
  const client = new QueryClient();
  client.setQueryData(["search-model", "humming"], installedModel);
  render(<StrictMode><QueryClientProvider client={client}>
    <HummingSearch playlist={playlist} disabled={false} startRecordingOnOpen={autoRecord} />
  </QueryClientProvider></StrictMode>);
  await user.click(screen.getByRole("button", { name: autoRecord ? "錄音找歌" : "哼唱找歌" }));
  return user;
}

function renderModelControls() {
  render(<QueryClientProvider client={new QueryClient()}>
    <SearchModelSettings />
    <HummingSearch playlist={playlist} disabled={false} startRecordingOnOpen />
  </QueryClientProvider>);
  return userEvent.setup();
}

it("requires an explicit download, shares progress with settings and waits for a fresh microphone click after install", async () => {
  const permission = vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] }));
  microphone(permission);
  let model = absentModel;
  const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/models/humming") {
      if (init?.method === "POST") model = { ...absentModel, state: "installing", downloadedBytes: modelBytes / 4 };
      return Response.json(model);
    }
    return Response.json({ totalTracks: 2, coveredTracks: 1 });
  });
  vi.stubGlobal("fetch", fetcher);
  const user = renderModelControls();
  await user.click(screen.getByRole("button", { name: "錄音找歌" }));
  await screen.findByRole("button", { name: "下載並安裝模型" });
  expect(screen.getByRole("button", { name: "開始錄音" })).toBeDisabled();
  expect(screen.getByLabelText("哼唱音檔")).toBeDisabled();
  expect(fetcher.mock.calls.every(([url, init]) => url === "/api/models/humming" && init?.method !== "POST")).toBe(true);
  await user.click(screen.getByRole("button", { name: "下載並安裝模型" }));
  expect(await screen.findByRole("progressbar", { name: "模型下載進度" })).toHaveValue(modelBytes / 4);
  expect(screen.getByText(/25%/)).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "關閉" }));
  await user.click(screen.getByRole("button", { name: "模型管理" }));
  await screen.findByRole("progressbar");
  await user.click(screen.getByRole("button", { name: "關閉" }));
  await user.click(screen.getByRole("button", { name: "錄音找歌" }));
  await screen.findByRole("progressbar");
  model = installedModel;
  await waitFor(() => expect(screen.getByLabelText("哼唱音檔")).toBeEnabled(), { timeout: 3_000 });
  expect(permission).not.toHaveBeenCalled();
  expect(fetcher.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  await user.click(screen.getByRole("button", { name: "開始錄音" }));
  await screen.findByRole("button", { name: "停止錄音並搜尋" });
  expect(permission).toHaveBeenCalledOnce();
});

it("rechecks a failed status read without installing and only retries failed downloads on request", async () => {
  let failStatus = true;
  let installations = 0;
  let model = absentModel;
  vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
    if (failStatus) return Response.json({ error: "offline" }, { status: 503 });
    if (init?.method === "POST") {
      installations++;
      model = installations === 1 ? { ...absentModel, state: "error" } : installedModel;
    }
    return Response.json(model);
  });
  const user = renderModelControls();
  await user.click(screen.getByRole("button", { name: "模型管理" }));
  failStatus = false;
  await user.click(await screen.findByRole("button", { name: "重新檢查模型" }));
  expect(installations).toBe(0);
  await user.click(await screen.findByRole("button", { name: "下載並安裝模型" }));
  await screen.findByText("模型安裝失敗。");
  await user.click(screen.getByRole("button", { name: "關閉" }));
  await user.click(screen.getByRole("button", { name: "模型管理" }));
  const retry = await screen.findByRole("button", { name: "重試安裝" });
  expect(installations).toBe(1);
  await user.click(retry);
  expect(await screen.findByText(/模型已安裝/)).toBeInTheDocument();
  expect(installations).toBe(2);
});

it.each([false, true])("preserves only an active mic gesture while checking a previously installed model (close=%s)", async (close) => {
  let resolveStatus!: (response: Response) => void;
  const check = new Promise<Response>((resolve) => { resolveStatus = resolve; });
  vi.stubGlobal("fetch", (url: string) => url === "/api/models/humming" ? check
    : Promise.resolve(Response.json({ totalTracks: 2, coveredTracks: 1 })));
  const permission = vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] }));
  microphone(permission);
  const user = renderModelControls();
  await user.click(screen.getByRole("button", { name: "錄音找歌" }));
  expect(await screen.findByText("正在檢查哼唱辨識模型…")).toBeInTheDocument();
  expect(permission).not.toHaveBeenCalled();
  if (close) await user.click(screen.getByRole("button", { name: "關閉" }));
  await act(async () => { resolveStatus(Response.json(installedModel)); });
  if (close) {
    await user.click(screen.getByRole("button", { name: "模型管理" }));
    await screen.findByText(/模型已安裝/);
    expect(permission).not.toHaveBeenCalled();
  } else {
    await screen.findByRole("button", { name: "停止錄音並搜尋" });
    expect(permission).toHaveBeenCalledOnce();
  }
});

function recording(name: string) {
  const file = new File(["clip"], name, { type: "audio/wav" });
  // jsdom File lacks the browser's Blob.arrayBuffer implementation.
  Object.defineProperty(file, "arrayBuffer", { value: async () => new ArrayBuffer(4) });
  return file;
}

function decoder(frames = 16000) {
  const channels = [new Float32Array(frames).fill(1), new Float32Array(frames)];
  const decode = vi.fn(async () => ({
    length: frames, numberOfChannels: 2, getChannelData: (index: number) => channels[index],
  }));
  vi.stubGlobal("OfflineAudioContext", class {
    constructor(_channels: number, _length: number, rate: number) { expect(rate).toBe(8000); }
    decodeAudioData = decode;
  });
  return decode;
}

it("converts the downmixed query to little-endian 8 kHz PCM and rejects out-of-range clips", async () => {
  const signal = new AbortController().signal;
  decoder();
  const pcm = await decodeHummingFile(recording("a.wav"), signal);
  expect(pcm.byteLength).toBe(32000);
  expect([...new Uint8Array(pcm, 0, 2)]).toEqual([0, 64]);
  for (const frames of [15999, 240001]) {
    decoder(frames);
    await expect(decodeHummingFile(recording("a.wav"), signal)).rejects.toMatchObject({
      message: expect.stringContaining("2 至 30 秒"),
    });
  }
  decoder(240160);
  expect((await decodeHummingFile(recording("mic.m4a"), signal, "microphone")).byteLength).toBe(480000);
});

function microphone(getUserMedia: () => Promise<unknown>, mimeType = "audio/mp4") {
  Object.defineProperty(navigator, "mediaDevices", { value: { getUserMedia }, configurable: true });
  vi.stubGlobal("MediaRecorder", class {
    mimeType = mimeType;
    state = "inactive";
    onstop: (() => void) | null = null;
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    start() { this.state = "recording"; }
    stop() {
      this.state = "inactive";
      queueMicrotask(() => {
        this.ondataavailable?.({ data: new Blob(["audio"], { type: mimeType }) });
        this.onstop?.();
      });
    }
  });
}

it("starts recording from one click, waits for stop and automatically searches", async () => {
  const trackStop = vi.fn();
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [{ stop: trackStop }] }));
  microphone(getUserMedia);
  decoder();
  vi.stubGlobal("File", class extends File { override async arrayBuffer() { return new ArrayBuffer(4); } });
  let now = 1000;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const post = vi.fn(async () => Response.json(response));
  vi.stubGlobal("fetch", (_path: string, init?: RequestInit) => init?.method === "POST"
    ? post() : Promise.resolve(Response.json({ totalTracks: 2, coveredTracks: 1 })));
  const user = await openSearch(true);
  const stop = await screen.findByRole("button", { name: "停止錄音並搜尋" });
  expect(getUserMedia).toHaveBeenCalledTimes(1);
  expect(post).not.toHaveBeenCalled();
  now += 2500;
  await user.click(stop);
  expect(await screen.findByRole("link", { name: "合唱曲" })).toBeInTheDocument();
  expect(post).toHaveBeenCalledTimes(1);
  expect(trackStop).toHaveBeenCalledTimes(1);
});

it("discards a late permission grant after closing without capturing or posting", async () => {
  let allow!: (stream: unknown) => void;
  const stop = vi.fn();
  microphone(() => new Promise((resolve) => { allow = resolve; }));
  const fetcher = vi.fn(async () => Response.json({ totalTracks: 2, coveredTracks: 1 }));
  vi.stubGlobal("fetch", fetcher);
  const user = await openSearch(true);
  await screen.findByText("等待麥克風權限…");
  await user.click(screen.getByRole("button", { name: "關閉" }));
  await act(async () => { allow({ getTracks: () => [{ stop }] }); });
  expect(stop).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("keeps file search available after a denied microphone request", async () => {
  decoder();
  microphone(async () => { throw new DOMException("denied", "NotAllowedError"); });
  vi.stubGlobal("fetch", async (_path: string, init?: RequestInit) => Response.json(
    init?.method === "POST" ? response : { totalTracks: 2, coveredTracks: 1 },
  ));
  const user = await openSearch(true);
  expect(await screen.findByRole("alert")).toHaveTextContent("麥克風權限未開啟");
  await user.upload(screen.getByLabelText("哼唱音檔"), recording("upload.wav"));
  expect(await screen.findByRole("link", { name: "合唱曲" })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("releases an open microphone if the coverage check finds no searchable tracks", async () => {
  const stop = vi.fn();
  microphone(async () => ({ getTracks: () => [{ stop }] }));
  let reportCoverage!: (response: Response) => void;
  vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => { reportCoverage = resolve; }));
  await openSearch(true);
  await screen.findByRole("button", { name: "停止錄音並搜尋" });
  await act(async () => { reportCoverage(Response.json({ totalTracks: 2, coveredTracks: 0 })); });
  await screen.findByText("這張歌單目前沒有可比對的旋律資料。");
  await waitFor(() => expect(stop).toHaveBeenCalledOnce());
  expect(screen.getByRole("button", { name: "開始錄音" })).toBeDisabled();
});

it("stopping before two seconds releases the microphone and does not post a query", async () => {
  const stop = vi.fn();
  microphone(async () => ({ getTracks: () => [{ stop }] }));
  const fetcher = vi.fn(async () => Response.json({ totalTracks: 2, coveredTracks: 1 }));
  vi.stubGlobal("fetch", fetcher);
  const user = await openSearch(true);
  await user.click(await screen.findByRole("button", { name: "停止錄音並搜尋" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("至少 2 秒");
  expect(stop).toHaveBeenCalledOnce();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

it("automatically stops at the recording limit using elapsed time and the recorder's actual codec", async () => {
  vi.useFakeTimers();
  const stop = vi.fn();
  microphone(async () => ({ getTracks: () => [{ stop }] }), "audio/webm;codecs=opus");
  const complete = vi.fn<(file: File) => void>();
  const { result } = renderHook(() => useHummingRecorder(complete));
  await act(async () => { await result.current.start(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(29_000); });
  expect(result.current.state).toEqual({ kind: "recording", seconds: 29 });
  expect(complete).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  expect(complete).toHaveBeenCalledOnce();
  expect(complete.mock.calls[0]?.[0].type).toBe("audio/webm;codecs=opus");
  expect(stop).toHaveBeenCalledOnce();
  expect(result.current.state.kind).toBe("idle");
});

it("searches after upload, shows playlist occurrences and sends edited filters without decoding again", async () => {
  const decode = decoder();
  const request = vi.fn(async (_path: string, _init?: RequestInit) => Response.json(response));
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => init?.method === "POST"
    ? request(path, init) : Promise.resolve(Response.json({ totalTracks: 2, coveredTracks: 1 })));
  const user = await openSearch();
  expect(await screen.findByText("旋律資料涵蓋 1 / 2 首不重複曲目。")).toBeInTheDocument();
  await user.upload(screen.getByLabelText("哼唱音檔"), recording("a.wav"));
  expect(await screen.findByText("旋律資料涵蓋 1 / 2 首不重複曲目，本次已比對 1 首。")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "合唱曲" })).toHaveAttribute("href", "https://open.spotify.com/track/song");
  expect(screen.getByRole("listitem")).toHaveTextContent("旋律相似度 0.90");
  expect(screen.getByText("歌單位置 1、3 · 參考旋律起點 1:07")).toBeInTheDocument();
  expect(request.mock.calls[0]?.[1]?.body).toBeInstanceOf(ArrayBuffer);
  expect(request.mock.calls[0]?.[1]?.headers).toEqual({ "Content-Type": "application/octet-stream" });
  await user.type(screen.getByRole("textbox", { name: "演出藝人" }), "乙");
  await user.selectOptions(screen.getByRole("combobox", { name: "演唱語言" }), "zh");
  await user.click(screen.getByRole("button", { name: "重新搜尋" }));
  expect(request.mock.lastCall?.[0]).toBe("/api/playlists/myList/humming?artist=%E4%B9%99&language=zh");
  expect(decode).toHaveBeenCalledTimes(1);
});

it("preserves the supplied ranking and displays bounded scores for every candidate", async () => {
  decoder();
  const results = [1.01, 0.083, -0.01].map((score, index) => ({
    ...match, score, track: { ...match.track, id: String(index), name: `歌曲${index + 1}` }, positions: [index + 1],
  }));
  vi.stubGlobal("fetch", (_path: string, init?: RequestInit) => Promise.resolve(Response.json(
    init?.method === "POST" ? { totalTracks: 3, coveredTracks: 3, eligibleTracks: 3, results }
      : { totalTracks: 3, coveredTracks: 3 },
  )));
  const user = await openSearch();
  await screen.findByText("旋律資料涵蓋 3 / 3 首不重複曲目。");
  await user.upload(screen.getByLabelText("哼唱音檔"), recording("a.wav"));
  const items = await screen.findAllByRole("listitem");
  expect(items.map((item) => item.textContent)).toEqual([
    expect.stringMatching(/歌曲1.*旋律相似度 1\.00/), expect.stringMatching(/歌曲2.*旋律相似度 0\.08/),
    expect.stringMatching(/歌曲3.*旋律相似度 0\.00/),
  ]);
});

it("cancels a superseded recording and keeps a late response out of the new results", async () => {
  decoder();
  let finishFirst: (response: Response) => void = () => undefined;
  const pending = new Promise<Response>((resolve) => { finishFirst = resolve; });
  const request = vi.fn((_path: string, _init?: RequestInit) => pending);
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => init?.method === "POST"
    ? request(path, init) : Promise.resolve(Response.json({ totalTracks: 2, coveredTracks: 1 })));
  const user = await openSearch();
  await screen.findByText("旋律資料涵蓋 1 / 2 首不重複曲目。");
  const input = screen.getByLabelText("哼唱音檔");
  fireEvent.change(input, { target: { files: [recording("first.wav")] } });
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  request.mockResolvedValueOnce(Response.json({ ...response, coveredTracks: 0, eligibleTracks: 0, results: [] }));
  fireEvent.change(input, { target: { files: [recording("second.wav")] } });
  expect(await screen.findByText("這張歌單目前沒有可比對的旋律資料。")).toBeInTheDocument();
  expect(request.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
  await act(async () => { finishFirst(Response.json(response)); });
  expect(screen.queryByRole("link", { name: "合唱曲" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "關閉" }));
  expect(request.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
  expect(screen.getByRole("button", { name: "哼唱找歌" })).toHaveFocus();
});

it("retries a failed coverage check and disables upload for an uncovered playlist", async () => {
  const request = vi.fn().mockResolvedValueOnce(Response.json({ error: "離線" }, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ totalTracks: 3, coveredTracks: 0 }));
  vi.stubGlobal("fetch", request);
  const user = await openSearch();
  await user.click(await screen.findByRole("button", { name: "重新檢查" }));
  expect(await screen.findByText("旋律資料涵蓋 0 / 3 首不重複曲目。")).toBeInTheDocument();
  expect(screen.getByLabelText("哼唱音檔")).toBeDisabled();
  expect(request.mock.calls.map(([url]) => url)).toEqual(Array(2).fill("/api/playlists/myList/humming"));
});

it("distinguishes an unusable hum, an unmatched melody and an empty filtered set", async () => {
  decoder();
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ totalTracks: 2, coveredTracks: 1 }))
    .mockResolvedValueOnce(Response.json({ error: "錄音中聽不到清楚的旋律。" }, { status: 422 }))
    .mockResolvedValueOnce(Response.json({ ...response, results: [] }))
    .mockResolvedValueOnce(Response.json({ ...response, eligibleTracks: 0, unknownLanguageTracks: 1, results: [] }));
  vi.stubGlobal("fetch", request);
  const user = await openSearch();
  await screen.findByText("旋律資料涵蓋 1 / 2 首不重複曲目。");
  await user.upload(screen.getByLabelText("哼唱音檔"), recording("a.wav"));
  expect(await screen.findByRole("alert")).toHaveTextContent("錄音中聽不到清楚的旋律。");
  await user.upload(screen.getByLabelText("哼唱音檔"), recording("b.wav"));
  await screen.findByText(/沒有找到夠接近的旋律/);
  await user.selectOptions(screen.getByRole("combobox", { name: "演唱語言" }), "en");
  await user.click(screen.getByRole("button", { name: "重新搜尋" }));
  await screen.findByText(/沒有符合篩選條件的曲目/);
  expect(screen.getByText(/1 首因演唱語言未知而略過/)).toBeInTheDocument();
});

it("shows temporary failures and language exclusions alongside partial matches", async () => {
  decoder();
  const request = vi.fn()
    .mockResolvedValueOnce(Response.json({ totalTracks: 3, coveredTracks: 3 }))
    .mockResolvedValueOnce(Response.json({ ...response, totalTracks: 3, coveredTracks: 3,
      eligibleTracks: 1, unavailableTracks: 1, unknownLanguageTracks: 1 }));
  vi.stubGlobal("fetch", request);
  const user = await openSearch();
  await screen.findByText("旋律資料涵蓋 3 / 3 首不重複曲目。");
  await user.selectOptions(screen.getByRole("combobox", { name: "演唱語言" }), "zh");
  await user.upload(screen.getByLabelText("哼唱音檔"), recording("a.wav"));
  expect(await screen.findByRole("link", { name: "合唱曲" })).toBeInTheDocument();
  expect(screen.getByText(/本次已比對 1 首/)).toBeInTheDocument();
  expect(screen.getByText(/另有 1 首符合條件的歌曲暫時無法比對/)).toBeInTheDocument();
  expect(screen.getByText(/另有 1 首因演唱語言未知而略過/)).toBeInTheDocument();
});
