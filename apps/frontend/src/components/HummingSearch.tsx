import type { HummingLanguage, HummingSearchResponse, PlaylistSummary } from "@stm/shared";
import { useEffect, useId, useRef, useState } from "react";
import { useHummingRecorder } from "../hooks/useHummingRecorder";
import { useSearchModel } from "../hooks/useSearchModel";
import { useHummingSearch } from "../hooks/useHummingSearch";
import { formatDuration } from "../lib/format";
import { Dialog } from "./Dialog";
import { SearchModelPanel } from "./SearchModelSettings";
import { Button } from "./primitives";

const inputStyle = "mt-1 w-full rounded-md border border-stone-300 bg-white px-2 py-1.5 text-sm text-ink focus-visible:outline-accent";

export function HummingSearch({ playlist, disabled, startRecordingOnOpen = false }: {
  playlist: PlaylistSummary; disabled: boolean; startRecordingOnOpen?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const awaitingInitialStatus = useRef(false);
  const upload = useRef<HTMLInputElement>(null);
  const audioHint = useId();
  const [clip, setClip] = useState<{ file: File; source: "upload" | "microphone" } | null>(null);
  const [artist, setArtist] = useState("");
  const [language, setLanguage] = useState<Exclude<HummingLanguage, "unknown"> | "">("");
  const model = useSearchModel("humming", !disabled || open);
  const { state, search, coverage, reset } = useHummingSearch(playlist.id, open && model.ready);
  const summary = state.kind === "done" ? state.data : coverage.data;
  const noCoverage = summary?.coveredTracks === 0;
  const canUpload = model.ready && !coverage.isPending && !noCoverage;
  const sourceName = playlist.id ? "這張歌單" : "收藏中";
  const recorder = useHummingRecorder((file) => {
    if (!model.ready || noCoverage) return;
    setClip({ file, source: "microphone" });
    void search(file, { artist, language }, "microphone");
  });
  const recordingActive = ["requesting", "recording", "finishing"].includes(recorder.state.kind);
  const cancelRecording = recorder.cancel;
  useEffect(() => {
    if ((!model.ready || noCoverage) && recordingActive) cancelRecording();
  }, [cancelRecording, model.ready, noCoverage, recordingActive]);

  function startRecording() {
    reset();
    setClip(null);
    if (upload.current) upload.current.value = "";
    void recorder.start();
  }
  function closePanel() {
    awaitingInitialStatus.current = false;
    cancelRecording();
    reset();
    setClip(null);
    setArtist("");
    setLanguage("");
    setOpen(false);
  }

  function openPanel() {
    setOpen(true);
    if (!startRecordingOnOpen || noCoverage) return;
    if (model.ready) {
      startRecording();
    } else if (model.status.isPending) {
      // An early click can beat the read-only preload. Only this initial check may
      // carry the microphone gesture forward; installing later requires a new click.
      awaitingInitialStatus.current = true;
    }
  }

  useEffect(() => {
    if (!open || !awaitingInitialStatus.current || model.status.isPending) return;
    awaitingInitialStatus.current = false;
    if (model.ready && !noCoverage) startRecording();
  }, [open, model.ready, model.status.isPending, noCoverage]);

  return (
    <>
      <Button ref={trigger} type="button" size={startRecordingOnOpen ? "icon" : "sm"} aria-haspopup="dialog"
        aria-label={startRecordingOnOpen ? "錄音找歌" : undefined} title={startRecordingOnOpen ? "錄音找歌" : undefined}
        disabled={disabled} onClick={openPanel}>
        {startRecordingOnOpen
          ? <svg aria-hidden="true" className="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
              strokeLinecap="round" strokeLinejoin="round"><rect x="9" y="2" width="6" height="13" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3m-4 0h8" /></svg>
          : "哼唱找歌"}
      </Button>
      <Dialog open={open} onOpenChange={(next) => { if (!next) closePanel(); }} title="哼唱找歌" width="max-w-lg"
        description={`錄製或上傳一段哼唱，找出「${playlist.name}」中旋律相近的歌曲。`}
        onCloseAutoFocus={(event) => {
          if (trigger.current?.isConnected) {
            event.preventDefault();
            trigger.current.focus();
          }
        }}>
        <div className="max-h-[65dvh] space-y-4 overflow-y-auto px-0.5 pb-1">
          {!model.ready && <SearchModelPanel model={model} />}
          {model.ready && state.kind !== "done" && (
            <div className="text-sm text-stone-600" aria-live="polite">
              {coverage.isPending && "正在檢查旋律資料…"}
              {summary && <p>旋律資料涵蓋 {summary.coveredTracks} / {summary.totalTracks} 首不重複曲目。</p>}
              {noCoverage && <p>{sourceName}目前沒有可比對的旋律資料。</p>}
              {coverage.isError && <p>暫時無法檢查旋律資料。 <Button size="sm" variant="ghost"
                onClick={() => void coverage.refetch()}>重新檢查</Button></p>}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            {recorder.state.kind === "recording" ? (
              <>
                <Button type="button" variant="primary" onClick={recorder.stop}>停止錄音並搜尋</Button>
                <span role="timer" aria-label="錄音時間" className="nums text-sm">{formatDuration(recorder.state.seconds * 1000)} / 0:30</span>
              </>
            ) : !recordingActive && (
              <Button type="button" variant="primary" disabled={!model.ready || noCoverage} onClick={startRecording}>開始錄音</Button>
            )}
            {recordingActive && <Button type="button" variant="ghost" onClick={cancelRecording}>取消錄音</Button>}
            <span role="status" className="text-sm text-stone-600">
              {recorder.state.kind === "requesting" && "等待麥克風權限…"}
              {recorder.state.kind === "recording" && "錄音中，滿 30 秒會自動搜尋。"}
              {recorder.state.kind === "finishing" && "正在結束錄音…"}
            </span>
          </div>
          {recorder.state.kind === "error" && <p role="alert" className="text-sm text-red-700">{recorder.state.message}</p>}
          <label className="block text-sm font-medium">
            哼唱音檔
            <span id={audioHint} className="mt-1 block text-xs font-normal text-stone-600">2 至 30 秒，最多 15 MiB。可選 WAV、MP3 或 M4A。</span>
            <input ref={upload} type="file" accept="audio/*,.m4a,.mp3,.wav" aria-label="哼唱音檔" aria-describedby={audioHint} disabled={!canUpload}
              className="mt-2 w-full rounded-md border border-stone-300 bg-white text-sm text-stone-600 file:mr-2 file:border-0 file:border-r file:border-stone-300 file:bg-stone-100 file:px-3 file:py-2"
              onChange={(event) => {
                const next = event.currentTarget.files?.[0];
                if (!next || !canUpload) return;
                cancelRecording();
                setClip({ file: next, source: "upload" });
                void search(next, { artist, language });
              }} />
          </label>
          <form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
            event.preventDefault();
            if (clip && canUpload) void search(clip.file, { artist, language }, clip.source);
          }}>
            <label className="min-w-32 flex-1 text-xs font-medium text-stone-600">
              演出藝人
              <input className={inputStyle} value={artist} maxLength={200}
                placeholder="全部藝人" onChange={(event) => setArtist(event.currentTarget.value)} />
            </label>
            <label className="text-xs font-medium text-stone-600">
              演唱語言
              <select className={inputStyle} value={language} onChange={(event) => {
                const value = event.currentTarget.value;
                if (value === "" || value === "zh" || value === "en") setLanguage(value);
              }}>
                <option value="">全部語言</option><option value="zh">中文</option><option value="en">英文</option>
              </select>
            </label>
            <Button type="submit" disabled={!clip || !canUpload}>重新搜尋</Button>
          </form>
          <div aria-live="polite" aria-atomic="true" className="text-sm text-stone-600">
            {state.kind === "decoding" && "正在讀取音檔…"}
            {state.kind === "searching" && "正在比對旋律…"}
            {state.kind === "done" && <HummingResults data={state.data} playlist={Boolean(playlist.id)} />}
          </div>
          {state.kind === "error" && <p role="alert" className="text-sm text-red-700">{state.message}</p>}
        </div>
      </Dialog>
    </>
  );
}

function HummingResults({ data, playlist }: { data: HummingSearchResponse; playlist: boolean }) {
  return (
    <>
      <p>旋律資料涵蓋 {data.coveredTracks} / {data.totalTracks} 首不重複曲目，本次已比對 {data.eligibleTracks} 首。</p>
      {data.unavailableTracks > 0 && (
        <p className="mt-1">另有 {data.unavailableTracks} 首符合條件的歌曲暫時無法比對，可按「重新搜尋」再試一次。</p>
      )}
      {data.unknownLanguageTracks > 0 && (
        <p className="mt-1">另有 {data.unknownLanguageTracks} 首因演唱語言未知而略過。選擇「全部語言」後重新搜尋，即可一併比對。</p>
      )}
      {data.results.length ? (
        <ol className="mt-2 list-decimal space-y-2 pl-5 marker:text-stone-500" aria-label="旋律比對結果">
          {data.results.map(({ track, positions, offsetSeconds, score }) => (
            <li key={track.id} className="wrap-anywhere border-t border-stone-200 pt-2">
              <a className="font-medium text-accent underline underline-offset-4"
                href={`https://open.spotify.com/track/${encodeURIComponent(track.id)}`}
                target="_blank" rel="noreferrer">{track.name || "未命名曲目"}</a>
              <span className="ml-2">{track.artists.join("、")}</span>
              <p className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-xs">
                <span className="nums font-medium text-ink">旋律相似度 {Math.max(0, Math.min(1, score)).toFixed(2)}</span>
                <span>{playlist && `歌單位置 ${positions.join("、")} · `}參考旋律起點 {formatDuration(offsetSeconds * 1000)}</span>
              </p>
            </li>
          ))}
        </ol>
      ) : (
        <p className="mt-3 font-medium text-ink">
          {data.coveredTracks === 0 ? `${playlist ? "這張歌單" : "收藏中"}目前沒有可比對的旋律資料。`
            : data.eligibleTracks === 0 && data.unavailableTracks > 0 ? "本次沒有可顯示的比對結果。"
            : data.eligibleTracks === 0 ? "有旋律資料的歌曲中，沒有符合篩選條件的曲目。"
            : "沒有找到夠接近的旋律。可以換一段副歌再試一次。"}
        </p>
      )}
    </>
  );
}
