import { HUMMING_MAX_SECONDS, HUMMING_MIN_SECONDS, HUMMING_SAMPLE_RATE as sampleRate } from "@stm/shared";

/** Convert a browser-supported recording to signed 16-bit, little-endian mono PCM. */
export async function decodeHummingFile(file: File, signal: AbortSignal, source: "upload" | "microphone" = "upload"): Promise<ArrayBuffer> {
  if (file.size > 15 * 1024 * 1024) throw new Error("檔案太大，請選擇 15 MiB 以內的音檔。");
  if (!file.size) throw new Error("音檔是空的，請選擇其他檔案。");
  if (typeof OfflineAudioContext === "undefined") throw new Error("這個瀏覽器無法讀取音檔，請改用支援 Web Audio 的瀏覽器。");
  const bytes = await file.arrayBuffer();
  signal.throwIfAborted();
  // decodeAudioData resamples to its context's rate and preserves all input channels.
  const context = new OfflineAudioContext(1, 1, sampleRate);
  const audio = await context.decodeAudioData(bytes).catch(() => {
    throw new Error("無法讀取這個音檔，請試試 WAV、MP3 或 M4A。");
  });
  signal.throwIfAborted();
  // A delayed stop event or an encoder's trailing frame can exceed the mic's deadline.
  // Uploaded files always retain their complete length.
  const frames = source === "microphone" ? Math.min(audio.length, HUMMING_MAX_SECONDS * sampleRate) : audio.length;
  if (frames < HUMMING_MIN_SECONDS * sampleRate || frames > HUMMING_MAX_SECONDS * sampleRate) {
    throw new Error("錄音長度須介於 2 至 30 秒，請選擇符合長度的片段。");
  }
  const channels = Array.from({ length: audio.numberOfChannels }, (_, index) => audio.getChannelData(index));
  const pcm = new ArrayBuffer(frames * 2);
  const output = new DataView(pcm);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (const channel of channels) sum += channel[i]!;
    const sample = Math.max(-1, Math.min(1, sum / channels.length));
    output.setInt16(i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return pcm;
}
