import { onnx } from "onnx-proto";

// Reconstruct the published hum2song E2b contour encoder from its original weights.
// The calling adapter verifies the exact checkpoint digest before parsing this header.
type WeightHeader = Record<string, { shape: number[]; data_offsets: [number, number] }>;
const float = onnx.TensorProto.DataType.FLOAT;
const int64 = onnx.TensorProto.DataType.INT64;

export function buildE2bGraph(checkpoint: Buffer): Uint8Array {
  const headerEnd = 8 + Number(checkpoint.readBigUInt64LE());
  const weights: WeightHeader = JSON.parse(checkpoint.toString("utf8", 8, headerEnd));
  const initializer: onnx.ITensorProto[] = [];
  const node: onnx.INodeProto[] = [];
  for (const [name, tensor] of Object.entries(weights)) {
    if (name === "log_temperature") continue; // Only used during contrastive training.
    const [from, to] = tensor.data_offsets;
    initializer.push({ name, dims: tensor.shape, dataType: float, rawData: checkpoint.subarray(headerEnd + from, headerEnd + to) });
  }
  function operation(opType: string, input: string[], attributes: Record<string, number | number[]> = {}): string {
    const output = opType + "_" + node.length;
    const attribute = Object.entries(attributes).map(([name, value]) => Array.isArray(value)
      ? { name, type: onnx.AttributeProto.AttributeType.INTS, ints: value }
      : { name, type: onnx.AttributeProto.AttributeType.INT, i: value });
    node.push({ opType, input, output: [output], attribute });
    return output;
  }
  function ints(name: string, values: number[]): string {
    initializer.push({ name, dims: [values.length], dataType: int64, int64Data: values });
    return name;
  }
  const transpose = (x: string, perm: number[]) => operation("Transpose", [x], { perm });
  const add = (a: string, b: string) => operation("Add", [a, b]);
  function linear(x: string, name: string): string {
    return add(operation("MatMul", [x, transpose(name + ".weight", [1, 0])]), name + ".bias");
  }
  const normalize = (x: string, name: string) =>
    operation("LayerNormalization", [x, name + ".weight", name + ".bias"]);
  function conv(x: string, name: string, stride: number): string {
    const convolved = operation("Conv", [x, name + ".weight", name + ".bias"], { pads: [2, 2], strides: [stride] });
    return operation("Gelu", [convolved]);
  }

  const headsShape = ints("heads_shape", [0, 0, 4, 64]);
  const hiddenShape = ints("hidden_shape", [0, 0, 256]);
  const poolAxis = ints("pool_axis", [1]);
  const squeezeAxes = ints("squeeze_axes", [1, 2]);
  const lastAxis = ints("last_axis", [2]);
  initializer.push({ name: "qk_scale", dims: [], dataType: float, floatData: [1 / 8] });

  const front = conv(transpose("features", [0, 2, 1]), "front.first", 1);
  const downsampled = conv(operation("Mul", [front, "frame_mask"]), "front.second", 2);
  let hidden = add(transpose(downsampled, [0, 2, 1]), "positions");
  for (let i = 0; i < 6; i++) {
    const layer = "transformer.layers." + i;
    const attn = layer + ".self_attn";
    const norm = normalize(hidden, layer + ".norm1");
    const qkv = add(operation("MatMul", [norm, transpose(attn + ".in_proj_weight", [1, 0])]), attn + ".in_proj_bias");
    const split = ["q", "k", "v"].map(label => label + i);
    node.push({ opType: "Split", input: [qkv], output: split, attribute: [
      { name: "axis", type: onnx.AttributeProto.AttributeType.INT, i: -1 },
      { name: "num_outputs", type: onnx.AttributeProto.AttributeType.INT, i: 3 },
    ] });
    const heads = (x: string, perm: number[]) => transpose(operation("Reshape", [x, headsShape]), perm);
    const q = heads(split[0]!, [0, 2, 1, 3]);
    const k = heads(split[1]!, [0, 2, 3, 1]);
    const v = heads(split[2]!, [0, 2, 1, 3]);
    const weights = operation("Softmax", [add(operation("Mul", [operation("MatMul", [q, k]), "qk_scale"]), "attention_bias")]);
    const context = operation("Reshape", [transpose(operation("MatMul", [weights, v]), [0, 2, 1, 3]), hiddenShape]);
    hidden = add(hidden, linear(context, attn + ".out_proj"));
    const inner = linear(normalize(hidden, layer + ".norm2"), layer + ".linear1");
    hidden = add(hidden, linear(operation("Relu", [inner]), layer + ".linear2"));
  }
  hidden = normalize(hidden, "norm");
  const logits = operation("Squeeze", [linear(hidden, "pool.score"), lastAxis]);
  const validScores = add(logits, operation("Squeeze", ["attention_bias", squeezeAxes]));
  const poolWeights = operation("Unsqueeze", [operation("Softmax", [validScores]), lastAxis]);
  const pooled = operation("ReduceSum", [operation("Mul", [hidden, poolWeights]), poolAxis], { keepdims: 0 });
  const projected = linear(operation("Gelu", [linear(pooled, "proj.0")]), "proj.2");
  node.push({ opType: "LpNormalization", input: [projected], output: ["embedding"], attribute: [
    { name: "axis", type: onnx.AttributeProto.AttributeType.INT, i: -1 },
    { name: "p", type: onnx.AttributeProto.AttributeType.INT, i: 2 },
  ] });

  function value(name: string, shape: (number | string)[]): onnx.IValueInfoProto {
    const dim = shape.map(size => typeof size === "number" ? { dimValue: size } : { dimParam: size });
    return { name, type: { tensorType: { elemType: float, shape: { dim } } } };
  }
  return onnx.ModelProto.encode({
    irVersion: 9, opsetImport: [{ version: 20 }],
    graph: {
      name: "hum2song-e2b", node, initializer,
      input: [value("features", ["batch", "frames", 2]), value("frame_mask", ["batch", 1, "frames"]),
        value("attention_bias", ["batch", 1, 1, "tokens"]), value("positions", ["tokens", 256])],
      output: [value("embedding", ["batch", 256])],
    },
  }).finish();
}
