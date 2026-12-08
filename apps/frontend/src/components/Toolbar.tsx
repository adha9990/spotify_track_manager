import type { Track } from "@stm/shared";
import { useMemo } from "react";
import { useRefreshLibrary } from "../hooks/useLibrary";
import { Button, Icon } from "./primitives";
import { SimilarSongsSearch } from "./SimilarSongsSearch";

export function Toolbar({ visibleCount, tracks }: { visibleCount: number; tracks: Track[] }) {
  const refresh = useRefreshLibrary();
  const entries = useMemo(() => tracks.map((track) => ({ track })), [tracks]);

  return (
    <div className="flex flex-wrap items-center gap-3 py-3">
      <span className="nums text-sm text-stone-400">{visibleCount} 首</span>

      <div className="flex-1" />

      <div className="flex items-center gap-2">
        <Button size="sm" variant="outline" disabled={refresh.isPending} onClick={() => refresh.mutate()}>
          <Icon name="refresh" className={refresh.isPending ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"} />
          {refresh.isPending ? "重新整理中…" : "重新整理"}
        </Button>
        <SimilarSongsSearch entries={entries} source="全部收藏" removable />
      </div>
    </div>
  );
}
