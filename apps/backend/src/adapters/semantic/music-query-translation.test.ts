import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createQueryTranslator } from "./music-query-translation";

it("leaves the data directory untouched when a Chinese description is used before installation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "stm-translation-"));
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected request"));
  const translator = createQueryTranslator(dir);
  try {
    expect((await translator.status()).state).toBe("absent");
    expect(await translator.translate("solo piano")).toBe("solo piano");
    await expect(translator.translate("鋼琴獨奏")).rejects.toThrow("安裝");
    expect(network).not.toHaveBeenCalled();
    expect(await readdir(dir)).toEqual([]);
  } finally {
    network.mockRestore();
    await translator.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const realModel = process.env.STM_TRANSLATION_TEST_DIR;
it.skipIf(!realModel)("translates a Chinese sound query into an English instrument description locally", async () => {
  const translator = createQueryTranslator(realModel!);
  try {
    expect(await translator.translate("雨夜，低沉溫柔的鋼琴獨奏")).toMatch(/piano/i);
  } finally { await translator.close(); }
});
