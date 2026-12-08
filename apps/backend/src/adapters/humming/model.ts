import path from "node:path";
import * as ort from "onnxruntime-node";
import { HummingModelRequiredError } from "../../domain/humming";
import { buildE2bGraph } from "./e2b-graph";
import { checkCancellation } from "./cancellation";
import { checkpointStamp, E2B_CHECKPOINT, readVerifiedCheckpoint } from "./model-files";

export const EMBEDDING_SIZE = 256;

export function createEncoder(cacheDir: string) {
  const file = path.join(cacheDir, E2B_CHECKPOINT.name);
  let session: { stamp: string; ready: Promise<ort.InferenceSession> } | undefined;
  async function load() {
    const bytes = await readVerifiedCheckpoint(file);
    return ort.InferenceSession.create(buildE2bGraph(bytes), {
      executionProviders: ["cpu"], intraOpNumThreads: 4, interOpNumThreads: 1, executionMode: "sequential",
    });
  }

  // Each segment contains alternating, key-normalized pitch and voicing features.
  return async (segments: readonly Float32Array[], flag?: Int32Array): Promise<Float32Array> => {
    checkCancellation(flag);
    const stamp = await checkpointStamp(file, E2B_CHECKPOINT.bytes);
    if (!stamp) throw new HummingModelRequiredError("請先安裝哼唱模型。");
    if (session?.stamp !== stamp) {
      const ready = load().catch(error => { if (session?.ready === ready) session = undefined; throw error; });
      session = { stamp, ready };
    }
    const model = await session.ready;
    checkCancellation(flag);
    const batch = segments.length;
    const frames = Math.max(...segments.map(segment => segment.length / 2));
    const tokens = Math.ceil(frames / 2);
    const features = new Float32Array(batch * frames * 2);
    const mask = new Float32Array(batch * frames);
    const bias = new Float32Array(batch * tokens);
    const positions = new Float32Array(tokens * EMBEDDING_SIZE);
    for (const [index, segment] of segments.entries()) {
      features.set(segment, index * frames * 2);
      mask.fill(1, index * frames, index * frames + segment.length / 2);
      bias.fill(-1e4, index * tokens + Math.ceil(segment.length / 4), (index + 1) * tokens);
    }
    for (let dim = 0; dim < EMBEDDING_SIZE; dim += 2) {
      const rate = Math.pow(10000, -dim / EMBEDDING_SIZE);
      for (let t = 0; t < tokens; t++) {
        const offset = t * EMBEDDING_SIZE + dim;
        positions[offset] = Math.sin(t * rate);
        positions[offset + 1] = Math.cos(t * rate);
      }
    }
    const feeds = {
      features: new ort.Tensor("float32", features, [batch, frames, 2]),
      frame_mask: new ort.Tensor("float32", mask, [batch, 1, frames]),
      attention_bias: new ort.Tensor("float32", bias, [batch, 1, 1, tokens]),
      positions: new ort.Tensor("float32", positions, [tokens, EMBEDDING_SIZE]),
    };
    const result = await model.run(feeds);
    const output = result.embedding?.data;
    if (!(output instanceof Float32Array)) throw new Error("哼唱模型回傳的向量格式有誤。");
    return output;
  };
}
