import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import type { HummingModelStatus } from "@stm/shared";
import { HummingModelRequiredError } from "../../domain/humming";
import type { HummingModelInstaller } from "../../ports/humming";
import { checkpointStamp, E2B_CHECKPOINT } from "./model-files";

class DownloadError extends Error {}

async function verifyFile(file: string, artifact: typeof E2B_CHECKPOINT): Promise<void> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(file)) {
    bytes += chunk.length;
    if (bytes > artifact.bytes) break;
    hash.update(chunk);
  }
  if (bytes !== artifact.bytes || hash.digest("hex") !== artifact.sha256) {
    throw new HummingModelRequiredError("模型檔案驗證失敗，請重新安裝。");
  }
}

async function download(file: string, artifact: typeof E2B_CHECKPOINT, fetchFile: typeof fetch,
  signal: AbortSignal, progress: (bytes: number) => void) {
  const response = await fetchFile(artifact.url, { signal });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new DownloadError("無法下載哼唱模型，請確認連線後重試。");
  }
  const reader = response.body.getReader();
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", stop, { once: true });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    signal.throwIfAborted();
    await mkdir(path.dirname(file), { recursive: true });
    const handle = await open(temp, "wx");
    try {
      const hash = createHash("sha256");
      let received = 0;
      for (;;) {
        const piece = await reader.read();
        signal.throwIfAborted();
        if (piece.done) break;
        received += piece.value.length;
        if (received > artifact.bytes) throw new DownloadError("下載檔案大小異常，請重新安裝。");
        await handle.writeFile(piece.value);
        hash.update(piece.value);
        progress(received);
      }
      if (received !== artifact.bytes || hash.digest("hex") !== artifact.sha256) {
        throw new DownloadError("下載的模型檔案驗證失敗，請重新安裝。");
      }
    } finally {
      await handle.close();
    }
    signal.throwIfAborted();
    await rename(temp, file);
  } finally {
    signal.removeEventListener("abort", stop);
    await reader.cancel().catch(() => {});
    await rm(temp, { force: true });
  }
}

export function createHummingModelInstaller(cacheRoot: string, fetchFile: typeof fetch = fetch, artifact = E2B_CHECKPOINT) {
  return createArtifactInstaller(cacheRoot, fetchFile, artifact, 90_000);
}

export function createArtifactInstaller(cacheRoot: string, fetchFile: typeof fetch, artifact: typeof E2B_CHECKPOINT, timeoutMs: number):
    HummingModelInstaller & { close(): Promise<void> } {
  const file = path.join(cacheRoot, artifact.name);
  let verified: { stamp: string; check: Promise<void> } | undefined;
  let starting: Promise<HummingModelStatus> | undefined;
  let job: { finished: Promise<void>; controller: AbortController } | undefined;
  let received = 0;
  let failure: string | undefined;
  let closed = false;

  const snapshot = (state: HummingModelStatus["state"], downloadedBytes: number, error?: string): HummingModelStatus =>
    ({ state, downloadedBytes, totalBytes: artifact.bytes, ...(error ? { error } : {}) });

  async function status(): Promise<HummingModelStatus> {
    if (job) return snapshot("installing", received);
    try {
      const stamp = await checkpointStamp(file, artifact.bytes);
      if (stamp) {
        if (verified?.stamp !== stamp) {
          verified = { stamp, check: verifyFile(file, artifact) };
        }
        await verified.check;
        return snapshot("installed", artifact.bytes);
      }
      verified = undefined;
    } catch (error) {
      const message = error instanceof HummingModelRequiredError ? error.message : "無法讀取本機哼唱模型，請檢查檔案權限。";
      return snapshot("error", failure ? received : 0, failure ?? message);
    }
    if (job) return snapshot("installing", received);
    return failure ? snapshot("error", received, failure) : snapshot("absent", 0);
  }

  async function begin(): Promise<HummingModelStatus> {
    const current = await status();
    if (closed) throw new Error("模型安裝服務已停止。");
    if (current.state === "installed") return current;
    received = 0;
    failure = undefined;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)]);
    const finished = download(file, artifact, fetchFile, signal, bytes => { received = bytes; })
      .catch(error => { failure = error instanceof DownloadError ? error.message : "哼唱模型安裝失敗，請檢查網路與磁碟空間後重試。"; })
      .finally(() => { job = undefined; });
    job = { controller, finished };
    return snapshot("installing", 0);
  }

  return {
    status,
    install() {
      if (closed) return Promise.reject(new Error("模型安裝服務已停止。"));
      if (job) return Promise.resolve(snapshot("installing", received));
      starting ??= begin().finally(() => { starting = undefined; });
      return starting;
    },
    async close() {
      closed = true;
      job?.controller.abort();
      await Promise.allSettled([starting, job?.finished]);
    },
  };
}
