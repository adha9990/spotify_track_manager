import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { E2B_CHECKPOINT } from "./model-files";
import { createHummingModelInstaller } from "./model-installer";

const bytes = Buffer.from("checkpoint fixture");
const artifact = { ...E2B_CHECKPOINT, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
let dir: string;
let close: (() => Promise<void>) | undefined;

function installer(fetchFile: typeof fetch, root = dir) {
  const service = createHummingModelInstaller(root, fetchFile, artifact);
  close = service.close;
  return service;
}

beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "humming-install-")); });
afterEach(async () => {
  await close?.();
  close = undefined;
  await rm(dir, { recursive: true, force: true });
});

describe("explicit humming model installation", () => {
  it("reads the status of a fresh profile without downloading or creating its cache directory", async () => {
    const fetchFile = vi.fn<typeof fetch>();
    const service = installer(fetchFile, path.join(dir, "unopened"));
    expect(await service.status()).toEqual({ state: "absent", downloadedBytes: 0, totalBytes: artifact.bytes });
    expect(await readdir(dir)).toEqual([]);
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it("recognizes the old checkpoint path, skips downloads and detects replacement or removal", async () => {
    const file = path.join(dir, artifact.name);
    await writeFile(file, bytes);
    const fetchFile = vi.fn<typeof fetch>();
    const service = installer(fetchFile);
    expect((await service.status()).state).toBe("installed");
    expect((await service.install()).state).toBe("installed");
    await writeFile(file, Buffer.alloc(artifact.bytes, 42));
    expect(await service.status()).toMatchObject({ state: "error", error: expect.any(String) });
    await rm(file);
    expect((await service.status()).state).toBe("absent");
    expect(fetchFile).not.toHaveBeenCalled();
  });

  it("coalesces installations, reports bytes and publishes only the verified final file", async () => {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const fetchFile = vi.fn<typeof fetch>(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { stream = controller; },
    })));
    const service = installer(fetchFile);
    const [first, second] = await Promise.all([service.install(), service.install()]);
    expect(first).toEqual(second);
    expect(first.state).toBe("installing");
    expect(fetchFile).toHaveBeenCalledOnce();
    expect(fetchFile).toHaveBeenCalledWith(E2B_CHECKPOINT.url, { signal: expect.any(AbortSignal) });
    stream.enqueue(bytes.subarray(0, 6));
    await vi.waitFor(async () => expect(await service.status()).toMatchObject({ state: "installing", downloadedBytes: 6 }));
    expect(await readdir(dir)).not.toContain(artifact.name);
    expect(await service.install()).toMatchObject({ downloadedBytes: 6 });
    stream.enqueue(bytes.subarray(6));
    stream.close();
    await vi.waitFor(async () => expect((await service.status()).state).toBe("installed"));
    expect(await readdir(dir)).toEqual([artifact.name]);
    expect(await readFile(path.join(dir, artifact.name))).toEqual(bytes);
    expect(fetchFile).toHaveBeenCalledTimes(1);
  });

  it.each(["short", "oversize", "checksum", "network"])("can retry a %s failure without activating a partial model", async reason => {
    const invalid = reason === "short" ? bytes.subarray(0, -1) : Buffer.alloc(artifact.bytes + Number(reason === "oversize"));
    const fetchFile = vi.fn<typeof fetch>().mockResolvedValueOnce(
      reason === "network" ? new Response(null, { status: 503 }) : new Response(invalid),
    ).mockResolvedValueOnce(new Response(bytes));
    const service = installer(fetchFile);
    await service.install();
    await vi.waitFor(async () => expect(await service.status()).toMatchObject({ state: "error", error: expect.any(String) }));
    expect(await readdir(dir)).toEqual([]);
    await service.install();
    await vi.waitFor(async () => expect((await service.status()).state).toBe("installed"));
    expect(fetchFile).toHaveBeenCalledTimes(2);
  });

  it("keeps the existing file intact when an interrupted repair is closed", async () => {
    const file = path.join(dir, artifact.name);
    await writeFile(file, "corrupt");
    const fetchFile = vi.fn<typeof fetch>(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(bytes.subarray(0, 3)); },
    })));
    const service = installer(fetchFile);
    await service.install();
    await vi.waitFor(async () => expect(await service.status()).toMatchObject({ downloadedBytes: 3 }));
    await service.close();
    expect(await readFile(file, "utf8")).toBe("corrupt");
    expect(await readdir(dir)).toEqual([artifact.name]);
  });
});
