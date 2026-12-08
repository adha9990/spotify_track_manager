import type { PlaylistSummary, SemanticSearchMode } from "@stm/shared";
import { useId } from "react";
import type { useSongTextSearch } from "../hooks/useSongTextSearch";
import { useUi } from "../store/ui";
import { HummingSearch } from "./HummingSearch";
import { modelLabels, SearchModelSettings } from "./SearchModelSettings";
import { Icon } from "./primitives";

const modeLabels = { all: "全部", music: "歌曲聲音", lyrics: "歌詞" } as const;
const hints = {
  all: "輸入歌名、藝人、歌詞或歌曲描述",
  music: "描述想聽的聲音，例如輕快的鋼琴曲",
  lyrics: "輸入一句歌詞，或描述歌詞的意思",
} as const;

export function SongSearchBar({ source, lyrics, empty, mode, onModeChange }: {
  source: PlaylistSummary;
  lyrics: ReturnType<typeof useSongTextSearch>;
  empty: boolean;
  mode: SemanticSearchMode;
  onModeChange: (mode: SemanticSearchMode) => void;
}) {
  const value = useUi((s) => s.search);
  const setSearch = useUi((s) => s.setSearch);
  const id = useId();
  const { progress } = lyrics;
  return (
    <form role="search" aria-label="在目前歌曲來源中搜尋" className="mt-4" onSubmit={(event) => event.preventDefault()}>
      <div className="mb-1 flex max-w-xl flex-wrap items-center justify-between gap-x-4">
        <label htmlFor={id} className="text-sm font-medium">搜尋歌曲</label>
        <fieldset className="flex gap-x-3 text-sm">
          <legend className="sr-only">搜尋方式</legend>
          {(Object.keys(modeLabels) as SemanticSearchMode[]).map((key) => (
            <label key={key} className="flex cursor-pointer items-center gap-1.5 py-2">
              <input type="radio" name="search-mode" value={key} checked={mode === key}
                onChange={() => onModeChange(key)} />{modeLabels[key]}
            </label>
          ))}
        </fieldset>
      </div>
      <div className="flex max-w-xl items-center gap-2">
        <div className="relative min-w-0 flex-1">
          <Icon name="search" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-stone-400" />
          <input id={id} type="search" name="q" maxLength={200} value={value} onChange={(e) => setSearch(e.target.value)}
            autoComplete="off" autoCapitalize="none" spellCheck={false} enterKeyHint="search"
            placeholder={hints[mode]}
            className="h-11 w-full rounded-md border border-stone-400 bg-white/80 pl-9 pr-3 text-base placeholder:text-stone-500 focus:border-accent focus:outline-2 focus:outline-accent/50" />
        </div>
        <HummingSearch key={source.id} playlist={source} disabled={empty} startRecordingOnOpen />
      </div>
      {!empty && mode !== "music" && (
        <div className="mt-1.5 min-h-4 text-xs text-stone-600">
          {lyrics.failed ? (
            <>暫時無法搜尋歌詞原文。
              <button type="button" className="ml-2 text-accent underline" onClick={lyrics.retry}>重試歌詞搜尋</button></>
          ) : progress ? (
            <>歌詞已收錄 {progress.indexedTracks} / {progress.totalTracks} 首
              {progress.pendingTracks > 0 && ` · 還有 ${progress.pendingTracks} 首待查`}
              {progress.unavailableTracks > 0 && ` · ${progress.unavailableTracks} 首暫時無法取得`}
              {progress.missingTracks > 0 && ` · ${progress.missingTracks} 首無歌詞資料`}
              {progress.unavailableTracks > 0 && !progress.running && (
                <button type="button" className="ml-2 text-accent underline" onClick={lyrics.retry}>重新檢查歌詞</button>
              )}</>
          ) : "正在開啟歌詞索引…"}
        </div>
      )}
      {!empty && (
        <div className="mt-1 space-y-1 text-xs text-stone-600">
          {(["lyrics", "music"] as const).map((kind) => {
            if (mode !== "all" && mode !== kind) return null;
            const model = kind === "lyrics" ? lyrics.lyricModel : lyrics.musicModel;
            const channel = lyrics.semantic?.[kind];
            const name = modelLabels[kind];
            if (channel?.error || lyrics.semanticFailed[kind]) return <p key={kind} role="status">
              {channel?.error || `${name}比對暫時無法使用。`}{Boolean(channel?.coveredTracks) && ` 已比對 ${channel?.coveredTracks} 首。`}
              <button type="button" className="ml-2 text-accent underline" onClick={() => lyrics.retrySemantic(kind)}>重新比對{name}</button></p>;
            if (channel?.installed) return <p key={kind}>{name}可比對 {channel.coveredTracks} 首
              {Boolean(channel.pendingTracks) && ` · 還有 ${channel.pendingTracks} 首待建立索引`}</p>;
            if (mode !== kind) return null;
            if (model.status.isPending) return <p key={kind} role="status">正在檢查{name}模型…</p>;
            if (model.ready && channel?.installed !== false) return null;
            const message = model.status.isError ? `無法取得${name}模型狀態。`
              : model.status.data?.state === "installing" ? `${name}模型正在安裝。`
              : kind === "music" ? "安裝歌曲聲音模型後，即可用文字搜尋樂器、節奏或曲風。" : "安裝歌詞意涵模型後，即可用自己的話描述歌詞。";
            return <p key={kind}>{message}</p>;
          })}
          {mode !== "all" && <SearchModelSettings key={mode} initial={mode} label={`管理${modelLabels[mode]}模型`} />}
        </div>
      )}
    </form>
  );
}
