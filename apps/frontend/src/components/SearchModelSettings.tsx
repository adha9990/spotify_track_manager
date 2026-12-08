import type { SearchModelId } from "@stm/shared";
import { useRef, useState } from "react";
import { useSearchModel } from "../hooks/useSearchModel";
import { Dialog } from "./Dialog";
import { Button } from "./primitives";

export const modelLabels = { humming: "哼唱辨識", lyrics: "歌詞意涵", music: "歌曲聲音" } as const;
const modelInfo = {
  humming: { name: "hum2song E2b", description: "錄製或上傳哼唱，在收藏或歌單中比對旋律。" },
  lyrics: { name: "歌詞意涵模型", description: "用一句描述尋找意思相近的歌詞。" },
  music: { name: "歌曲聲音模型", description: "描述樂器、節奏或曲風，尋找有相近聲音的歌曲。" },
};

export function SearchModelSettings({ initial = "humming", label = "模型管理" }: { initial?: SearchModelId; label?: string }) {
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<SearchModelId>(initial);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Button ref={trigger} type="button" size="sm" variant="ghost" aria-haspopup="dialog" onClick={() => { setSelected(initial); setOpen(true); }}>
        {label}
      </Button>
      <Dialog open={open} onOpenChange={setOpen} title="模型管理" description="選擇搜尋功能，查看所需模型與下載大小。"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          trigger.current?.focus();
        }}>
        <fieldset className="mb-3 flex flex-wrap gap-x-4 gap-y-1 text-sm">
          <legend className="sr-only">選擇模型</legend>
          {(Object.keys(modelLabels) as SearchModelId[]).map((id) => (
            <label key={id} className="flex cursor-pointer items-center gap-1.5 py-2">
              <input type="radio" name="managed-model" checked={id === selected}
                onChange={() => setSelected(id)} />{modelLabels[id]}
            </label>
          ))}
        </fieldset>
        {open && <SelectedModel key={selected} id={selected} />}
      </Dialog>
    </>
  );
}

function SelectedModel({ id }: { id: SearchModelId }) {
  return <SearchModelPanel model={useSearchModel(id)} />;
}

export function SearchModelPanel({ model }: { model: ReturnType<typeof useSearchModel> }) {
  const { status, ready, submitting, installError, requestInstall } = model;
  if (status.isPending) return <p role="status" className="text-sm text-stone-600">正在檢查{modelLabels[model.id]}模型…</p>;
  if (status.isError) return (
    <div className="space-y-2 text-sm">
      <p role="alert">無法取得本機模型狀態。</p>
      <Button size="sm" onClick={() => void status.refetch()}>重新檢查模型</Button>
    </div>
  );
  const { state, downloadedBytes, totalBytes, error, name, description } = status.data;
  const size = totalBytes > 0 ? `${(totalBytes / 1_000_000).toFixed(1)} MB` : undefined;
  return (
    <div className="space-y-2 rounded-lg border border-stone-200 bg-white/70 p-3 text-sm">
      <p className="font-medium text-ink">{name || modelInfo[model.id].name} <span className="ml-2 text-xs font-normal text-stone-600">{size}</span></p>
      <p>{description || modelInfo[model.id].description}</p>
      {model.id === "music" && <p>只比對兩首歌曲時，可直接使用已收錄的音訊向量。</p>}
      {ready ? <p role="status">模型已安裝。</p>
        : state === "installing" ? (
          <>
            <p role="status">正在安裝。關閉視窗後，下載會繼續。</p>
            <progress aria-label="模型下載進度" className="block h-2 w-full accent-accent"
              max={totalBytes || undefined} value={totalBytes ? Math.min(downloadedBytes, totalBytes) : undefined} />
            <p className="nums text-xs text-stone-600">已下載 {(downloadedBytes / 1_000_000).toFixed(1)} MB
              {totalBytes > 0 && ` / ${size}（${Math.min(100, Math.floor(downloadedBytes * 100 / totalBytes))}%）`}</p>
          </>
        ) : (
          <>
            {state === "error" && <p role="alert">模型安裝失敗。{error}</p>}
            {installError && <p role="alert">未能確認安裝要求，請再試一次。</p>}
            <Button type="button" size="sm" variant="primary" disabled={submitting} onClick={requestInstall}>
              {submitting ? "正在送出安裝要求…" : state === "error" || installError ? "重試安裝" : "下載並安裝模型"}
            </Button>
          </>
        )}
    </div>
  );
}
