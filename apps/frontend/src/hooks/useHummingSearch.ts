import type { HummingSearchResponse } from "@stm/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { getHummingCoverage, searchPlaylistHumming, type HummingFilters } from "../api/client";
import { decodeHummingFile } from "../lib/humming-audio";

type SearchState =
  | { kind: "idle" | "decoding" | "searching" }
  | { kind: "error"; message: string }
  | { kind: "done"; data: HummingSearchResponse };

export function useHummingSearch(playlistId: string, enabled: boolean) {
  const coverage = useQuery({
    queryKey: ["playlist-humming-coverage", playlistId],
    queryFn: ({ signal }) => getHummingCoverage(playlistId, signal),
    enabled, retry: false, refetchOnMount: "always",
  });
  const current = useRef<AbortController | null>(null);
  const decoded = useRef<{ file: File; pcm: ArrayBuffer } | null>(null);
  const [state, setState] = useState<SearchState>({ kind: "idle" });
  useEffect(() => () => current.current?.abort(), []);

  function reset() {
    current.current?.abort();
    decoded.current = null;
    setState({ kind: "idle" });
  }

  async function search(file: File, filters: HummingFilters, source: "upload" | "microphone" = "upload") {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    const { signal } = controller;
    try {
      if (decoded.current?.file !== file) {
        decoded.current = null;
        setState({ kind: "decoding" });
        const pcm = await decodeHummingFile(file, signal, source);
        signal.throwIfAborted();
        decoded.current = { file, pcm };
      }
      setState({ kind: "searching" });
      const data = await searchPlaylistHumming(playlistId, decoded.current.pcm, filters, signal);
      if (!signal.aborted) setState({ kind: "done", data });
    } catch (error) {
      if (!signal.aborted) {
        setState({ kind: "error", message: error instanceof Error ? error.message : "搜尋失敗，請再試一次。" });
      }
    }
  }
  return { state, search, coverage, reset };
}
