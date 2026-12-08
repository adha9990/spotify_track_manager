import type { SemanticSearchMode, SongSearchProgress } from "@stm/shared";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { getSongSearchProgress, searchSongLyrics, searchSongSemantics, startSongSearchIndex } from "../api/client";
import { useSearchModel } from "./useSearchModel";

interface IndexState {
  source: string;
  revision: number;
  progress?: SongSearchProgress;
  failed?: boolean;
}

function useSemanticChannel<K extends "music" | "lyrics">(kind: K, source: string | null, revision: number, q: string,
  indexedTracks: number) {
  return useQuery({
    queryKey: ["song-semantic-channel", kind, source, revision, q, indexedTracks],
    queryFn: async ({ signal }) => (await searchSongSemantics(source!, q, kind, signal))[kind],
    enabled: Boolean(source && q), retry: false, gcTime: 0,
    refetchOnWindowFocus: false, refetchOnReconnect: false,
    refetchInterval: ({ state }) => !state.error && !state.data?.error && state.data?.pendingTracks ? 1500 : false,
    // Keep matches visible while the lyrics index grows for this exact search.
    placeholderData: (previous, query) => {
      const key = query?.queryKey;
      return key?.[1] === kind && key[2] === source && key[3] === revision && key[4] === q ? previous : undefined;
    },
  });
}

export function useSongTextSearch(source: string | null, revision: number, search: string, mode: SemanticSearchMode) {
  const [state, setState] = useState<IndexState>();
  const [retryRequest, setRetryRequest] = useState<{ source: string; revision: number }>();
  const lastOpened = useRef(new Map<string, number>());
  const [settled, setSettled] = useState("");
  const q = search.trim();
  const includeLyrics = mode !== "music";
  const includeMusic = mode !== "lyrics";
  const lyricModel = useSearchModel("lyrics", Boolean(source && includeLyrics));
  const musicModel = useSearchModel("music", Boolean(source && includeMusic));

  useEffect(() => {
    const timer = setTimeout(() => setSettled(q), 200);
    return () => clearTimeout(timer);
  }, [q]);

  useEffect(() => {
    if (!source) return;
    const activeSource = source;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const previous = lastOpened.current.get(source);
    const refresh = (previous !== undefined && previous !== revision)
      || (retryRequest?.source === source && retryRequest.revision === revision);
    async function update(first: boolean) {
      try {
        const progress = first
          ? await startSongSearchIndex(activeSource, refresh, controller.signal)
          : await getSongSearchProgress(activeSource, controller.signal);
        if (controller.signal.aborted) return;
        lastOpened.current.set(activeSource, revision);
        setState({ source: activeSource, revision, progress });
        if (progress.running || progress.pendingTracks) timer = setTimeout(() => void update(false), 1500);
      } catch {
        if (!controller.signal.aborted) setState({ source: activeSource, revision, failed: true });
      }
    }
    void update(true);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [source, revision, retryRequest]);

  const current = state?.source === source && state?.revision === revision ? state : undefined;
  const count = current?.progress?.indexedTracks ?? 0;
  const lyrics = useQuery({
    queryKey: ["song-lyrics", source, revision, q, count],
    queryFn: ({ signal }) => searchSongLyrics(source!, q, signal),
    enabled: Boolean(includeLyrics && source && q && settled === q && count > 0),
    gcTime: 0,
    retry: false,
    placeholderData: (previous, query) =>
      query?.queryKey[1] === source && query.queryKey[2] === revision && query.queryKey[3] === q
        ? previous : undefined,
  });
  const matches = useMemo(() => new Map((includeLyrics && source && settled === q && q && count ? lyrics.data?.results ?? [] : [])
    .map(({ trackId, snippet }) => [trackId, snippet])), [includeLyrics, source, settled, q, count, lyrics.data]);
  const activeScope = settled === q && q ? source : null;
  const meaning = useSemanticChannel("lyrics", includeLyrics && lyricModel.ready ? activeScope : null, revision, q, count);
  const sound = useSemanticChannel("music", includeMusic && musicModel.ready ? activeScope : null, revision, q, 0);
  const semantic = useMemo(() => ({ lyrics: meaning.data, music: sound.data }), [meaning.data, sound.data]);
  return {
    progress: current?.progress, matches, semantic, lyricModel, musicModel,
    semanticFailed: { music: sound.isError, lyrics: meaning.isError },
    retrySemantic: (kind: "lyrics" | "music") => { void (kind === "lyrics" ? meaning : sound).refetch(); },
    loading: Boolean(source && q && (settled !== q
      || [meaning, sound].some(channel => channel.isFetching || (!channel.isError && !channel.data?.error && channel.data?.pendingTracks))
      || (includeLyrics && (!current || current.progress?.running || lyrics.isFetching)))),
    failed: includeLyrics && Boolean(current?.failed || (source && q === settled && q && count && lyrics.isError)),
    retry: () => {
      if (lyrics.isError && count && q === settled) void lyrics.refetch();
      if (source) setRetryRequest({ source, revision });
    },
  };
}
