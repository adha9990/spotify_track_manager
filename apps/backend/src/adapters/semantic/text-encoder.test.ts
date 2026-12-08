import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createModelPackage } from "./model-package";
import { createSemanticEncoder, SEMANTIC_DIMENSIONS } from "./text-encoder";

let dir: string;
let close: (() => Promise<void>) | undefined;
beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "stm-semantic-test-")); });
afterEach(async () => {
  await close?.();
  close = undefined;
  await rm(dir, { recursive: true, force: true });
});

describe("explicit semantic model installation", () => {
  it("does not contact the model host or write a file on status or on inference before installation", async () => {
    const network = vi.fn<typeof fetch>();
    const encoder = createSemanticEncoder(dir, network);
    close = encoder.close;
    expect(await encoder.status()).toEqual({ state: "absent", totalBytes: 135_391_535, downloadedBytes: 0 });
    await expect(encoder.encode(["思念故鄉"])).rejects.toThrow("請先安裝");
    expect(network).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);
  });

  it("retries missing or corrupt parts independently, and coalesces simultaneous installs", async () => {
    const parts = [Buffer.from("weight"), Buffer.from("tokenizer")];
    const manifest = parts.map((bytes, i) => ({
      name: "part" + i, url: "https://model.test/" + i, bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    }));
    const calls: string[] = [];
    let broken = true;
    const service = createModelPackage(dir, manifest, async url => {
      const index = Number(new URL(String(url)).pathname.slice(1));
      calls.push(String(index));
      const valid = parts[index]!;
      return new Response(new Uint8Array(broken && index === 1 ? Buffer.alloc(valid.length) : valid));
    });
    close = service.close;
    const [a, b] = await Promise.all([service.install(), service.install()]);
    expect(a.state).toBe("installing");
    expect(b.state).toBe("installing");
    await vi.waitFor(async () => expect((await service.status()).state).toBe("error"));
    expect(calls.toSorted()).toEqual(["0", "1"]);
    expect(await readdir(dir)).toEqual(["part0"]);
    broken = false;
    await service.install();
    await vi.waitFor(async () => expect((await service.status()).state).toBe("installed"));
    expect(calls.toSorted()).toEqual(["0", "1", "1"]);
    await writeFile(path.join(dir, "part0"), Buffer.alloc(parts[0]!.length));
    expect((await service.status()).state).toBe("error");
    const offline = vi.fn<typeof fetch>();
    const reopened = createModelPackage(dir, manifest, offline);
    try {
      expect((await reopened.status()).state).toBe("error");
      expect(offline).not.toHaveBeenCalled();
    } finally { await reopened.close(); }
  });
});

const realCache = process.env.STM_SEMANTIC_TEST_DIR;
it.skipIf(!realCache)("ranks a Chinese paraphrase and an English translation above an unrelated lyric offline", async () => {
  const network = vi.fn<typeof fetch>();
  const encoder = createSemanticEncoder(realCache!, network);
  close = encoder.close;
  const [query, paraphrase, translation, unrelated] = await encoder.encode([
    "遠方的你讓我日夜想念", "無論白天或夜晚，我總是在思念遠在他鄉的你。",
    "I miss you every day and every night, even though you are far away.", "在舞池裡跟著節奏狂歡",
  ]);
  expect(query!.length).toBe(SEMANTIC_DIMENSIONS);
  expect(Math.hypot(...query!)).toBeCloseTo(1, 5);
  const similarity = (vector: Float32Array) => query!.reduce((sum, x, i) => sum + x * vector[i]!, 0);
  expect(Math.min(similarity(paraphrase!), similarity(translation!))).toBeGreaterThan(similarity(unrelated!) + 0.3);
  expect(network).not.toHaveBeenCalled();
}, 30_000);
