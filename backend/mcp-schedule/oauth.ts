import {
  HEX_64_PATTERN,
  MCP_SCOPE,
  PKCE_CHALLENGE_PATTERN,
  type McpScheduleProvider,
  isValidRedirectUri,
  randomHex,
  sha256Hex,
} from "./types.ts";
import {
  SYNTHETIC_DEMO_EMAIL,
  SYNTHETIC_DEMO_PASSWORD,
  type SyntheticMcpProvider,
  type SyntheticPendingAuthRequest,
} from "./synthetic.ts";

const SYNTHETIC_COOKIE_NAME = "pool_mcp_syn_session";

export type OAuthRateLimitOptions = {
  registerMax?: number;
  registerWindowMs?: number;
  authorizeMax?: number;
  authorizeWindowMs?: number;
  maxTrackedKeys?: number;
};

type RateLimitDecision =
  | { allowed: true }
  | { allowed: false; retryAfterSeconds: number };

export type OAuthRateLimiter = {
  consume(bucket: "register" | "authorize", clientKey: string): RateLimitDecision;
};

export function createOAuthRateLimiter(
  options: OAuthRateLimitOptions = {},
  now: () => Date = () => new Date(),
): OAuthRateLimiter {
  const limits = {
    register: {
      max: options.registerMax ?? 10,
      windowMs: options.registerWindowMs ?? 60_000,
    },
    authorize: {
      max: options.authorizeMax ?? 30,
      windowMs: options.authorizeWindowMs ?? 60_000,
    },
  };
  const maxTrackedKeys = Math.max(1, options.maxTrackedKeys ?? 10_000);
  const buckets = new Map<string, { count: number; resetAtMs: number }>();

  return {
    consume(bucket, clientKey) {
      const config = limits[bucket];
      const nowMs = now().getTime();
      const mapKey = `${bucket}:${clientKey}`;
      const existing = buckets.get(mapKey);
      if (existing && existing.resetAtMs > nowMs) {
        if (existing.count >= config.max) {
          return {
            allowed: false,
            retryAfterSeconds: Math.max(
              1,
              Math.ceil((existing.resetAtMs - nowMs) / 1000),
            ),
          };
        }
        existing.count += 1;
        return { allowed: true };
      }
      if (buckets.size >= maxTrackedKeys) {
        for (const [k, entry] of buckets) {
          if (entry.resetAtMs <= nowMs) {
            buckets.delete(k);
          }
        }
        if (buckets.size >= maxTrackedKeys) {
          const oldest = buckets.keys().next().value;
          if (oldest !== undefined) buckets.delete(oldest);
        }
      }
      buckets.set(mapKey, { count: 1, resetAtMs: nowMs + config.windowMs });
      return { allowed: true };
    },
  };
}

function clientIpKey(request: Request, context: OAuthContext): string {
  if (context.trustProxy) {
    const forwarded = request.headers.get("X-Forwarded-For");
    if (forwarded) {
      const first = forwarded.split(",")[0]?.trim();
      if (first) return first.slice(0, 64);
    }
    const realIp = request.headers.get("X-Real-IP")?.trim();
    if (realIp) return realIp.slice(0, 64);
  }
  return context.remoteAddress?.trim() || "direct";
}

function callbackOriginOf(redirectUri: string): string {
  try {
    return new URL(redirectUri).origin;
  } catch {
    return redirectUri;
  }
}

type OAuthContext = {
  publicOrigin: string;
  basePath: string;
  baseUrl: string;
  canonicalResource: string;
  resourceMetadataUrl: string;
  appOrigin: string;
  allowedCorsOrigins: Set<string>;
  provider: McpScheduleProvider;
  syntheticProvider?: SyntheticMcpProvider;
  envKillSwitch: boolean;
  syntheticSessions: Map<string, { csrf: string; createdAt: number }>;
  rateLimiter: OAuthRateLimiter;
  trustProxy: boolean;
  remoteAddress?: string;
};

function buildAllowedOriginHeaders(
  request: Request,
  allowedOrigins: Set<string>,
  methods: string,
): Record<string, string> {
  const origin = request.headers.get("Origin");
  if (!origin || !allowedOrigins.has(origin)) {
    return {
      "Access-Control-Allow-Methods": methods,
      "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
      Vary: "Origin",
    };
  }
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": methods,
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Accept",
    Vary: "Origin",
  };
}

function buildDiscoveryCorsHeaders(): Record<string, string> {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Accept",
  };
}

function jsonResponse(
  body: unknown,
  status: number,
  corsHeaders: Record<string, string>,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Cache-Control": "no-store",
      Pragma: "no-cache",
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function htmlResponse(
  html: string,
  status: number,
  extraHeaders: Record<string, string> = {},
): Response {
  return new Response(html, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "Content-Type": "text/html; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http:; base-uri 'none'; frame-ancestors 'none'",
      ...extraHeaders,
    },
  });
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseCookie(request: Request, name: string): string | null {
  const cookieHeader = request.headers.get("Cookie");
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return null;
}

async function parseRequestBody(request: Request): Promise<Record<string, string>> {
  const contentType = (request.headers.get("Content-Type") ?? "").toLowerCase();
  if (contentType.includes("application/json")) {
    const raw = (await request.json()) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Invalid JSON body");
    }
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }
  const text = await request.text();
  const params = new URLSearchParams(text);
  const out: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    out[k] = v;
  }
  return out;
}

async function parseFormEntries(request: Request): Promise<URLSearchParams> {
  return new URLSearchParams(await request.text());
}

function redirectWithParams(
  baseUri: string,
  params: Record<string, string | null | undefined>,
): Response {
  const target = new URL(baseUri);
  for (const [k, v] of Object.entries(params)) {
    if (v !== null && v !== undefined && v !== "") {
      target.searchParams.set(k, v);
    }
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: target.toString(),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function syntheticPage(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Pool (Synthetic)</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #f6f8fa; color: #16202a; margin: 0; padding: 24px; }
    main { max-width: 480px; margin: 32px auto; background: #ffffff; border: 1px solid #d0d7de; border-radius: 12px; padding: 24px; }
    h1 { font-size: 22px; margin: 0 0 12px; }
    p { line-height: 1.5; margin: 0 0 12px; }
    label { display: block; margin: 12px 0; }
    input[type="email"], input[type="password"], select { width: 100%; box-sizing: border-box; padding: 10px; border: 1px solid #8c959f; border-radius: 8px; margin-top: 4px; font-size: 15px; }
    .notice { background: #fff8e1; border: 1px solid #f0c36d; border-radius: 8px; padding: 10px 12px; font-size: 14px; }
    .error { background: #ffebe9; border: 1px solid #cf222e; border-radius: 8px; padding: 10px 12px; color: #a40e26; }
    .actions { display: flex; gap: 10px; margin-top: 18px; }
    button { padding: 10px 16px; border-radius: 8px; border: 1px solid #0b63ce; background: #0b63ce; color: #fff; font-weight: 600; font-size: 15px; cursor: pointer; }
    button.secondary { background: #fff; color: #16202a; border-color: #8c959f; }
    fieldset { border: 1px solid #d0d7de; border-radius: 8px; padding: 10px 12px; margin: 12px 0; }
  </style>
</head>
<body>
  <main>${body}</main>
</body>
</html>`;
}

function renderSignInHtml(
  reqToken: string,
  auth: SyntheticPendingAuthRequest,
  authorizeActionPath: string,
  errorMessage?: string,
): string {
  const origin = callbackOriginOf(auth.redirect_uri);
  return syntheticPage(
    "Sign in",
    `<h1>Sign in to Pool</h1>
<p class="notice"><strong>Synthetic test mode:</strong> No real family data is used. Demo sign-in: <code>${escapeHtml(SYNTHETIC_DEMO_EMAIL)}</code> / <code>${escapeHtml(SYNTHETIC_DEMO_PASSWORD)}</code></p>
${errorMessage ? `<p class="error" role="alert">${escapeHtml(errorMessage)}</p>` : ""}
<p>Registered callback origin: <strong>${escapeHtml(origin)}</strong></p>
<p class="notice"><strong>Unverified client name:</strong> &ldquo;${escapeHtml(auth.client_name)}&rdquo; is self-reported by the client. Pool has not verified this client&rsquo;s identity or domain ownership. Client ID: <code>${escapeHtml(auth.client_id)}</code></p>
<form method="post" action="${escapeHtml(authorizeActionPath)}">
  <input type="hidden" name="req" value="${escapeHtml(reqToken)}" />
  <label>Email address<input type="email" name="email" required value="${escapeHtml(SYNTHETIC_DEMO_EMAIL)}" /></label>
  <label>Password<input type="password" name="password" required /></label>
  <div class="actions">
    <button type="submit" name="action" value="sign_in">Sign in</button>
    <button class="secondary" type="submit" name="action" value="deny" formnovalidate>Cancel</button>
  </div>
</form>`,
  );
}

function renderConsentHtml(
  reqToken: string,
  auth: SyntheticPendingAuthRequest,
  synthetic: SyntheticMcpProvider,
  csrf: string,
  authorizeActionPath: string,
  errorMessage?: string,
): string {
  const origin = callbackOriginOf(auth.redirect_uri);
  const ctx = synthetic.getConsentContext();
  const circlesHtml = ctx.circles
    .map(
      (circle) => `<label>
  <input type="checkbox" name="circle_binding" value="${escapeHtml(circle.circle_id)}:${escapeHtml(circle.circle_period_id)}" checked />
  ${escapeHtml(circle.circle_name)} <small>(shared as ${escapeHtml(circle.label_preview)})</small>
</label>`,
    )
    .join("\n");

  return syntheticPage(
    "Approve read-only schedule access",
    `<h1>Connect ${escapeHtml(origin)}</h1>
<p>Registered callback origin: <strong>${escapeHtml(origin)}</strong></p>
<p class="notice"><strong>Unverified self-reported name:</strong> &ldquo;${escapeHtml(auth.client_name)}&rdquo; is self-reported. Pool has not verified this client&rsquo;s identity or domain ownership. Confirm you trust returning to <strong>${escapeHtml(origin)}</strong>. Client ID: <code>${escapeHtml(auth.client_id)}</code></p>
<p class="notice"><strong>Synthetic test mode:</strong> This connection reads only planned times, timezone, direction, a generated circle label, your own role, and coarse coverage or cancellation, plus a static link into Pool for anything needing attention.</p>
${errorMessage ? `<p class="error" role="alert">${escapeHtml(errorMessage)}</p>` : ""}
<p>Never shared: children’s names, rosters, addresses, pickup/drop-off labels, contacts, vehicle details, free text, or live pickup/handoff timing.</p>
<p>Access tokens expire within 1 hour with no automatic refresh.</p>
<form method="post" action="${escapeHtml(authorizeActionPath)}">
  <input type="hidden" name="req" value="${escapeHtml(reqToken)}" />
  <input type="hidden" name="csrf" value="${escapeHtml(csrf)}" />
  <input type="hidden" name="family_period_id" value="${escapeHtml(ctx.family?.family_period_id ?? "")}" />
  <fieldset>
    <legend>Choose circles</legend>
    ${circlesHtml || "<p>No active circles available.</p>"}
  </fieldset>
  <label>Connection expires after
    <select name="expires_in_days">
      <option value="7" selected>7 days</option>
      <option value="14">14 days</option>
      <option value="30">30 days</option>
    </select>
  </label>
  <label>
    <input type="checkbox" name="adult_confirmed" value="yes" required />
    I am an adult member of this family approving this read-only connection.
  </label>
  <div class="actions">
    <button type="submit" name="action" value="approve">Approve connection</button>
    <button class="secondary" type="submit" name="action" value="deny" formnovalidate>Cancel</button>
  </div>
</form>`,
  );
}

function isProtectedResourceMetadataPath(pathname: string, basePath: string): boolean {
  if (!basePath) {
    return (
      pathname === "/.well-known/oauth-protected-resource" ||
      pathname === "/.well-known/oauth-protected-resource/mcp"
    );
  }
  return (
    pathname === `/.well-known/oauth-protected-resource${basePath}/mcp` ||
    pathname === `${basePath}/.well-known/oauth-protected-resource`
  );
}

function isAuthServerMetadataPath(pathname: string, basePath: string): boolean {
  if (!basePath) {
    return pathname === "/.well-known/oauth-authorization-server";
  }
  return (
    pathname === `/.well-known/oauth-authorization-server${basePath}` ||
    pathname === `${basePath}/.well-known/oauth-authorization-server`
  );
}

export async function handleOAuthRequest(
  request: Request,
  rawPathname: string,
  subPath: string | null,
  context: OAuthContext,
): Promise<Response | null> {
  const {
    publicOrigin,
    basePath,
    baseUrl,
    canonicalResource,
    appOrigin,
    allowedCorsOrigins,
    provider,
    syntheticProvider,
    envKillSwitch,
    syntheticSessions,
    rateLimiter,
  } = context;

  const docsUrl =
    provider.mode === "synthetic" || appOrigin === publicOrigin
      ? `${baseUrl}/docs`
      : `${appOrigin}/app/account/connected-agents`;

  const isPrmPath = isProtectedResourceMetadataPath(rawPathname, basePath);
  const isAsMetaPath = isAuthServerMetadataPath(rawPathname, basePath);
  const discoveryCors = buildDiscoveryCorsHeaders();

  if (subPath === "/docs") {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    }
    const html = syntheticPage(
      "MCP Schedule Documentation",
      `<h1>Pool Read-Only Schedule MCP</h1>
<p>Endpoint: <code>${escapeHtml(canonicalResource)}</code></p>
<p>Mode: <strong>${escapeHtml(provider.mode)}</strong></p>
<p>Tool: <code>get_upcoming_schedule</code> (scope: <code>${escapeHtml(MCP_SCOPE)}</code>)</p>
<p>Returns only planned ride times, timezone, direction, generated circle labels (such as Circle 1), your own role, coarse coverage or cancellation status, and a static link into Pool for items needing attention.</p>
<p>Never returns ride IDs, children&rsquo;s names, rosters, exact addresses, pickup/drop-off summaries, contacts, vehicles, free text, or live pickup/handoff timing.</p>
<p>Access tokens expire within 1 hour with no automatic refresh. Disconnect anytime via <code>${escapeHtml(baseUrl)}/revoke</code>${provider.mode === "supabase" ? ` or in <a href="${escapeHtml(appOrigin)}/app/account/connected-agents">Account &rarr; Connected agents</a>` : ""}.</p>`,
    );
    return new Response(request.method === "HEAD" ? null : html, {
      status: 200,
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Type": "text/html; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      },
    });
  }

  if (isPrmPath || isAsMetaPath) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: discoveryCors });
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { ...discoveryCors, Allow: "GET, HEAD, OPTIONS" },
      });
    }
    if (isPrmPath) {
      return jsonResponse(
        {
          resource: canonicalResource,
          authorization_servers: [baseUrl],
          scopes_supported: [MCP_SCOPE],
          bearer_methods_supported: ["header"],
          resource_documentation: docsUrl,
        },
        200,
        discoveryCors,
      );
    }
    return jsonResponse(
      {
        issuer: baseUrl,
        authorization_endpoint: `${baseUrl}/authorize`,
        token_endpoint: `${baseUrl}/token`,
        registration_endpoint: `${baseUrl}/register`,
        revocation_endpoint: `${baseUrl}/revoke`,
        service_documentation: `${baseUrl}/docs`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        revocation_endpoint_auth_methods_supported: ["none"],
        scopes_supported: [MCP_SCOPE],
      },
      200,
      discoveryCors,
    );
  }

  if (subPath === null) {
    return null;
  }

  if (request.method === "OPTIONS") {
    if (
      subPath === "/register" ||
      subPath === "/token" ||
      subPath === "/revoke"
    ) {
      const origin = request.headers.get("Origin");
      if (origin && !allowedCorsOrigins.has(origin)) {
        return new Response(null, { status: 403 });
      }
      return new Response(null, {
        status: 204,
        headers: buildAllowedOriginHeaders(
          request,
          allowedCorsOrigins,
          "POST, OPTIONS",
        ),
      });
    }
    return null;
  }

  if (subPath === "/register") {
    const cors = buildAllowedOriginHeaders(
      request,
      allowedCorsOrigins,
      "POST, OPTIONS",
    );
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { ...cors, Allow: "POST, OPTIONS" },
      });
    }
    if (envKillSwitch) {
      return jsonResponse(
        {
          error: "temporarily_unavailable",
          error_description: "Pool MCP schedule access is temporarily disabled.",
        },
        503,
        cors,
      );
    }
    const rateDecision = rateLimiter.consume("register", clientIpKey(request, context));
    if (!rateDecision.allowed) {
      return jsonResponse(
        {
          error: "too_many_requests",
          error_description: "Rate limit exceeded. Retry later.",
        },
        429,
        cors,
        { "Retry-After": String(rateDecision.retryAfterSeconds) },
      );
    }
    let body: Record<string, unknown>;
    try {
      body = (await request.json()) as Record<string, unknown>;
    } catch {
      return jsonResponse({ error: "invalid_client_metadata" }, 400, cors);
    }
    const redirectUris = body?.redirect_uris;
    if (
      !Array.isArray(redirectUris) ||
      redirectUris.length === 0 ||
      redirectUris.length > 10 ||
      !redirectUris.every((uri) => typeof uri === "string" && isValidRedirectUri(uri))
    ) {
      return jsonResponse(
        {
          error: "invalid_redirect_uri",
          error_description: "Provide 1 to 10 HTTPS or loopback redirect URIs.",
        },
        400,
        cors,
      );
    }
    if (
      body.token_endpoint_auth_method !== undefined &&
      body.token_endpoint_auth_method !== "none"
    ) {
      return jsonResponse(
        {
          error: "invalid_client_metadata",
          error_description:
            "Only public PKCE clients (auth method 'none') are supported.",
        },
        400,
        cors,
      );
    }
    if (
      body.grant_types !== undefined &&
      (!Array.isArray(body.grant_types) ||
        body.grant_types.length !== 1 ||
        body.grant_types[0] !== "authorization_code")
    ) {
      return jsonResponse(
        {
          error: "invalid_client_metadata",
          error_description: "Only the authorization_code grant type is supported.",
        },
        400,
        cors,
      );
    }
    if (
      body.response_types !== undefined &&
      (!Array.isArray(body.response_types) ||
        body.response_types.length !== 1 ||
        body.response_types[0] !== "code")
    ) {
      return jsonResponse(
        {
          error: "invalid_client_metadata",
          error_description: "Only the code response type is supported.",
        },
        400,
        cors,
      );
    }
    if (body.scope !== undefined && body.scope !== MCP_SCOPE) {
      return jsonResponse(
        {
          error: "invalid_client_metadata",
          error_description: "Only the 'schedule:read' scope is supported.",
        },
        400,
        cors,
      );
    }
    const registered = await provider.registerClient({
      clientName: typeof body.client_name === "string" ? body.client_name : undefined,
      redirectUris: redirectUris as string[],
      tokenEndpointAuthMethod: "none",
      grantTypes: ["authorization_code"],
      responseTypes: ["code"],
      scope: MCP_SCOPE,
    });
    if (!registered.ok) {
      if (registered.error === "capacity_exceeded") {
        const retryAfter =
          typeof registered.retry_after_seconds === "number" &&
          Number.isFinite(registered.retry_after_seconds) &&
          registered.retry_after_seconds >= 1
            ? Math.ceil(registered.retry_after_seconds)
            : 3600;
        return jsonResponse(
          {
            error: "temporarily_unavailable",
            error_description: "Client registration capacity reached. Retry later.",
          },
          429,
          cors,
          { "Retry-After": String(retryAfter) },
        );
      }
      if (
        registered.error === "kill_switch_active" ||
        registered.error === "unavailable"
      ) {
        return jsonResponse(
          {
            error: "temporarily_unavailable",
            error_description: "Pool MCP schedule access is temporarily unavailable.",
          },
          503,
          cors,
        );
      }
      return jsonResponse(
        { error: registered.error },
        400,
        cors,
      );
    }
    return jsonResponse(
      {
        client_id: registered.client_id,
        client_name: registered.client_name,
        redirect_uris: registered.redirect_uris,
        token_endpoint_auth_method: registered.token_endpoint_auth_method,
        grant_types: registered.grant_types,
        response_types: registered.response_types,
        scope: registered.scope,
      },
      201,
      cors,
    );
  }

  if (subPath === "/authorize") {
    const noCors: Record<string, string> = {};
    const authorizeActionPath = `${basePath}/authorize`;
    if (envKillSwitch) {
      return jsonResponse(
        {
          error: "temporarily_unavailable",
          error_description: "Pool MCP schedule access is temporarily disabled.",
        },
        503,
        noCors,
      );
    }

    if (request.method === "GET") {
      const url = new URL(request.url);
      const existingReqToken = url.searchParams.get("req");

      if (existingReqToken !== null && provider.mode === "synthetic" && syntheticProvider) {
        const status = await provider.runtimeStatus();
        if (!status.ok || status.kill_switch_active) {
          return jsonResponse(
            {
              error: "temporarily_unavailable",
              error_description: "Pool MCP schedule access is temporarily disabled.",
            },
            503,
            noCors,
          );
        }
        const pending = await syntheticProvider.getPendingAuthRequest(existingReqToken);
        if (!pending.ok) {
          return jsonResponse(
            {
              error: "invalid_request",
              error_description:
                pending.error === "expired"
                  ? "Authorization request expired or was already used."
                  : "Authorization request not found.",
            },
            400,
            noCors,
          );
        }
        const sessionId = parseCookie(request, SYNTHETIC_COOKIE_NAME);
        const session = sessionId ? syntheticSessions.get(sessionId) : undefined;
        if (!session) {
          return htmlResponse(
            renderSignInHtml(existingReqToken, pending.value, authorizeActionPath),
            200,
          );
        }
        return htmlResponse(
          renderConsentHtml(
            existingReqToken,
            pending.value,
            syntheticProvider,
            session.csrf,
            authorizeActionPath,
          ),
          200,
        );
      }

      const responseType = url.searchParams.get("response_type");
      const clientId = url.searchParams.get("client_id") ?? "";
      const redirectUri = url.searchParams.get("redirect_uri") ?? "";
      const codeChallenge = url.searchParams.get("code_challenge") ?? "";
      const codeChallengeMethod = url.searchParams.get("code_challenge_method") ?? "";
      const rawScope = url.searchParams.get("scope");
      const scope = rawScope === null || rawScope === "" ? MCP_SCOPE : rawScope;
      const state = url.searchParams.get("state") ?? undefined;
      const resource = url.searchParams.get("resource") ?? "";

      if (responseType !== "code") {
        return jsonResponse(
          { error: "invalid_request", error_description: "Only response_type=code is supported." },
          400,
          noCors,
        );
      }
      if (!clientId || clientId !== clientId.trim() || clientId.length > 128) {
        return jsonResponse(
          { error: "invalid_client", error_description: "Invalid or unknown client_id." },
          400,
          noCors,
        );
      }
      if (redirectUri !== redirectUri.trim() || !isValidRedirectUri(redirectUri)) {
        return jsonResponse(
          { error: "invalid_redirect_uri", error_description: "Invalid redirect_uri." },
          400,
          noCors,
        );
      }
      if (codeChallengeMethod !== "S256" || !PKCE_CHALLENGE_PATTERN.test(codeChallenge)) {
        return jsonResponse(
          { error: "invalid_request", error_description: "PKCE S256 code_challenge is required." },
          400,
          noCors,
        );
      }
      if (scope !== MCP_SCOPE) {
        return jsonResponse(
          { error: "invalid_scope", error_description: "Only the 'schedule:read' scope is supported." },
          400,
          noCors,
        );
      }
      if (state !== undefined && state.length > 512) {
        return jsonResponse(
          { error: "invalid_request", error_description: "state exceeds maximum length." },
          400,
          noCors,
        );
      }
      if (!resource || resource !== resource.trim() || resource !== canonicalResource) {
        return jsonResponse(
          {
            error: "invalid_target",
            error_description: `The 'resource' parameter must match ${canonicalResource}.`,
          },
          400,
          noCors,
        );
      }

      const authorizeRateDecision = rateLimiter.consume(
        "authorize",
        clientIpKey(request, context),
      );
      if (!authorizeRateDecision.allowed) {
        return jsonResponse(
          {
            error: "too_many_requests",
            error_description: "Rate limit exceeded. Retry later.",
          },
          429,
          noCors,
          { "Retry-After": String(authorizeRateDecision.retryAfterSeconds) },
        );
      }

      const created = await provider.createAuthRequest({
        clientId,
        redirectUri,
        codeChallenge,
        codeChallengeMethod: "S256",
        scope: MCP_SCOPE,
        resource,
        state: state ?? null,
      });

      if (!created.ok) {
        if (created.error === "capacity_exceeded") {
          const retryAfter =
            typeof created.retry_after_seconds === "number" &&
            Number.isFinite(created.retry_after_seconds) &&
            created.retry_after_seconds >= 1
              ? Math.ceil(created.retry_after_seconds)
              : 600;
          return jsonResponse(
            {
              error: "temporarily_unavailable",
              error_description: "Authorization capacity reached. Retry later.",
            },
            429,
            noCors,
            { "Retry-After": String(retryAfter) },
          );
        }
        if (
          created.error === "kill_switch_active" ||
          created.error === "unavailable"
        ) {
          return jsonResponse(
            {
              error: "temporarily_unavailable",
              error_description: "Pool MCP schedule access is temporarily disabled.",
            },
            503,
            noCors,
          );
        }
        return jsonResponse(
          {
            error: created.error,
            error_description:
              created.error === "invalid_client"
                ? "Unknown or revoked client_id."
                : created.error === "invalid_redirect_uri"
                  ? "redirect_uri is not registered for this client."
                  : created.error === "invalid_target"
                    ? `The 'resource' parameter must match ${canonicalResource}.`
                    : "Invalid authorization request.",
          },
          400,
          noCors,
        );
      }

      if (provider.mode === "supabase") {
        const target = `${appOrigin}/app/account/connected-agents/authorize?req=${encodeURIComponent(created.request_id)}`;
        return new Response(null, {
          status: 302,
          headers: {
            Location: target,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "X-Frame-Options": "DENY",
            "Content-Security-Policy": "frame-ancestors 'none'",
          },
        });
      }

      const synthetic = syntheticProvider!;
      const pendingView: SyntheticPendingAuthRequest = {
        client_id: created.client_id,
        client_name: created.client_name,
        redirect_uri: created.redirect_uri,
        resource: created.resource,
        state: created.state,
        scope: created.scope,
        expires_at: created.expires_at,
      };
      const sessionId = parseCookie(request, SYNTHETIC_COOKIE_NAME);
      const session = sessionId ? syntheticSessions.get(sessionId) : undefined;
      if (!session) {
        return htmlResponse(
          renderSignInHtml(created.request_id, pendingView, authorizeActionPath),
          200,
        );
      }
      return htmlResponse(
        renderConsentHtml(
          created.request_id,
          pendingView,
          synthetic,
          session.csrf,
          authorizeActionPath,
        ),
        200,
      );
    }

    if (request.method === "POST") {
      if (provider.mode !== "synthetic" || !syntheticProvider) {
        return new Response("Method Not Allowed", {
          status: 405,
          headers: { Allow: "GET" },
        });
      }
      const status = await provider.runtimeStatus();
      if (!status.ok || status.kill_switch_active) {
        return jsonResponse(
          {
            error: "temporarily_unavailable",
            error_description: "Pool MCP schedule access is temporarily disabled.",
          },
          503,
          noCors,
        );
      }
      const form = await parseFormEntries(request);
      const reqToken = (form.get("req") ?? "").trim();
      const pending = await syntheticProvider.getPendingAuthRequest(reqToken);
      if (!pending.ok) {
        return jsonResponse(
          {
            error: "invalid_request",
            error_description:
              pending.error === "expired"
                ? "Authorization request expired or was already used."
                : "Authorization request not found.",
          },
          400,
          noCors,
        );
      }
      const action = form.get("action") ?? "";

      if (action === "deny") {
        const denied = await syntheticProvider.denyAuthorization(reqToken);
        if (!denied.ok) {
          return jsonResponse({ error: "invalid_request" }, 400, noCors);
        }
        return redirectWithParams(denied.redirectUri, {
          error: "access_denied",
          state: denied.state,
        });
      }

      if (action === "sign_in") {
        const email = (form.get("email") ?? "").trim().toLowerCase();
        const password = form.get("password") ?? "";
        if (
          email !== SYNTHETIC_DEMO_EMAIL ||
          password !== SYNTHETIC_DEMO_PASSWORD
        ) {
          return htmlResponse(
            renderSignInHtml(
              reqToken,
              pending.value,
              authorizeActionPath,
              "Invalid synthetic demo credentials.",
            ),
            401,
          );
        }
        const sessionId = randomHex(24);
        const csrf = randomHex(16);
        syntheticSessions.set(sessionId, { csrf, createdAt: Date.now() });
        const secure = baseUrl.startsWith("https://") ? "; Secure" : "";
        return new Response(null, {
          status: 303,
          headers: {
            Location: `${baseUrl}/authorize?req=${encodeURIComponent(reqToken)}`,
            "Set-Cookie": `${SYNTHETIC_COOKIE_NAME}=${sessionId}; HttpOnly; SameSite=Lax; Path=${authorizeActionPath}${secure}`,
            "Cache-Control": "no-store",
          },
        });
      }

      if (action === "approve") {
        const sessionId = parseCookie(request, SYNTHETIC_COOKIE_NAME);
        const session = sessionId ? syntheticSessions.get(sessionId) : undefined;
        if (!session || form.get("csrf") !== session.csrf) {
          return htmlResponse(
            renderSignInHtml(
              reqToken,
              pending.value,
              authorizeActionPath,
              "Your session expired. Sign in again.",
            ),
            401,
          );
        }
        if (form.get("adult_confirmed") !== "yes") {
          return htmlResponse(
            renderConsentHtml(
              reqToken,
              pending.value,
              syntheticProvider,
              session.csrf,
              authorizeActionPath,
              "Confirm that you are an adult approving this connection.",
            ),
            400,
          );
        }
        const familyPeriodId = form.get("family_period_id") ?? "";
        const rawBindings = form.getAll("circle_binding");
        const circleBindings = rawBindings
          .map((item) => {
            const [circle_id, circle_period_id] = item.split(":");
            return { circle_id, circle_period_id };
          })
          .filter((b) => b.circle_id && b.circle_period_id);
        if (circleBindings.length === 0) {
          return htmlResponse(
            renderConsentHtml(
              reqToken,
              pending.value,
              syntheticProvider,
              session.csrf,
              authorizeActionPath,
              "Select at least one circle to share.",
            ),
            400,
          );
        }
        const expiresInDays = Number(form.get("expires_in_days") ?? "7");
        const approved = await syntheticProvider.approveAuthorization({
          requestToken: reqToken,
          familyPeriodId,
          circleBindings,
          expiresInDays:
            Number.isInteger(expiresInDays) &&
            expiresInDays >= 1 &&
            expiresInDays <= 30
              ? expiresInDays
              : 7,
          adultConfirmed: true,
        });
        if (!approved.ok) {
          return htmlResponse(
            renderConsentHtml(
              reqToken,
              pending.value,
              syntheticProvider,
              session.csrf,
              authorizeActionPath,
              approved.error === "membership_changed"
                ? "Your membership changed. Review the updated circles and approve again."
                : "Could not approve this connection right now.",
            ),
            approved.error === "membership_changed" ? 409 : 400,
          );
        }
        return redirectWithParams(approved.redirectUri, {
          code: approved.code,
          state: approved.state,
        });
      }

      return jsonResponse({ error: "invalid_request" }, 400, noCors);
    }

    return new Response("Method Not Allowed", {
      status: 405,
      headers: { Allow: "GET, POST" },
    });
  }

  if (subPath === "/token") {
    const cors = buildAllowedOriginHeaders(
      request,
      allowedCorsOrigins,
      "POST, OPTIONS",
    );
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { ...cors, Allow: "POST, OPTIONS" },
      });
    }
    if (envKillSwitch) {
      return jsonResponse(
        {
          error: "temporarily_unavailable",
          error_description: "Pool MCP schedule access is temporarily disabled.",
        },
        503,
        cors,
      );
    }
    let params: Record<string, string>;
    try {
      params = await parseRequestBody(request);
    } catch {
      return jsonResponse({ error: "invalid_request" }, 400, cors);
    }
    if (params.grant_type !== "authorization_code") {
      return jsonResponse(
        {
          error: "unsupported_grant_type",
          error_description:
            "Only authorization_code is supported. Refresh tokens are not issued in this release.",
        },
        400,
        cors,
      );
    }
    const resource = params.resource ?? "";
    if (!resource || resource !== resource.trim() || resource !== canonicalResource) {
      return jsonResponse(
        {
          error: "invalid_target",
          error_description: `The 'resource' parameter must match ${canonicalResource}.`,
        },
        400,
        cors,
      );
    }
    const code = params.code ?? "";
    const clientId = params.client_id ?? "";
    const redirectUri = params.redirect_uri ?? "";
    const codeVerifier = params.code_verifier ?? "";
    if (
      !HEX_64_PATTERN.test(code) ||
      !clientId ||
      clientId !== clientId.trim() ||
      !redirectUri ||
      redirectUri !== redirectUri.trim() ||
      !isValidRedirectUri(redirectUri) ||
      !codeVerifier
    ) {
      return jsonResponse({ error: "invalid_grant" }, 400, cors);
    }
    const codeDigest = await sha256Hex(code);
    const exchanged = await provider.exchangeCode({
      codeDigest,
      clientId,
      redirectUri,
      codeVerifier,
      resource,
    });
    if (!exchanged.ok) {
      if (
        exchanged.error === "kill_switch_active" ||
        exchanged.error === "unavailable"
      ) {
        return jsonResponse({ error: "temporarily_unavailable" }, 503, cors);
      }
      return jsonResponse({ error: "invalid_grant" }, 400, cors);
    }
    return jsonResponse(
      {
        access_token: exchanged.access_token,
        token_type: exchanged.token_type,
        expires_in: exchanged.expires_in,
        scope: exchanged.scope,
      },
      200,
      cors,
    );
  }

  if (subPath === "/revoke") {
    // Revocation intentionally stays operational even when the kill switch is active.
    const cors = buildAllowedOriginHeaders(
      request,
      allowedCorsOrigins,
      "POST, OPTIONS",
    );
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { ...cors, Allow: "POST, OPTIONS" },
      });
    }
    let params: Record<string, string>;
    try {
      params = await parseRequestBody(request);
    } catch {
      return jsonResponse(
        {
          error: "invalid_request",
          error_description: "Request body could not be parsed.",
        },
        400,
        cors,
      );
    }
    const token = (params.token ?? "").trim();
    if (!token) {
      return jsonResponse(
        {
          error: "invalid_request",
          error_description: "The 'token' parameter is required.",
        },
        400,
        cors,
      );
    }
    const tokenDigest = await sha256Hex(token);
    const revoked = await provider.revokeToken(tokenDigest, "client_disconnect");
    if (!revoked.ok) {
      return jsonResponse(
        {
          error: "temporarily_unavailable",
          error_description: "Token revocation could not be confirmed.",
        },
        503,
        cors,
      );
    }
    return jsonResponse({}, 200, cors);
  }

  return null;
}
