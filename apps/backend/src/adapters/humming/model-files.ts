import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { HummingModelRequiredError } from "../../domain/humming";

export const MODEL_REVISION = "f2b7417fba6c1a5293c2a40bfce3dc4b4e64ec5c";
export const E2B_CHECKPOINT = {
  name: "e2b-" + MODEL_REVISION + ".safetensors",
  url: "https://huggingface.co/luigir5/hum2song/resolve/" + MODEL_REVISION + "/e2b/model.safetensors",
  bytes: 20_679_624,
  sha256: "1ff8949ad29f311d0874457bbd5bfa76abed5e4ca07d7b69f773ce690551bc09",
};

function isMissing(error: unknown) {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export async function checkpointStamp(file: string, expectedBytes: number): Promise<string | undefined> {
  try {
    const info = await stat(file, { bigint: true });
    if (!info.isFile() || info.size !== BigInt(expectedBytes)) {
      throw new HummingModelRequiredError("哼唱模型檔案不完整，請重新安裝。");
    }
    return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("-");
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export async function readVerifiedCheckpoint(file: string, artifact = E2B_CHECKPOINT): Promise<Buffer> {
  const handle = await open(file, "r").catch(error => {
    if (isMissing(error)) throw new HummingModelRequiredError("請先安裝哼唱模型。");
    throw error;
  });
  try {
    const info = await handle.stat();
    if (info.isFile() && info.size === artifact.bytes) {
      const data = await handle.readFile();
      if (data.length === artifact.bytes && createHash("sha256").update(data).digest("hex") === artifact.sha256) {
        return data;
      }
    }
    throw new HummingModelRequiredError("哼唱模型檔案驗證失敗，請重新安裝。");
  } finally {
    await handle.close();
  }
}

export async function readCached(file: string): Promise<Buffer | undefined> {
  try {
    return await readFile(file);
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw error;
  }
}

export async function saveCached(file: string, data: Uint8Array): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, data, { flag: "wx" });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}
