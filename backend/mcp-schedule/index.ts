// Isolated Deno entrypoint ONLY.
// Do NOT deploy to default Supabase-hosted Edge Functions because Supabase
// injects SUPABASE_SERVICE_ROLE_KEY into the runtime environment by default,
// violating process-level runtime credential isolation. Prefer the standalone
// Node 24 server (backend/mcp-schedule/server.ts) or another isolated runtime
// configured with ONLY SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, and
// MCP_RUNTIME_DB_JWT (role=pool_mcp_runtime).
import {
  extractRemoteAddress,
  mcpScheduleHandler,
  type McpRequestMeta,
  type McpScheduleHandlerOptions,
} from "./handler.ts";
import {
  assertRuntimeCredentialIsolation,
  parseMcpDataMode,
} from "./types.ts";

export type DenoServeInfoLike = {
  remoteAddr?: {
    transport?: string;
    hostname?: string;
    port?: number;
  };
  remoteAddress?: string;
};

export function createDenoServeHandler(options: McpScheduleHandlerOptions = {}) {
  const denoEnv = (
    globalThis as {
      Deno?: { env?: { toObject?: () => Record<string, string | undefined> } };
    }
  ).Deno?.env;
  const getEnv =
    options.getEnv ??
    (options.env
      ? () => options.env!
      : typeof denoEnv?.toObject === "function"
        ? () => denoEnv.toObject!()
        : undefined);
  const { env: _ignoredEnv, ...restOptions } = options;
  const effectiveOptions: McpScheduleHandlerOptions = {
    ...restOptions,
    ...(getEnv ? { getEnv } : {}),
  };
  const mode =
    effectiveOptions.mode ??
    (getEnv ? parseMcpDataMode(getEnv().MCP_DATA_MODE) : "synthetic");
  const handler = mcpScheduleHandler({ ...effectiveOptions, mode });
  return (request: Request, info?: DenoServeInfoLike): Promise<Response> => {
    const meta: McpRequestMeta = {
      remoteAddress: extractRemoteAddress(info),
    };
    return handler(request, meta);
  };
}

const denoRuntime = (
  globalThis as {
    Deno?: {
      env?: { toObject?: () => Record<string, string | undefined> };
      serve?: (
        handler: (request: Request, info?: DenoServeInfoLike) => Promise<Response>,
      ) => unknown;
    };
  }
).Deno;

if (
  typeof denoRuntime?.serve === "function" &&
  typeof denoRuntime?.env?.toObject === "function"
) {
  const getEnv = () => denoRuntime.env!.toObject!();
  const env = getEnv();
  const mode = parseMcpDataMode(env.MCP_DATA_MODE);
  assertRuntimeCredentialIsolation(env, mode);

  const allowedOrigins = (env.MCP_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);

  denoRuntime.serve(
    createDenoServeHandler({
      mode,
      publicOrigin: env.MCP_PUBLIC_ORIGIN?.trim() || undefined,
      basePath: env.MCP_BASE_PATH?.trim() || undefined,
      appOrigin: env.APP_ORIGIN?.trim() || undefined,
      allowedOrigins,
      getEnv,
      trustProxy: (env.MCP_TRUST_PROXY ?? "").trim().toLowerCase() === "true",
    }),
  );
}
