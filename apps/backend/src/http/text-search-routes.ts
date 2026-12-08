import { SongSearchSourceSchema } from "@stm/shared";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { TextSearch } from "../services/text-search";

const sourceFields = { source: SongSearchSourceSchema };
const indexRequest = z.object({ ...sourceFields, refresh: z.boolean().optional() }).strict();
const statusQuery = z.object(sourceFields).strict();
const searchRequest = z.object({ ...sourceFields, q: z.string().trim().min(1).max(200) }).strict();

export function registerTextSearchRoutes(app: FastifyInstance, forSession: (request: FastifyRequest) => TextSearch) {
  app.post("/api/song-search/index", async (request, reply) => {
    const search = forSession(request);
    const input = indexRequest.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "歌曲來源或更新設定格式錯誤。" });
    return search.start(input.data.source, input.data.refresh);
  });
  app.get("/api/song-search/index", async (request, reply) => {
    const search = forSession(request);
    const input = statusQuery.safeParse(request.query);
    if (!input.success) return reply.code(400).send({ error: "歌曲來源格式錯誤。" });
    return search.progress(input.data.source);
  });
  app.post("/api/song-search/query", async (request, reply) => {
    const search = forSession(request);
    const input = searchRequest.safeParse(request.body);
    if (!input.success) return reply.code(400).send({ error: "請選擇歌曲來源並輸入 1 至 200 個字元。" });
    return search.search(input.data.source, input.data.q);
  });
}
