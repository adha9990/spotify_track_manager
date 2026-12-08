import type { HummingModelStatus } from "@stm/shared";
import { createArtifactInstaller } from "../humming/model-installer";

export interface ModelArtifact {
  name: string;
  url: string;
  bytes: number;
  sha256: string;
}

// Each artifact is published atomically after verification. A partial install
// can resume using completed files, but inference needs the entire package.
export function createModelPackage(cacheDir: string, artifacts: readonly ModelArtifact[], fetchFile: typeof fetch = fetch) {
  if (!artifacts.length || new Set(artifacts.map(a => a.name)).size !== artifacts.length ||
      artifacts.some(a => !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u.test(a.name))) {
    throw new TypeError("Invalid model package manifest");
  }
  const totalBytes = artifacts.reduce((sum, a) => sum + a.bytes, 0);
  const files = artifacts.map(a => createArtifactInstaller(
    cacheDir, fetchFile, a, Math.max(120_000, Math.ceil(a.bytes / 65_536) * 1000),
  ));

  function summarize(states: HummingModelStatus[]): HummingModelStatus {
    const downloadedBytes = states.reduce((sum, s) => sum + s.downloadedBytes, 0);
    const error = states.find(s => s.state === "error");
    const state = states.some(s => s.state === "installing") ? "installing" : error ? "error"
      : states.every(s => s.state === "installed") ? "installed" : "absent";
    return { state, downloadedBytes, totalBytes,
      ...(state === "error" ? { error: "模型檔案無法取得或未通過完整性驗證，請重新安裝。" } : {}) };
  }

  return {
    async status() { return summarize(await Promise.all(files.map(f => f.status()))); },
    async install() { return summarize(await Promise.all(files.map(f => f.install()))); },
    async close() { await Promise.all(files.map(f => f.close())); },
  };
}
