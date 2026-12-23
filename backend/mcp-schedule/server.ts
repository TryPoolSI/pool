import { Buffer } from "node:buffer";
import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";
import { mcpScheduleHandler, type McpScheduleHandlerOptions } from "./handler.ts";
import {
  assertRuntimeCredentialIsolation,
  normalizeBaseUrl,
  parseMcpDataMode,
} from "./types.ts";

const MAX_REQUEST_BODY_BYTES = 1024 * 1024;

export function createMcpHttpServer(
  options: McpScheduleHandlerOptions = {},
): Server {
  const getEnv =
    options.getEnv ?? (options.env ? () => options.env! : () => process.env);
  const { env: _ignoredEnv, ...restOptions } = options;
  const effectiveOptions: McpScheduleHandlerOptions = {
    ...restOptions,
    getEnv,
  };
  const mode =
    effectiveOptions.mode ?? parseMcpDataMode(getEnv().MCP_DATA_MODE);
  assertRuntimeCredentialIsolation(getEnv(), mode);

  const handler = mcpScheduleHandler({ ...effectiveOptions, mode });
  const { baseUrl } = normalizeBaseUrl(
    options.publicOrigin,
    "http://127.0.0.1:4310",
    options.basePath,
  );

  return createServer(async (req, res) => {
    try {
      const method = req.method || "GET";
      const url = new URL(req.url || "/", baseUrl);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (Array.isArray(v)) headers.set(k, v.join(", "));
      }
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      if (method !== "GET" && method !== "HEAD") {
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          totalBytes += buf.length;
          if (totalBytes > MAX_REQUEST_BODY_BYTES) {
            res.statusCode = 413;
            res.setHeader("Content-Type", "application/json; charset=utf-8");
            res.end(JSON.stringify({ error: "payload_too_large" }));
            return;
          }
          chunks.push(buf);
        }
      }
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const response = await handler(
        new Request(url.toString(), { method, headers, body }),
        { remoteAddress: req.socket.remoteAddress },
      );
      res.statusCode = response.status;
      response.headers.forEach((value, key) => {
        if (key.toLowerCase() === "set-cookie") {
          const existing = res.getHeader("set-cookie");
          const next = existing
            ? Array.isArray(existing)
              ? [...existing, value]
              : [String(existing), value]
            : [value];
          res.setHeader("set-cookie", next);
        } else {
          res.setHeader(key, value);
        }
      });
      const buffer = Buffer.from(await response.arrayBuffer());
      res.end(method === "HEAD" ? undefined : buffer);
    } catch {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "internal_error" }));
    }
  });
}

export function readCliOptions(
  envSource: Record<string, string | undefined> = process.env,
): {
  host: string;
  port: number;
  handlerOptions: McpScheduleHandlerOptions;
  baseUrl: string;
  resourceMetadataUrl: string;
  authServerMetadataUrl: string;
} {
  const getEnv = () => envSource;
  const env = getEnv();
  const host = env.MCP_HOST?.trim() || "127.0.0.1";
  const port = Number(env.MCP_PORT || 4310);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid MCP_PORT: ${env.MCP_PORT}`);
  }
  const mode = parseMcpDataMode(env.MCP_DATA_MODE);
  assertRuntimeCredentialIsolation(env, mode);

  const publicOrigin =
    env.MCP_PUBLIC_ORIGIN?.trim() || `http://${host}:${port}`;
  const basePath = env.MCP_BASE_PATH?.trim() || undefined;
  const appOrigin = env.APP_ORIGIN?.trim() || publicOrigin;
  const allowedOrigins = (env.MCP_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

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

  return {
    host,
    port,
    baseUrl,
    resourceMetadataUrl,
    authServerMetadataUrl,
    handlerOptions: {
      mode,
      publicOrigin,
      basePath: normalizedPath || undefined,
      appOrigin,
      allowedOrigins,
      getEnv,
      trustProxy:
        (env.MCP_TRUST_PROXY ?? "").trim().toLowerCase() === "true",
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const cli = readCliOptions();
  const server = createMcpHttpServer(cli.handlerOptions);
  const shutdown = () => {
    server.close(() => {
      process.exit(0);
    });
    server.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  server.listen(cli.port, cli.host, () => {
    console.log(
      `Pool MCP server (${cli.handlerOptions.mode}) listening at ${cli.baseUrl}`,
    );
    console.log(`  MCP endpoint: ${cli.baseUrl}/mcp`);
    console.log(`  Protected resource metadata: ${cli.resourceMetadataUrl}`);
    console.log(`  Authorization server metadata: ${cli.authServerMetadataUrl}`);
  });
}
