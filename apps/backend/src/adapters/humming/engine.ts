import { fileURLToPath } from "node:url";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { HummingModelRequiredError, UnusableHummingError } from "../../domain/humming";
import type { MelodyEngine } from "../../ports/humming";
import { abortSearch } from "./cancellation";
import type { WorkerRequest, WorkerResult } from "./worker";

export { UnusableHummingError };

function startWorker(cacheRoot: string) {
  const options = { workerData: { cacheRoot } };
  if (import.meta.url) {
    const entry = fileURLToPath(new URL("./worker.ts", import.meta.url));
    // Node workers don't inherit tsx's ESM hooks. The dev/test runtime registers its own.
    const bootstrap = `require("node:module").createRequire(${JSON.stringify(entry)})("tsx/cjs/api").require(${JSON.stringify(entry)}, ${JSON.stringify(entry)});`;
    return new Worker(bootstrap, { ...options, eval: true });
  }
  return new Worker(path.join(__dirname, "humming-worker.cjs"), options);
}

export function createHummingEngine(cacheRoot: string): MelodyEngine & { close(): Promise<void> } {
  let worker: Worker | undefined;
  const waiting = new Set<() => Promise<void>>();
  let running: Promise<void> | undefined;
  let closed = false;

  function open() {
    const thread = startWorker(cacheRoot);
    function forget() { if (worker === thread) worker = undefined; }
    // Keep the error listener even while idle so an unexpected worker failure cannot crash Fastify.
    thread.on("error", forget).once("exit", forget);
    return thread;
  }

  async function run(request: WorkerRequest) {
    const active = worker ??= open();
    active.ref();
    return new Promise<Awaited<ReturnType<MelodyEngine["search"]>>>((resolve, reject) => {
      function cleanup() {
        active.off("message", reply);
        active.off("error", fail);
        active.off("exit", exited);
        active.unref();
      }
      function reply(response: WorkerResult) {
        cleanup();
        if (response.kind === "matches") resolve(response.matches);
        else if (response.kind === "unusable") reject(new UnusableHummingError(response.message));
        else if (response.kind === "model-required") reject(new HummingModelRequiredError(response.message));
        else if (response.kind === "cancelled") reject(abortSearch());
        else reject(new Error(response.message));
      }
      function fail(error: Error) {
        cleanup();
        reject(error);
      }
      function exited(code: number) { fail(new Error("哼唱模型工作程序已中止 (" + code + ")")); }
      active.once("message", reply).once("error", fail).once("exit", exited);
      try { active.postMessage(request); } catch (error) { fail(error instanceof Error ? error : new Error("旋律比對失敗。")); }
    });
  }
  async function drain() {
    for (const job of waiting) {
      waiting.delete(job);
      await job();
    }
    running = undefined;
  }

  return {
    search(samples, songs, signal?: AbortSignal) {
      if (closed) return Promise.reject(new Error("哼唱服務已停止。"));
      if (signal?.aborted) return Promise.reject(abortSearch());
      return new Promise((resolve, reject) => {
        const flag = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
        function cancel() {
          Atomics.store(flag, 0, 1);
          waiting.delete(job);
          reject(abortSearch());
        }
        async function job() {
          try {
            resolve(await run({ samples, songs, flag }));
          } catch (error) {
            reject(error);
          } finally {
            signal?.removeEventListener("abort", cancel);
          }
        }
        waiting.add(job);
        signal?.addEventListener("abort", cancel, { once: true });
        running ??= Promise.resolve().then(drain);
      });
    },
    async close() {
      closed = true;
      await running;
      if (worker) await worker.terminate();
    },
  };
}
