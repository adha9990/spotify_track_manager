import type { ModelArtifact } from "./model-package";

// The Apache-2.0 sentence-transformers model, published in ONNX format by Xenova.
// https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2
export const SEMANTIC_MODEL_REVISION = "2c4055b12046f11709e9df2c122e59ffbdc2f900";
const repo = "Xenova/paraphrase-multilingual-MiniLM-L12-v2";
export const SEMANTIC_MODEL_ID = repo + "@" + SEMANTIC_MODEL_REVISION + ":q8-mean-l2-v1";
export const SEMANTIC_DIMENSIONS = 384;
const base = "https://huggingface.co/" + repo + "/resolve/" + SEMANTIC_MODEL_REVISION + "/";

export const semanticArtifacts: readonly ModelArtifact[] = [
  { name: "model_quantized.onnx", url: base + "onnx/model_quantized.onnx", bytes: 118_308_126,
    sha256: "66fc00f5f29afcaff34092e1bdd20008ca3918265a82fb9695a551e510cc4ebc" },
  { name: "tokenizer.json", url: base + "tokenizer.json", bytes: 17_082_913,
    sha256: "b60b6b43406a48bf3638526314f3d232d97058bc93472ff2de930d43686fa441" },
  { name: "tokenizer_config.json", url: base + "tokenizer_config.json", bytes: 496,
    sha256: "3f5961b9ac86288cccdb97f32fb848d6187c78e1603958c53f3ea1f296b7d8a2" },
];
