import { readFile } from "node:fs/promises";
import path from "node:path";
import { Tokenizer } from "@huggingface/tokenizers";
import * as ort from "onnxruntime-node";
import { semanticArtifacts, SEMANTIC_DIMENSIONS, SEMANTIC_MODEL_REVISION } from "./manifest";
import { createModelPackage } from "./model-package";

export { SEMANTIC_DIMENSIONS, SEMANTIC_MODEL_ID, SEMANTIC_MODEL_REVISION } from "./manifest";

const maxTokens = 128; // sentence-transformers' sentence_bert_config.json
const batchSize = 8;

function tokenIds(tokenizer: Tokenizer, text: string): number[] {
  const { ids } = tokenizer.encode(text, { add_special_tokens: true });
  if (ids.length <= maxTokens) return ids;
  return [...ids.slice(0, maxTokens - 1), ids[ids.length - 1]!];
}

async function embed(session: ort.InferenceSession, tokenizer: Tokenizer, texts: readonly string[]) {
  const rows = texts.map(text => tokenIds(tokenizer, text));
  const length = Math.max(...rows.map(ids => ids.length));
  const shape = [rows.length, length];
  const tokens = new BigInt64Array(rows.length * length).fill(BigInt(tokenizer.token_to_id("<pad>")!));
  const mask = new BigInt64Array(tokens.length);
  for (const [index, ids] of rows.entries()) {
    const offset = index * length;
    tokens.set(ids.map(BigInt), offset);
    mask.fill(1n, offset, offset + ids.length);
  }
  const feeds: Record<string, ort.Tensor> = {
    input_ids: new ort.Tensor("int64", tokens, shape),
    attention_mask: new ort.Tensor("int64", mask, shape),
  };
  if (session.inputNames.includes("token_type_ids")) {
    feeds.token_type_ids = new ort.Tensor("int64", new BigInt64Array(tokens.length), shape);
  }
  const output = await session.run(feeds);
  const hidden = output.last_hidden_state;
  if (!hidden || !(hidden.data instanceof Float32Array) || hidden.dims[0] !== rows.length ||
      hidden.dims[1] !== length || hidden.dims[2] !== SEMANTIC_DIMENSIONS) {
    throw new Error("歌詞語意模型輸出格式有誤。");
  }
  const values = hidden.data;
  return rows.map((ids, row) => {
    const vector = new Float32Array(SEMANTIC_DIMENSIONS);
    for (let token = 0; token < ids.length; token++) {
      const start = (row * length + token) * SEMANTIC_DIMENSIONS;
      for (let dim = 0; dim < vector.length; dim++) vector[dim] = vector[dim]! + values[start + dim]!;
    }
    // L2-normalized masked mean equals L2-normalized masked sum.
    const norm = Math.hypot(...vector);
    if (!Number.isFinite(norm) || !norm) throw new Error("歌詞語意模型回傳了無效向量。");
    for (let dim = 0; dim < vector.length; dim++) vector[dim] = vector[dim]! / norm;
    return vector;
  });
}

export function createSemanticEncoder(cacheDir: string, fetchFile: typeof fetch = fetch) {
  const directory = path.join(cacheDir, SEMANTIC_MODEL_REVISION);
  const files = createModelPackage(directory, semanticArtifacts, fetchFile);
  async function load() {
    const [json, config] = await Promise.all(["tokenizer.json", "tokenizer_config.json"].map(
      file => readFile(path.join(directory, file), "utf8")
    ));
    const tokenizer = new Tokenizer(JSON.parse(json!), JSON.parse(config!));
    const session = await ort.InferenceSession.create(path.join(directory, "model_quantized.onnx"), {
      executionProviders: ["cpu"], intraOpNumThreads: 4, interOpNumThreads: 1, executionMode: "sequential",
    });
    return { tokenizer, session };
  }

  let loaded: ReturnType<typeof load> | undefined;
  const active = new Set<Promise<Float32Array[]>>();
  let closed = false;
  async function encode(texts: readonly string[]) {
    if ((await files.status()).state !== "installed") throw new Error("請先安裝歌詞語意模型。");
    if (!texts.length) return [];
    loaded ??= load().catch(error => { loaded = undefined; throw error; });
    const { tokenizer, session } = await loaded;
    const vectors: Float32Array[] = [];
    for (let start = 0; start < texts.length; start += batchSize) {
      vectors.push(...await embed(session, tokenizer, texts.slice(start, start + batchSize)));
    }
    return vectors;
  }

  return {
    status: files.status,
    install: files.install,
    async encode(texts: readonly string[]) {
      if (closed) throw new Error("歌詞語意模型已關閉。");
      const operation = encode(texts);
      active.add(operation);
      try { return await operation; } finally { active.delete(operation); }
    },
    async close() {
      if (closed) return;
      closed = true;
      await files.close();
      await Promise.allSettled(active);
      await (await loaded)?.session.release();
      loaded = undefined;
    },
  };
}
