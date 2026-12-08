import { readFile } from "node:fs/promises";
import path from "node:path";
import { Tokenizer } from "@huggingface/tokenizers";
import * as ort from "onnxruntime-node";
import type { HummingModelStatus } from "@stm/shared";
import type { MusicSearch } from "../../ports/semantic-search";
import { toSimplified } from "../lyrics/text";
import { createModelPackage, type ModelArtifact } from "./model-package";

const origin = "https://huggingface.co/Xenova/opus-mt-zh-en/resolve/39d480d52a9ea3065a1f117adfe4dbc55de10e6f/";
const parts: ModelArtifact[] = [
  { name: "encoder_model_quantized.onnx", bytes: 52899742, sha256: "84d5e171b626bc8b6b220d022ac58696e9528c25deeacca62b5cbf4364547a99", url: origin + "onnx/encoder_model_quantized.onnx" },
  { name: "decoder_model_quantized.onnx", bytes: 59842102, sha256: "debcc3054b9ff9aaed972bd6e251a459abe1e2f1402da1efa63163dc2f46ef73", url: origin + "onnx/decoder_model_quantized.onnx" },
  { name: "tokenizer.json", bytes: 6381339, sha256: "b306d0301cf280bfd647d7067b5ade2a97b987e6d678df110703c002433643ff", url: origin + "tokenizer.json" },
  { name: "tokenizer_config.json", bytes: 282, sha256: "08849acc0a539c4749d8665e9d6217735503a97871ccebeea8a762d5fba1acf7", url: origin + "tokenizer_config.json" },
];

const idsTensor = (ids: number[]) => new ort.Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]);

export function createQueryTranslator(dir: string) {
  const files = createModelPackage(dir, parts);
  const options = { executionProviders: ["cpu"], intraOpNumThreads: 2, interOpNumThreads: 1 };
  async function load() {
    const [tokens, config] = await Promise.all(parts.slice(2).map(f => readFile(path.join(dir, f.name), "utf8")));
    const tokenizer = new Tokenizer(JSON.parse(tokens!), JSON.parse(config!));
    const encoder = await ort.InferenceSession.create(path.join(dir, parts[0]!.name), options);
    try {
      const decoder = await ort.InferenceSession.create(path.join(dir, parts[1]!.name), options);
      return { tokenizer, encoder, decoder };
    } catch (error) {
      await encoder.release();
      throw error;
    }
  }
  let sessions: ReturnType<typeof load> | undefined;
  const translations = new Map<string, string>();
  return {
    ...files,
    async translate(query: string, signal?: AbortSignal) {
      if (!/\p{Script=Han}/u.test(query)) return query;
      signal?.throwIfAborted();
      if ((await files.status()).state !== "installed") throw new Error("請先安裝歌曲聲音搜尋模型。");
      const cached = translations.get(query);
      if (cached) return cached;
      sessions ??= load().catch(error => { sessions = undefined; throw error; });
      const { encoder, decoder, tokenizer } = await sessions;
      const ids = tokenizer.encode(toSimplified(query.normalize("NFKC"))).ids;
      const mask = idsTensor(ids.map(() => 1));
      const hidden = await encoder.run({ input_ids: idsTensor(ids), attention_mask: mask });
      const generated = [65000]; // Marian's decoder starts on its pad token, EOS is 0.
      for (let i = 0; i < Math.min(100, ids.length * 3 + 12); i++) {
        signal?.throwIfAborted();
        const result = await decoder.run({ input_ids: idsTensor(generated), encoder_attention_mask: mask,
          encoder_hidden_states: hidden.last_hidden_state! }, ["logits"]);
        const logits = result.logits!;
        const vocabulary = logits.dims[2]!;
        const start = (generated.length - 1) * vocabulary;
        const values = logits.data as Float32Array;
        let next = 0;
        for (let t = 1; t < vocabulary - 1; t++) if (values[start + t]! > values[start + next]!) next = t;
        if (next === 0) break;
        generated.push(next);
      }
      const text = tokenizer.decode(generated.slice(1), { skip_special_tokens: true }).trim();
      if (!text) throw new Error("查詢文字無法翻譯。");
      if (translations.size >= 16) translations.delete(translations.keys().next().value!);
      translations.set(query, text);
      return text;
    },
    async close() {
      await files.close();
      const loaded = await sessions?.catch(() => undefined);
      if (loaded) await Promise.all([loaded.encoder.release(), loaded.decoder.release()]);
    },
  };
}

export function withQueryTranslation(music: MusicSearch & { close(): Promise<void> }, dir: string) {
  const translator = createQueryTranslator(dir);
  function combine([sound, language]: HummingModelStatus[]): HummingModelStatus {
    const states = [sound!, language!];
    const failed = states.find(s => s.state === "error");
    return {
      state: states.every(s => s.state === "installed") ? "installed" : states.some(s => s.state === "installing")
        ? "installing" : failed ? "error" : "absent",
      error: failed?.error, totalBytes: states.reduce((n, s) => n + s.totalBytes, 0),
      downloadedBytes: states.reduce((n, s) => n + s.downloadedBytes, 0),
      name: "LAION-CLAP Music + OPUS-MT", description: "以中、英文描述搜尋已有聲音向量的歌曲，含本機中譯英模型。",
    };
  }
  return {
    status: async () => combine(await Promise.all([music.status(), translator.status()])),
    install: async () => combine(await Promise.all([music.install(), translator.install()])),
    async search(tracks: Parameters<MusicSearch["search"]>[0], q: string, signal?: AbortSignal) {
      return music.search(tracks, await translator.translate(q, signal), signal);
    },
    async close() { await Promise.all([music.close(), translator.close()]); },
  };
}
