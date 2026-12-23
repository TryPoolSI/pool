import {
  createOAuthRateLimiter,
  handleOAuthRequest,
  type OAuthRateLimitOptions,
} from "./oauth.ts";
import { handleMcpRequest } from "./protocol.ts";
import { createSupabaseMcpProvider } from "./supabase-provider.ts";
import {
  createSyntheticMcpProvider,
  type SyntheticMcpProvider,
} from "./synthetic.ts";
import {
  type McpScheduleProvider,
  assertRuntimeCredentialIsolation,
  normalizeBasePath,
  normalizeBaseUrl,
  normalizeOrigin,
  parseMcpDataMode,
} from "./types.ts";

export type McpScheduleHandlerOptions = {
  mode?: "synthetic" | "supabase";
  publicOrigin?: string;
  basePath?: string;
  appOrigin?: string;
  allowedOrigins?: string[];
  killSwitch?: boolean;
  provider?: McpScheduleProvider;
  supabaseUrl?: string;
  publishableKey?: string;
  runtimeDbJwt?: string;
  fetcher?: typeof fetch;
  now?: () => Date;
  env?: Record<string, string | undefined>;
  getEnv?: () => Record<string, string | undefined>;
  rateLimits?: OAuthRateLimitOptions;
  trustProxy?: boolean;
};

function readRuntimeEnv(): Record<string, string | undefined> {
  const g = globalThis as {
    process?: { env?: Record<string, string | undefined> };
    Deno?: { env?: { toObject?: () => Record<string, string | undefined> } };
  };
  if (typeof g.Deno?.env?.toObject === "function") {
    return g.Deno.env.toObject();
  }
  if (g.process?.env) {
    return g.process.env;
  }
  return {};
}

function stripBasePath(pathname: string, basePath: string): string | null {
  if (!basePath) {
    return pathname || "/";
  }
  if (pathname === basePath) {
    return "/";
  }
  if (pathname.startsWith(`${basePath}/`)) {
    return pathname.slice(basePath.length);
  }
  return null;
}

export type McpRequestMeta = {
  remoteAddress?: string;
  remoteAddr?: {
    transport?: string;
    hostname?: string;
    port?: number;
  };
};

export function extractRemoteAddress(meta?: McpRequestMeta): string | undefined {
  const direct = meta?.remoteAddress?.trim();
  if (direct) return direct;
  const denoHostname = meta?.remoteAddr?.hostname?.trim();
  return denoHostname || undefined;
}

export function mcpScheduleHandler(options: McpScheduleHandlerOptions = {}) {
  const mode = options.mode ?? "synthetic";
  const hasExplicitEnv = Boolean(options.getEnv || options.env);
  const envBacked =
    hasExplicitEnv ||
    (mode === "supabase" &&
      !options.provider &&
      (options.supabaseUrl === undefined ||
        options.publishableKey === undefined ||
        options.runtimeDbJwt === undefined));
  const envSnapshot = () =>
    options.getEnv ? options.getEnv() : (options.env ?? readRuntimeEnv());

  // Fail closed at startup if privileged Supabase/DB secrets exist in supabase mode.
  const startupEnv = envSnapshot();
  assertRuntimeCredentialIsolation(startupEnv, mode);
  if (envBacked) {
    const startupMode = parseMcpDataMode(startupEnv.MCP_DATA_MODE);
    if (startupMode !== mode) {
      throw new Error(
        `MCP_DATA_MODE mismatch at startup: expected ${mode}, got ${startupMode}`,
      );
    }
  }

  const syntheticProvider: SyntheticMcpProvider | undefined =
    mode === "synthetic"
      ? ((options.provider as SyntheticMcpProvider | undefined) ??
          createSyntheticMcpProvider({ now: options.now }))
      : undefined;
  const provider: McpScheduleProvider =
    options.provider ??
    (mode === "supabase"
      ? createSupabaseMcpProvider({
          supabaseUrl: envBacked ? undefined : options.supabaseUrl,
          publishableKey: envBacked ? undefined : options.publishableKey,
          runtimeDbJwt: envBacked ? undefined : options.runtimeDbJwt,
          getSupabaseUrl: envBacked
            ? () => envSnapshot().SUPABASE_URL?.trim() ?? ""
            : undefined,
          getPublishableKey: envBacked
            ? () => envSnapshot().SUPABASE_PUBLISHABLE_KEY?.trim() ?? ""
            : undefined,
          getRuntimeDbJwt: envBacked
            ? () => envSnapshot().MCP_RUNTIME_DB_JWT?.trim() ?? ""
            : undefined,
          fetcher: options.fetcher,
          now: options.now,
        })
      : syntheticProvider!);

  const configuredBasePath = normalizeBasePath(options.basePath);
  const extraAllowedOrigins = (options.allowedOrigins ?? [])
    .map((origin) => {
      try {
        const parsed = new URL(origin.trim());
        return parsed.protocol === "https:" || parsed.protocol === "http:"
          ? parsed.origin
          : null;
      } catch {
        return null;
      }
    })
    .filter((origin): origin is string => origin !== null);

  const syntheticSessions = new Map<string, { csrf: string; createdAt: number }>();
  const rateLimiter = createOAuthRateLimiter(options.rateLimits, options.now);

  return async (
    request: Request,
    meta?: McpRequestMeta,
  ): Promise<Response> => {
    // Re-check credential isolation and live mode at request time.
    const liveEnv = envSnapshot();
    assertRuntimeCredentialIsolation(liveEnv, mode);
    if (envBacked) {
      const liveMode = parseMcpDataMode(liveEnv.MCP_DATA_MODE);
      if (liveMode !== mode) {
        throw new Error(
          `MCP_DATA_MODE changed after startup: expected ${mode}, got ${liveMode}`,
        );
      }
    }

    const url = new URL(request.url);
    const { origin: publicOrigin, basePath, baseUrl } = normalizeBaseUrl(
      options.publicOrigin,
      url.origin,
      configuredBasePath || undefined,
    );
    const appOrigin = options.appOrigin
      ? normalizeOrigin(options.appOrigin, publicOrigin)
      : publicOrigin;
    const canonicalResource = `${baseUrl}/mcp`;
    const resourceMetadataUrl = basePath
      ? `${publicOrigin}/.well-known/oauth-protected-resource${basePath}/mcp`
      : `${publicOrigin}/.well-known/oauth-protected-resource`;

    const mcpAllowedOrigins = new Set<string>([
      publicOrigin,
      ...extraAllowedOrigins,
    ]);
    const oauthAllowedOrigins = new Set<string>([
      publicOrigin,
      appOrigin,
      ...extraAllowedOrigins,
    ]);

    const envKillSwitch =
      options.killSwitch !== undefined
        ? Boolean(options.killSwitch)
        : (liveEnv.MCP_KILL_SWITCH ?? "").trim().toLowerCase() === "true";
    const subPath = stripBasePath(url.pathname, basePath);

    if (subPath === "/health" || subPath === "/") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: { Allow: "GET, HEAD" },
        });
      }
      if (envKillSwitch) {
        return new Response(
          request.method === "HEAD"
            ? null
            : JSON.stringify({
                status: "ok",
                mode: provider.mode,
                kill_switch_active: true,
                kill_switch_source: "env",
              }),
          {
            status: 200,
            headers: {
              "Cache-Control": "private, no-store",
              "Content-Type": "application/json; charset=utf-8",
              "X-Content-Type-Options": "nosniff",
            },
          },
        );
      }
      const status = await provider.runtimeStatus();
      if (!status.ok) {
        return new Response(
          request.method === "HEAD"
            ? null
            : JSON.stringify({
                status: "degraded",
                mode: provider.mode,
                kill_switch_active: true,
                kill_switch_source: "backend_unavailable",
              }),
          {
            status: 503,
            headers: {
              "Cache-Control": "private, no-store",
              "Content-Type": "application/json; charset=utf-8",
              "X-Content-Type-Options": "nosniff",
            },
          },
        );
      }
      return new Response(
        request.method === "HEAD"
          ? null
          : JSON.stringify({
              status: "ok",
              mode: provider.mode,
              kill_switch_active: status.kill_switch_active,
              kill_switch_source: status.kill_switch_active ? "database" : "none",
            }),
        {
          status: 200,
          headers: {
            "Cache-Control": "private, no-store",
            "Content-Type": "application/json; charset=utf-8",
            "X-Content-Type-Options": "nosniff",
          },
        },
      );
    }

    const oauthResponse = await handleOAuthRequest(request, url.pathname, subPath, {
      publicOrigin,
      basePath,
      baseUrl,
      canonicalResource,
      resourceMetadataUrl,
      appOrigin,
      allowedCorsOrigins: oauthAllowedOrigins,
      provider,
      syntheticProvider,
      envKillSwitch,
      syntheticSessions,
      rateLimiter,
      trustProxy: Boolean(options.trustProxy),
      remoteAddress: extractRemoteAddress(meta),
    });
    if (oauthResponse) return oauthResponse;

    if (subPath === "/mcp") {
      return handleMcpRequest(request, {
        canonicalResource,
        resourceMetadataUrl,
        appOrigin,
        allowedOrigins: mcpAllowedOrigins,
        provider,
        envKillSwitch,
        now: options.now,
      });
    }

    return new Response("Not Found", {
      status: 404,
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  };
}
