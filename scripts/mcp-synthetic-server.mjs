import { createMcpHttpServer } from "../backend/mcp-schedule/server.ts";
import {
  SYNTHETIC_DEMO_EMAIL,
  SYNTHETIC_DEMO_PASSWORD,
} from "../backend/mcp-schedule/synthetic.ts";
import { normalizeBaseUrl } from "../backend/mcp-schedule/types.ts";

const host = process.env.MCP_HOST || "127.0.0.1";
const port = Number(process.env.MCP_PORT || 4310);
const publicOrigin = process.env.MCP_PUBLIC_ORIGIN || `http://${host}:${port}`;
const basePath = process.env.MCP_BASE_PATH || undefined;
const appOrigin = process.env.APP_ORIGIN || publicOrigin;

const { origin, basePath: normalizedPath, baseUrl } = normalizeBaseUrl(
  publicOrigin,
  `http://${host}:${port}`,
  basePath,
);
const resourceMetadataUrl = normalizedPath
  ? `${origin}/.well-known/oauth-protected-resource${normalizedPath}/mcp`
  : `${origin}/.well-known/oauth-protected-resource`;
const authServerMetadataUrl = normalizedPath
  ? `${origin}/.well-known/oauth-authorization-server${normalizedPath}`
  : `${origin}/.well-known/oauth-authorization-server`;

const server = createMcpHttpServer({
  mode: "synthetic",
  publicOrigin,
  basePath: normalizedPath || undefined,
  appOrigin,
});

server.listen(port, host, () => {
  console.log(`Pool MCP synthetic server listening at ${baseUrl}`);
  console.log(`  MCP endpoint: ${baseUrl}/mcp`);
  console.log(`  Protected resource metadata: ${resourceMetadataUrl}`);
  console.log(`  Authorization server metadata: ${authServerMetadataUrl}`);
  console.log(`  Demo sign-in: ${SYNTHETIC_DEMO_EMAIL} / ${SYNTHETIC_DEMO_PASSWORD}`);
});
