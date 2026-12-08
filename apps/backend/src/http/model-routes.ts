import type { SearchModelId } from "@stm/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { HummingModelInstaller } from "../ports/humming";

const installBody = z.object({}).strict();

export function registerModelRoute(app: FastifyInstance, id: SearchModelId, model: HummingModelInstaller) {
  const path = `/api/models/${id}`;
  const name = { humming: "hum2song E2b", lyrics: "paraphrase-multilingual-MiniLM-L12-v2", music: "LAION-CLAP Music" }[id];
  app.get(path, async () => ({ name, ...await model.status() }));
  app.post(path, async (req, reply) => {
    if (req.headers["sec-fetch-site"] === "cross-site") {
      return reply.code(403).send({ error: "請從本機介面安裝模型。" });
    }
    if (!req.headers["content-type"]?.startsWith("application/json") || !installBody.safeParse(req.body).success) {
      return reply.code(400).send({ error: "安裝請求格式錯誤。" });
    }
    const status = await model.install();
    return reply.code(status.state === "installing" ? 202 : 200).send({ name, ...status });
  });
}
