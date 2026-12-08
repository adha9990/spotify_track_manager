import { HUMMING_MAX_SECONDS, HUMMING_MIN_SECONDS } from "@stm/shared";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

type RecordingState =
  | { kind: "idle" | "requesting" | "finishing" }
  | { kind: "recording"; seconds: number }
  | { kind: "error"; message: string };

export function useHummingRecorder(onComplete: (file: File) => void) {
  const session = useRef<AbortController | null>(null);
  const stopRecording = useRef<(() => void) | null>(null);
  const complete = useRef(onComplete);
  useLayoutEffect(() => { complete.current = onComplete; }, [onComplete]);
  const [state, setState] = useState<RecordingState>({ kind: "idle" });
  useEffect(() => () => session.current?.abort(), []);

  const cancel = useCallback(() => {
    session.current?.abort();
    session.current = null;
    setState({ kind: "idle" });
  }, []);

  async function start() {
    cancel();
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      setState({ kind: "error", message: "此瀏覽器無法錄製麥克風，請改用音檔上傳。" });
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    session.current = controller;
    setState({ kind: "requesting" });
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const release = () => stream.getTracks().forEach((track) => track.stop());
      if (signal.aborted) { release(); return; }
      signal.addEventListener("abort", release, { once: true });
      // Let the browser choose its own supported container and encoder (e.g. WebM or MP4).
      const recorder = new MediaRecorder(stream);
      const chunks: Blob[] = [];
      let tick: number;
      let deadline: number;
      signal.addEventListener("abort", () => {
        window.clearInterval(tick);
        window.clearTimeout(deadline);
        stopRecording.current = null;
        recorder.onstop = recorder.ondataavailable = recorder.onerror = null;
        if (recorder.state !== "inactive") recorder.stop();
      }, { once: true });
      recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
      recorder.onerror = () => {
        controller.abort();
        setState({ kind: "error", message: "錄音中斷，請重新錄音或上傳音檔。" });
      };
      recorder.start();
      const started = performance.now();
      let stoppedAt: number | undefined;
      recorder.onstop = () => {
        const elapsed = (stoppedAt ?? performance.now()) - started;
        controller.abort();
        if (elapsed < HUMMING_MIN_SECONDS * 1000 || !chunks.length) {
          setState({ kind: "error", message: "錄音太短或沒有聲音，請連續哼唱至少 2 秒再停止。" });
          return;
        }
        setState({ kind: "idle" });
        complete.current(new File(chunks, "哼唱錄音", { type: recorder.mimeType || chunks[0]?.type }));
      };
      setState({ kind: "recording", seconds: 0 });
      const stop = () => {
        if (recorder.state !== "recording") return;
        stoppedAt = performance.now();
        window.clearInterval(tick);
        window.clearTimeout(deadline);
        setState({ kind: "finishing" });
        recorder.stop();
      };
      stopRecording.current = stop;
      deadline = window.setTimeout(stop, HUMMING_MAX_SECONDS * 1000);
      tick = window.setInterval(() => {
        const seconds = Math.min(HUMMING_MAX_SECONDS, Math.floor((performance.now() - started) / 1000));
        setState((previous) => previous.kind === "recording" && previous.seconds !== seconds
          ? { kind: "recording", seconds } : previous);
      }, 250);
    } catch (error) {
      if (signal.aborted) return;
      controller.abort();
      const denied = error instanceof DOMException && error.name === "NotAllowedError";
      setState({ kind: "error", message: denied
        ? "麥克風權限未開啟。可以在瀏覽器允許麥克風，或改用音檔上傳。"
        : "無法使用麥克風。請確認裝置已連接，或改用音檔上傳。" });
    }
  }

  return { state, start, cancel, stop: () => stopRecording.current?.() };
}
