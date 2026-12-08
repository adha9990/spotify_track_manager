import { parentPort, workerData } from "node:worker_threads";
import { HummingModelRequiredError, UnusableHummingError } from "../../domain/humming";
import type { MelodyEngine, MelodySong } from "../../ports/humming";
import { createLocalSearch } from "./search";

export interface WorkerRequest {
  samples: Int16Array;
  songs: readonly MelodySong[];
  flag: Int32Array;
}

export type WorkerResult =
  | { kind: "matches"; matches: Awaited<ReturnType<MelodyEngine["search"]>> }
  | { kind: "unusable" | "model-required" | "cancelled" | "failed"; message: string };

const search = createLocalSearch(workerData.cacheRoot);
parentPort!.on("message", async ({ samples, songs, flag }: WorkerRequest) => {
  let response: WorkerResult;
  try {
    response = { kind: "matches", matches: await search(samples, songs, flag) };
  } catch (error) {
    response = {
      kind: error instanceof UnusableHummingError ? "unusable" :
        error instanceof HummingModelRequiredError ? "model-required" :
        error instanceof DOMException && error.name === "AbortError" ? "cancelled" : "failed",
      message: error instanceof Error ? error.message : "旋律比對失敗。",
    };
  }
  parentPort!.postMessage(response);
});
