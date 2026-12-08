import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import cookie from "@fastify/cookie";
import staticFiles from "@fastify/static";
import Fastify from "fastify";
import { History } from "../adapters/db/history";
import { createMelodyCatalog } from "../adapters/humming/catalog";
import { createHummingEngine } from "../adapters/humming/engine";
import { createHummingModelInstaller } from "../adapters/humming/model-installer";
import { SqliteLyricsIndex } from "../adapters/lyrics/index";
import { createMusicSearch } from "../adapters/music-search/index";
import { createSemanticEncoder, SEMANTIC_MODEL_ID } from "../adapters/semantic/text-encoder";
import { withQueryTranslation } from "../adapters/semantic/music-query-translation";
import { createAccessToken } from "../adapters/spotify/auth";
import { createSpotifyGateway } from "../adapters/spotify/gateway";
import { canStream, createAuthorizationUrl, exchangeCode } from "../adapters/spotify/oauth";
import { registerAuthRoutes } from "../http/auth-routes";
import { registerRoutes } from "../http/routes";
import { createHummingSearch } from "../services/humming-search";
import { createLibraryService } from "../services/library-service";
import { createTextSearch } from "../services/text-search";
import { createSemanticSearch } from "../services/semantic-search";

const HOST = "127.0.0.1";
const PUBLIC_CLIENT_ID = "399e9348bd3b411e8e42eb262f66aec7";
const dev = process.argv.includes("--dev");
const root = dev ? path.resolve("../..") : process.cwd();
const envFile = path.join(root, ".env");
if (existsSync(envFile)) process.loadEnvFile(envFile);

async function main(): Promise<void> {
  const webPort = dev ? 8888 : Number(process.env.PORT ?? 8888);
  const listenPort = dev ? 8765 : webPort;
  const origin = `http://${HOST}:${webPort}`;
  const oauth = {
    clientId: process.env.SPOTIFY_CLIENT_ID || PUBLIC_CLIENT_ID,
    redirectUri: `${origin}/callback`,
  };
  const webRoot = path.join(root, "apps/frontend/dist");
  if (!dev && !existsSync(path.join(webRoot, "index.html"))) {
    throw new Error("找不到網頁建置檔。請先執行 pnpm build。");
  }

  const app = Fastify({ logger: { level: "info" }, disableRequestLogging: true });
  await app.register(cookie);
  app.addHook("onRequest", async (request, reply) => {
    // The browser uses the public loopback origin in both dev and built mode.
    // Vite changes the upstream Host to the backend address when proxying.
    if (
      request.headers.host !== `${HOST}:${listenPort}` ||
      (request.headers.origin && request.headers.origin !== origin)
    ) {
      return reply.code(403).send({ error: "請從本機的收藏年鑑網頁連線" });
    }
    reply.header("Referrer-Policy", "no-referrer");
    if (request.url.startsWith("/api/") || request.url.startsWith("/callback")) {
      reply.header("Cache-Control", "no-store");
    }
  });

  const dataDir = path.resolve(root, process.env.STM_DATA_DIR || ".cache");
  const lyricEncoder = createSemanticEncoder(path.join(dataDir, "semantic-lyrics"));
  const audio = createMusicSearch(path.join(dataDir, "music-search"));
  const music = withQueryTranslation(audio, path.join(dataDir, "music-zh-en"));
  const stores = new Map<string, History>();
  app.addHook("onClose", async () => {
    for (const history of stores.values()) history.close();
    await Promise.all([lyricEncoder.close(), music.close()]);
  });

  const sessionFor = registerAuthRoutes(app, {
    authorizationUrl: (state, challenge) => createAuthorizationUrl(oauth, state, challenge),
    async connect(code, verifier) {
      const tokens = await exchangeCode(oauth, code, verifier);
      const accessToken = createAccessToken(oauth.clientId, tokens);
      const gateway = createSpotifyGateway(accessToken);
      const profile = await gateway.getProfile();
      const filename = createHash("sha256").update(profile.accountId).digest("hex");
      let history = stores.get(profile.accountId);
      if (!history) {
        mkdirSync(dataDir, { recursive: true });
        const db = path.join(dataDir, filename + ".db");
        history = new History(db);
        stores.set(profile.accountId, history);
      }
      const library = createLibraryService(gateway);
      const lyrics = new SqliteLyricsIndex(path.join(dataDir, filename + ".lyrics.db"));
      const semantics = createSemanticSearch(lyrics.semanticPassages(), lyricEncoder, SEMANTIC_MODEL_ID, music);
      const textSearch = createTextSearch(lyrics, async (source, refresh) => {
        if (source === "library") return (await library.getLibrary(new Date().toISOString(), refresh)).tracks;
        const list = await gateway.fetchPlaylistEntries(source.slice("playlist:".length));
        return list.entries.map(({ track }) => track);
      });
      return { gateway, profile, library, history, textSearch, semantics, webPlaybackToken: canStream(tokens) ? accessToken : null,
        async dispose() { await Promise.all([textSearch.close(), semantics.close()]); lyrics.close(); } };
    },
  });
  const melodyDir = path.join(dataDir, "humming");
  const engine = createHummingEngine(melodyDir);
  const model = createHummingModelInstaller(melodyDir);
  app.addHook("onClose", () => model.close());
  app.addHook("onClose", () => engine.close());
  const humming = createHummingSearch(createMelodyCatalog(melodyDir), engine);
  await registerRoutes(app, sessionFor, humming, { humming: model, lyrics: lyricEncoder, music }, audio.audioVectors);
  if (!dev) await app.register(staticFiles, { root: webRoot });
  await app.listen({ host: HOST, port: listenPort });
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
