import { HUMMING_MAX_SECONDS, HUMMING_MIN_SECONDS, HUMMING_SAMPLE_RATE, SpotifyIdSchema, type PlaylistContents } from "@stm/shared";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { HummingModelRequiredError, UnusableHummingError } from "../domain/humming";
import type { HummingModelInstaller } from "../ports/humming";
import type { SpotifyGateway } from "../ports/spotify-gateway";
import type { HummingSearch } from "../services/humming-search";
import { registerModelRoute } from "./model-routes";

const filtersSchema = z.object({
  artist: z.string().trim().max(200).optional(),
  language: z.enum(["zh", "en"]).optional(),
});
const path = "/api/playlists/:id/humming";
const bytesPerSecond = HUMMING_SAMPLE_RATE * Int16Array.BYTES_PER_ELEMENT;

function sendSearchError(reply: FastifyReply, error: unknown) {
  if (error instanceof HummingModelRequiredError) {
    return reply.code(409).send({ error: error.message, code: "HUMMING_MODEL_REQUIRED" });
  }
  if (error instanceof UnusableHummingError) {
    return reply.code(422).send({ error: "錄音中聽不到清楚的旋律，請換一段連續哼唱的錄音。" });
  }
  reply.log.warn({ error: error instanceof Error ? error.name : "unknown" }, "Melody search unavailable");
  return reply.code(503).send({ error: "旋律資料暫時無法載入，請稍後重試。" });
}

export function registerHummingRoutes(
  app: FastifyInstance,
  gatewayFor: (request: FastifyRequest) => Pick<SpotifyGateway, "fetchPlaylistEntries">,
  humming: HummingSearch,
  model: HummingModelInstaller,
  libraryFor?: (request: FastifyRequest) => Promise<PlaylistContents>,
) {
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer" }, (_req, body, done) => done(null, body));
  registerModelRoute(app, "humming", model);

  type SourceRequest = FastifyRequest<{ Params: { id?: string } }>;
  function sourceFor(req: SourceRequest) {
    const gateway = gatewayFor(req);
    if (req.params.id === undefined && libraryFor) return () => libraryFor(req);
    const id = SpotifyIdSchema.safeParse(req.params.id);
    if (!id.success) throw Object.assign(new Error("歌單 ID 格式錯誤"), { statusCode: 400 });
    return () => gateway.fetchPlaylistEntries(id.data);
  }

  async function coverage(req: SourceRequest, reply: FastifyReply) {
    const playlist = await sourceFor(req)();
    try {
      return humming.coverage(playlist);
    } catch (error) {
      return sendSearchError(reply, error);
    }
  }

  async function search(req: SourceRequest, reply: FastifyReply) {
    const load = sourceFor(req);
    const filters = filtersSchema.safeParse(req.query);
    if (!filters.success) return reply.code(400).send({ error: "篩選條件格式錯誤" });
    const pcm = req.body;
    if (!Buffer.isBuffer(pcm)) return reply.code(415).send({ error: "請上傳單聲道 PCM 錄音。" });
    if (pcm.length < bytesPerSecond * HUMMING_MIN_SECONDS || pcm.length % 2 !== 0) {
      return reply.code(400).send({ error: `請使用 ${HUMMING_MIN_SECONDS} 至 ${HUMMING_MAX_SECONDS} 秒的完整錄音。` });
    }
    if ((await model.status()).state !== "installed") return sendSearchError(reply, new HummingModelRequiredError());
    const samples = new Int16Array(pcm.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = pcm.readInt16LE(i * 2);
    const controller = new AbortController();
    const onDisconnect = () => {
      if (!reply.raw.writableEnded) controller.abort();
    };
    reply.raw.once("close", onDisconnect);
    try {
      const playlist = await load();
      if (controller.signal.aborted) return;
      try {
        return await humming.search(playlist, samples, filters.data, controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) return sendSearchError(reply, error);
      }
    } finally {
      reply.raw.off("close", onDisconnect);
    }
  }
  for (const endpoint of libraryFor ? [path, "/api/library/humming"] : [path]) {
    app.get(endpoint, coverage);
    app.post(endpoint, { bodyLimit: bytesPerSecond * HUMMING_MAX_SECONDS }, search);
  }
}
