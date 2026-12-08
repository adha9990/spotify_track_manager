import { readFile } from "node:fs/promises";
import path from "node:path";
import { Tokenizer } from "@huggingface/tokenizers";
import { CLAP_AUDIO_SPACE } from "@stm/shared";
import * as ort from "onnxruntime-node";
import type { ModelArtifact } from "../semantic/model-package";

export const MUSIC_MODEL_NAME = "LAION-CLAP Music";
export const MUSIC_EMBEDDING_SPACE = CLAP_AUDIO_SPACE;
export const MODEL_REVISION = "d4d4372c9894b975ec118589b4f4328103796e15";
const source = "https://huggingface.co/muzaiten/clap-htsat-base-onnx/resolve/" + MODEL_REVISION + "/";
export const MUSIC_MODEL_ARTIFACTS: readonly ModelArtifact[] = [
  { name: "text.onnx", url: source + "text.onnx", bytes: 501450229,
    sha256: "069e323e309284ae9aca6587b884afcd38f943fa1cba260823f4673b18f09a26" },
  { name: "tokenizer.json", url: source + "tokenizer.json", bytes: 3558642,
    sha256: "2bb1a22cfbe25b8e5a232b7fc4d7fc5073923b45724a5f813b00811bb6620f66" },
];

export async function loadTextTower(modelDir: string) {
  const vocab = JSON.parse(await readFile(path.join(modelDir, "tokenizer.json"), "utf8"));
  const tokenizer = new Tokenizer(vocab, { bos_token: "<s>", eos_token: "</s>", pad_token: "<pad>", unk_token: "<unk>" });
  const session = await ort.InferenceSession.create(path.join(modelDir, "text.onnx"), {
    executionProviders: ["cpu"], intraOpNumThreads: 4, interOpNumThreads: 1,
  });
  return {
    async encode(q: string): Promise<Float32Array> {
      // This export has the original RoBERTa BOS/EOS tokens and a fixed 77-token input.
      const tokens = tokenizer.encode(q).ids.slice(0, 77);
      if (tokens.length === 77) tokens[76] = 2;
      const ids = new BigInt64Array(77).fill(1n);
      const mask = new BigInt64Array(77);
      tokens.forEach((token, at) => { ids[at] = BigInt(token); mask[at] = 1n; });
      const tensors = await session.run({
        input_ids: new ort.Tensor("int64", ids, [1, 77]),
        attention_mask: new ort.Tensor("int64", mask, [1, 77]),
      });
      const vector = tensors[session.outputNames[0]!]?.data;
      if (!(vector instanceof Float32Array) || vector.length !== 512) throw new Error("文字模型輸出格式錯誤。");
      return vector;
    },
    close: () => session.release(),
  };
}
