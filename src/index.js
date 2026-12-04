import { createCloudflareAccessVerifier } from "./cloudflare-access.js";
import { createSerpentProvider } from "./serpent.js";
import { createShoppingHttpServer } from "./server.js";

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? "127.0.0.1";
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PORT must be between 1 and 65535.");
const provider = createSerpentProvider({ apiKey: process.env.SERPENT_API_KEY });
const server = createShoppingHttpServer({
  provider,
  verifyAccess: createCloudflareAccessVerifier({
    teamName: process.env.CF_ACCESS_TEAM_NAME,
    audience: process.env.CF_ACCESS_AUD,
  }),
  allowedOrigins: (process.env.MCP_ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean),
});
server.listen(port, host, () => console.log(`Shopping MCP listening on ${host}:${port}/mcp`));
