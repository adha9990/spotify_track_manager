import { HUMMING_MAX_SECONDS, HUMMING_MIN_SECONDS, HUMMING_SAMPLE_RATE as RATE } from "@stm/shared";
import { UnusableHummingError } from "../../domain/humming";
import type { MelodySong } from "../../ports/humming";
import { checkCancellation } from "./cancellation";

const FPS = 50;
const HOP = RATE / FPS;
const WINDOW = FPS * 8;
const STRIDE = FPS * 4;

function median(sorted: readonly number[]): number {
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

export function singingContour(samples: Int16Array, flag?: Int32Array): Float32Array {
  checkCancellation(flag);
  if (samples.length < RATE * HUMMING_MIN_SECONDS || samples.length > RATE * HUMMING_MAX_SECONDS) {
    throw new UnusableHummingError(`請選擇 ${HUMMING_MIN_SECONDS} 到 ${HUMMING_MAX_SECONDS} 秒的哼唱錄音。`);
  }
  // YIN's cumulative mean-normalized difference, using 40 ms frames at a 20 ms hop.
  const width = 2 * HOP;
  const shortest = Math.floor(RATE / 700);
  const longest = Math.floor(RATE / 65);
  const padded = new Float32Array(samples.length + width + longest);
  for (let i = 0; i < samples.length; i++) padded[i + HOP] = samples[i]! / 32768;
  const pitch = new Float32Array(Math.ceil(samples.length / HOP)).fill(NaN);
  const difference = new Float64Array(longest + 1);
  for (let frame = 0; frame < pitch.length; frame++) {
    if (frame % 20 === 0) checkCancellation(flag);
    const start = frame * HOP;
    let power = 0;
    for (let i = 0; i < width; i++) power += padded[start + i]! ** 2;
    if (power < width * 0.008 ** 2) continue;
    let sum = 0;
    for (let lag = 1; lag <= longest; lag++) {
      let energy = 0;
      for (let i = start; i < start + width; i++) energy += (padded[i]! - padded[i + lag]!) ** 2;
      sum += energy;
      difference[lag] = sum === 0 ? 1 : energy * lag / sum;
    }
    let lag = shortest;
    while (lag <= longest && difference[lag]! >= 0.18) lag++;
    if (lag > longest) continue;
    while (lag < longest && difference[lag + 1]! < difference[lag]!) lag++;
    pitch[frame] = 69 + 12 * Math.log2(RATE / lag / 440);
  }
  // Very short voiced runs generally occur at consonants and noise transients.
  let start = 0;
  while (start < pitch.length) {
    if (!Number.isFinite(pitch[start])) { start++; continue; }
    let end = start + 1;
    while (end < pitch.length && Number.isFinite(pitch[end])) end++;
    if (end - start < 3) pitch.fill(NaN, start, end);
    start = end;
  }
  const voiced = [...pitch].filter(Number.isFinite).sort((a, b) => a - b);
  if (voiced.length < FPS || voiced[Math.floor(voiced.length * 0.9)]! - voiced[Math.floor(voiced.length * 0.1)]! < 0.6) {
    throw new UnusableHummingError("錄音中找不到足夠的旋律，請再哼一段有音高變化的樂句。");
  }
  // Suppress isolated octave errors and smooth the remaining pitch trace.
  const source = pitch.slice();
  for (let i = 0; i < pitch.length; i++) {
    if (!Number.isFinite(source[i])) continue;
    const nearby = [...source.subarray(Math.max(0, i - 12), i + 13)].filter(Number.isFinite).sort((a, b) => a - b);
    const difference = median(nearby) - source[i]!;
    if (Math.abs(difference) > 9) pitch[i] = source[i]! + 12 * Math.round(difference / 12);
  }
  const folded = pitch.slice();
  for (let i = 1; i < pitch.length - 1; i++) {
    const a = folded[i - 1]!, b = folded[i]!, c = folded[i + 1]!;
    if (Number.isFinite(a + b + c)) pitch[i] = a + b + c - Math.min(a, b, c) - Math.max(a, b, c);
  }
  return pitch;
}

export function referenceContour(notes: MelodySong["notes"]): Float32Array {
  let endSeconds = 0;
  for (const [, end] of notes) endSeconds = Math.max(endSeconds, end);
  // Leave unvoiced frames as NaN so MIDI rests influence the encoder's voicing channel.
  const pitch = new Float32Array(Math.ceil(endSeconds * FPS)).fill(NaN);
  for (const [start, end, midi] of notes) {
    const from = Math.max(0, Math.ceil(start * FPS - 0.5));
    const to = Math.min(pitch.length, Math.ceil(end * FPS - 0.5));
    for (let i = from; i < to; i++) {
      if (!Number.isFinite(pitch[i]) || midi > pitch[i]!) pitch[i] = midi;
    }
  }
  return pitch;
}

export function segments(pitch: Float32Array): {offset: number; features: Float32Array}[] {
  let first = 0, end = pitch.length;
  while (first < end && !Number.isFinite(pitch[first])) first++;
  while (end > first && !Number.isFinite(pitch[end - 1])) end--;
  if (end === first) return [];
  const last = Math.max(first, end - WINDOW);
  const result: {offset: number; features: Float32Array}[] = [];
  for (let start = first; ; start = Math.min(start + STRIDE, last)) {
    let left = start, right = Math.min(end, start + WINDOW);
    while (left < right && !Number.isFinite(pitch[left])) left++;
    while (right > left && !Number.isFinite(pitch[right - 1])) right--;
    const slice = pitch.subarray(left, right);
    const voiced = [...slice].filter(Number.isFinite).sort((a, b) => a - b);
    if (voiced.length >= FPS / 2) {
      const center = median(voiced);
      const features = new Float32Array(2 * slice.length);
      for (let t = 0; t < slice.length; t++) {
        if (!Number.isFinite(slice[t])) continue;
        features[t * 2] = (slice[t]! - center) / 12;
        features[t * 2 + 1] = 1;
      }
      result.push({ offset: left / FPS, features });
    }
    if (start === last) break;
  }
  return result;
}
