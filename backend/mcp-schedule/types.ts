export type McpRideDirection = "outbound" | "return";
export type McpRideRole = "driver" | "family" | "driver_and_family";
export type McpRoleFilter = "all" | "driver" | "family";
export type McpRideStatus = "confirmed" | "needs_driver" | "cancelled";

export type McpScheduleRide = {
  starts_at: string;
  ends_at: string;
  timezone: string;
  direction: McpRideDirection;
  circle_label: string;
  role: McpRideRole;
  status: McpRideStatus;
};

export type McpAttentionLink = {
  pool_url: string;
  note: string;
};

export type McpScheduleResponse = {
  window: {
    start_at: string;
    end_at: string;
    days: number;
  };
  role_filter: McpRoleFilter;
  limit: number;
  rides: McpScheduleRide[];
  truncated: boolean;
  attention: McpAttentionLink;
};

export type McpRuntimeStatusResult =
  | { ok: true; kill_switch_active: boolean }
  | { ok: false; error: "unavailable" };

export type McpRegisterClientInput = {
  clientName?: string;
  redirectUris: string[];
  tokenEndpointAuthMethod?: string;
  grantTypes?: string[];
  responseTypes?: string[];
  scope?: string;
};

export type McpRegisterClientResult =
  | {
      ok: true;
      client_id: string;
      client_name: string;
      redirect_uris: string[];
      token_endpoint_auth_method: "none";
      grant_types: ["authorization_code"];
      response_types: ["code"];
      scope: "schedule:read";
    }
  | {
      ok: false;
      error:
        | "kill_switch_active"
        | "capacity_exceeded"
        | "invalid_redirect_uri"
        | "invalid_client_metadata"
        | "unavailable";
      retry_after_seconds?: number;
    };

export type McpCreateAuthRequestInput = {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  scope: string;
  resource: string;
  state?: string | null;
};

export type McpCreateAuthRequestResult =
  | {
      ok: true;
      request_id: string;
      client_id: string;
      client_name: string;
      redirect_uri: string;
      resource: string;
      state: string | null;
      scope: "schedule:read";
      expires_at: string;
    }
  | {
      ok: false;
      error:
        | "kill_switch_active"
        | "capacity_exceeded"
        | "invalid_client"
        | "invalid_redirect_uri"
        | "invalid_request"
        | "invalid_scope"
        | "invalid_target"
        | "unavailable";
      retry_after_seconds?: number;
    };

export type McpExchangeCodeInput = {
  codeDigest: string;
  clientId: string;
  redirectUri: string;
  codeVerifier: string;
  resource: string;
};

export type McpExchangeCodeResult =
  | {
      ok: true;
      access_token: string;
      token_type: "Bearer";
      expires_in: number;
      scope: "schedule:read";
    }
  | {
      ok: false;
      error: "kill_switch_active" | "invalid_grant" | "unavailable";
    };

export type McpValidateTokenInput = {
  tokenDigest: string;
  expectedResource: string;
};

export type McpValidateTokenError =
  | "kill_switch_active"
  | "invalid_token"
  | "grant_revoked"
  | "grant_expired"
  | "reauthorization_required"
  | "account_ineligible"
  | "unavailable";

export type McpValidateTokenResult =
  | { ok: true }
  | { ok: false; error: McpValidateTokenError };

export type McpScheduleQueryInput = {
  tokenDigest: string;
  expectedResource: string;
  windowStart?: string | null;
  windowDays?: number;
  role?: McpRoleFilter;
  limit?: number;
};

export type McpScheduleQuerySuccess = {
  ok: true;
  window: {
    start_at: string;
    end_at: string;
    days: number;
  };
  role_filter: McpRoleFilter;
  limit: number;
  rides: McpScheduleRide[];
  truncated: boolean;
};

export type McpScheduleQueryError =
  | "kill_switch_active"
  | "invalid_token"
  | "grant_revoked"
  | "grant_expired"
  | "reauthorization_required"
  | "account_ineligible"
  | "invalid_request"
  | "unavailable";

export type McpScheduleQueryResult =
  | McpScheduleQuerySuccess
  | { ok: false; error: McpScheduleQueryError };

export type McpRevokeTokenResult =
  | { ok: true }
  | { ok: false; error: "unavailable" };

export interface McpScheduleProvider {
  readonly mode: "synthetic" | "supabase";
  runtimeStatus(): Promise<McpRuntimeStatusResult>;
  registerClient(input: McpRegisterClientInput): Promise<McpRegisterClientResult>;
  createAuthRequest(
    input: McpCreateAuthRequestInput,
  ): Promise<McpCreateAuthRequestResult>;
  exchangeCode(input: McpExchangeCodeInput): Promise<McpExchangeCodeResult>;
  validateToken(input: McpValidateTokenInput): Promise<McpValidateTokenResult>;
  getSchedule(input: McpScheduleQueryInput): Promise<McpScheduleQueryResult>;
  revokeToken(
    tokenDigest: string,
    reason?: "client_disconnect" | "operator_revoked",
  ): Promise<McpRevokeTokenResult>;
}

export const MCP_SCOPE = "schedule:read";
export const MCP_DEFAULT_DAYS = 7;
export const MCP_MAX_DAYS = 30;
export const MCP_DEFAULT_LIMIT = 50;
export const MCP_MAX_LIMIT = 50;

export const HEX_64_PATTERN = /^[a-f0-9]{64}$/;
export const CLIENT_ID_PATTERN = /^pool-mcp-[a-f0-9]{32}$/;
export const PKCE_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43,128}$/;
export const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/;
export const CIRCLE_LABEL_PATTERN = /^Circle [1-9][0-9]*$/;

export const FORBIDDEN_RUNTIME_ENV_KEYS = [
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_SECRET_KEY",
  "SUPABASE_SECRET_KEYS",
  "SUPABASE_JWT_SECRET",
  "SUPABASE_JWT_SIGNING_KEYS",
  "SUPABASE_DB_PASSWORD",
  "JWT_SECRET",
  "PGRST_JWT_SECRET",
  "GOTRUE_JWT_SECRET",
  "JWT_SIGNING_KEY",
  "JWT_SIGNING_KEYS",
  "MIGRATION_DATABASE_URL",
  "SUPABASE_DB_URL",
  "DATABASE_URL",
  "POSTGRES_URL",
  "POSTGRES_PASSWORD",
  "DB_PASSWORD",
  "PGPASSWORD",
] as const;

const FORBIDDEN_ENV_KEY_SET = new Set(
  FORBIDDEN_RUNTIME_ENV_KEYS.map((key) => key.toUpperCase()),
);

const FORBIDDEN_ENV_KEY_PATTERNS = [
  /SUPABASE.*(SERVICE_ROLE|SECRET|JWT_SECRET|SIGNING_KEY|DB_URL|DATABASE_URL|DB_PASSWORD|POSTGRES|PRIVATE_KEY)/i,
  /^(MIGRATION_)?(DATABASE|POSTGRES|PG|DB)_?(URL|URI|PASSWORD|PASS|DSN|CONN)/i,
  /(^|_)JWT_SECRET$/i,
  /(^|_)SIGNING_KEYS?$/i,
  /(^|_)DB_PASSWORD$/i,
  /(^|_)PRIVATE_KEYS?$/i,
  /(^|_)SERVICE_ROLE(_KEY)?$/i,
];

export const ALLOWED_RUNTIME_ENV_KEYS = [
  "MCP_DATA_MODE",
  "MCP_KILL_SWITCH",
  "MCP_HOST",
  "MCP_PORT",
  "MCP_PUBLIC_ORIGIN",
  "MCP_BASE_PATH",
  "MCP_TRUST_PROXY",
  "MCP_ALLOWED_ORIGINS",
  "MCP_RUNTIME_DB_JWT",
  "SUPABASE_URL",
  "SUPABASE_PUBLISHABLE_KEY",
] as const;

const ALLOWED_RUNTIME_ENV_KEY_SET = new Set(
  ALLOWED_RUNTIME_ENV_KEYS.map((key) => key.toUpperCase()),
);

const RESTRICTED_ENV_NAMESPACE_PATTERNS = [
  /^SUPABASE_/i,
  /^PGRST_/i,
  /^GOTRUE_/i,
  /^PG/i,
  /^POSTGRES_/i,
  /^JWT_/i,
  /^MCP_/i,
];

const PRIVILEGED_JWT_ROLES = new Set([
  "service_role",
  "supabase_admin",
  "postgres",
  "authenticator",
  "supabase_auth_admin",
  "supabase_storage_admin",
  "supabase_realtime_admin",
]);

const EMBEDDED_JWT_PATTERN =
  /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g;

function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.trim().split(".");
  if (parts.length !== 3 || !parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part))) {
    return null;
  }
  try {
    const bytes = base64UrlDecode(parts[1]);
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function parseMcpDataMode(raw?: string): "synthetic" | "supabase" {
  const normalized = (raw ?? "synthetic").trim().toLowerCase();
  if (normalized !== "synthetic" && normalized !== "supabase") {
    throw new Error(`Invalid MCP_DATA_MODE: ${normalized}`);
  }
  return normalized;
}

export function assertRuntimeCredentialIsolation(
  env: Record<string, string | undefined>,
  mode: "synthetic" | "supabase",
): void {
  if (mode !== "supabase") {
    return;
  }
  const findings: string[] = [];
  for (const [rawKey, rawValue] of Object.entries(env)) {
    if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
      continue;
    }
    const upperKey = rawKey.toUpperCase();
    if (
      FORBIDDEN_ENV_KEY_SET.has(upperKey) ||
      FORBIDDEN_ENV_KEY_PATTERNS.some((pattern) => pattern.test(rawKey))
    ) {
      findings.push(rawKey);
      continue;
    }
    if (
      RESTRICTED_ENV_NAMESPACE_PATTERNS.some((pattern) => pattern.test(rawKey)) &&
      !ALLOWED_RUNTIME_ENV_KEY_SET.has(upperKey)
    ) {
      findings.push(`${rawKey} (unallowlisted restricted-namespace variable)`);
      continue;
    }
    if (rawValue.includes("sb_secret_")) {
      findings.push(`${rawKey} (contains sb_secret_ key material)`);
      continue;
    }
    if (/\bpostgres(?:ql)?:\/\//i.test(rawValue)) {
      findings.push(`${rawKey} (contains postgres connection URI)`);
      continue;
    }
    if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i.test(rawValue)) {
      findings.push(`${rawKey} (contains private key material)`);
      continue;
    }
    const jwtMatches = rawValue.match(EMBEDDED_JWT_PATTERN);
    if (jwtMatches) {
      for (const candidate of jwtMatches) {
        const payload = decodeJwtPayload(candidate);
        if (
          payload &&
          typeof payload.role === "string" &&
          PRIVILEGED_JWT_ROLES.has(payload.role)
        ) {
          findings.push(`${rawKey} (contains privileged JWT role=${payload.role})`);
          break;
        }
      }
    }
  }
  if (findings.length > 0) {
    throw new Error(
      `Refusing to start MCP runtime in supabase mode with privileged environment variables present: ${findings.join(", ")}. Deploy in an isolated runtime without privileged Supabase/DB secrets.`,
    );
  }
}

export function assertPublishableApiKey(key: string): void {
  if (typeof key !== "string" || key.trim().length === 0) {
    throw new Error(
      "SUPABASE_PUBLISHABLE_KEY is required in supabase mode and must be a publishable or anon key.",
    );
  }
  const trimmed = key.trim();
  if (trimmed.includes("sb_secret_")) {
    throw new Error(
      "SUPABASE_PUBLISHABLE_KEY must not contain a Supabase secret key (sb_secret_*).",
    );
  }
  if (/^sb_publishable_[A-Za-z0-9._-]+$/.test(trimmed)) {
    return;
  }
  const payload = decodeJwtPayload(trimmed);
  if (payload && payload.role === "anon") {
    return;
  }
  throw new Error(
    "SUPABASE_PUBLISHABLE_KEY must match sb_publishable_* or a JWT carrying role='anon'.",
  );
}

export function assertRuntimeDbJwtRole(jwt: string, nowMs = Date.now()): void {
  if (typeof jwt !== "string" || jwt.trim().length === 0) {
    throw new Error("MCP_RUNTIME_DB_JWT must be a signed JWT for role pool_mcp_runtime.");
  }
  const payload = decodeJwtPayload(jwt);
  if (!payload) {
    throw new Error("MCP_RUNTIME_DB_JWT must be a valid three-segment JWT.");
  }
  if (payload.role !== "pool_mcp_runtime") {
    throw new Error(
      "MCP_RUNTIME_DB_JWT must carry role='pool_mcp_runtime'. Privileged or anonymous JWTs are rejected.",
    );
  }
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    throw new Error("MCP_RUNTIME_DB_JWT must carry a numeric 'exp' claim.");
  }
  if (payload.exp * 1000 <= nowMs) {
    throw new Error("MCP_RUNTIME_DB_JWT is expired.");
  }
  if (
    payload.nbf !== undefined &&
    (typeof payload.nbf !== "number" ||
      !Number.isFinite(payload.nbf) ||
      payload.nbf * 1000 > nowMs + 60_000)
  ) {
    throw new Error("MCP_RUNTIME_DB_JWT is not yet valid ('nbf').");
  }
}

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): Uint8Array {
  const padded = value
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function pkceS256(verifier: string): Promise<string | null> {
  if (!PKCE_VERIFIER_PATTERN.test(verifier)) {
    return null;
  }
  const bytes = new TextEncoder().encode(verifier);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return base64UrlEncode(new Uint8Array(digest));
}

export function randomHex(byteCount = 32): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function isValidRedirectUri(uri: string): boolean {
  if (typeof uri !== "string" || uri.length < 1 || uri.length > 512) {
    return false;
  }
  if (uri !== uri.trim() || /[\u0000-\u001f\u007f\s#\\]/.test(uri)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.hash) {
    return false;
  }
  if (parsed.protocol === "https:") {
    return Boolean(parsed.hostname) && !parsed.hostname.includes("..");
  }
  if (parsed.protocol === "http:") {
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]"
    );
  }
  return false;
}

export function isValidResourceUri(uri: string): boolean {
  if (typeof uri !== "string" || uri.length < 1 || uri.length > 512) {
    return false;
  }
  if (uri !== uri.trim() || /[\u0000-\u001f\u007f\s#?\\]/.test(uri)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(uri);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return false;
  }
  if (parsed.protocol === "https:") {
    return Boolean(parsed.hostname) && !parsed.hostname.includes("..");
  }
  if (parsed.protocol === "http:") {
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "[::1]"
    );
  }
  return false;
}

export function normalizeOrigin(origin: string, fallback: string): string {
  try {
    const parsed = new URL(origin.trim());
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return parsed.origin;
    }
  } catch {
    /* Fall back to default origin. */
  }
  return fallback;
}

export function normalizeBasePath(raw?: string): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "/") return "";
  if (/[\u0000-\u001f\u007f\s?#\\]/.test(trimmed)) {
    throw new Error(`Invalid MCP base path: ${trimmed}`);
  }
  const withLeading = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  const normalized = withLeading.replace(/\/+$/, "");
  if (normalized.split("/").some((segment) => segment === "..")) {
    throw new Error(`Invalid MCP base path: ${trimmed}`);
  }
  return normalized === "/" ? "" : normalized;
}

export function normalizeBaseUrl(
  input: string | undefined,
  fallbackOrigin: string,
  explicitBasePath?: string,
): { origin: string; basePath: string; baseUrl: string } {
  const cleanFallback = normalizeOrigin(fallbackOrigin, "http://127.0.0.1");
  let origin = cleanFallback;
  let pathFromInput = "";
  if (input && input.trim()) {
    try {
      const parsed = new URL(input.trim());
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        origin = parsed.origin;
        pathFromInput = normalizeBasePath(parsed.pathname);
      }
    } catch {
      origin = cleanFallback;
    }
  }
  const basePath =
    explicitBasePath !== undefined && explicitBasePath.trim() !== ""
      ? normalizeBasePath(explicitBasePath)
      : pathFromInput;
  return { origin, basePath, baseUrl: `${origin}${basePath}` };
}

export function staticAttentionLink(appOrigin: string): McpAttentionLink {
  const origin = normalizeOrigin(appOrigin, "https://pool.invalid");
  return {
    pool_url: `${origin}/app/attention`,
    note: "Open Pool for anything that needs attention, including pickup status, swaps, handoffs, rider details, and ride changes. Attention items are intentionally omitted from this read-only schedule tool.",
  };
}

function isRideDirection(value: unknown): value is McpRideDirection {
  return value === "outbound" || value === "return";
}

function isRideRole(value: unknown): value is McpRideRole {
  return value === "driver" || value === "family" || value === "driver_and_family";
}

function isRideStatus(value: unknown): value is McpRideStatus {
  return value === "confirmed" || value === "needs_driver" || value === "cancelled";
}

function isRoleFilter(value: unknown): value is McpRoleFilter {
  return value === "all" || value === "driver" || value === "family";
}

// Explicit allowlist projection guaranteeing no internal IDs, sensitive fields,
// or live-progress fields can ever leave the MCP server.
export function sanitizeSchedulePayload(
  raw: McpScheduleQuerySuccess,
  appOrigin: string,
): McpScheduleResponse {
  const sanitizedRides: McpScheduleRide[] = [];
  for (const item of raw.rides.slice(0, MCP_MAX_LIMIT)) {
    if (
      typeof item.starts_at !== "string" ||
      typeof item.ends_at !== "string" ||
      typeof item.timezone !== "string" ||
      !isRideDirection(item.direction) ||
      typeof item.circle_label !== "string" ||
      !CIRCLE_LABEL_PATTERN.test(item.circle_label) ||
      !isRideRole(item.role) ||
      !isRideStatus(item.status)
    ) {
      continue;
    }
    sanitizedRides.push({
      starts_at: item.starts_at,
      ends_at: item.ends_at,
      timezone: item.timezone,
      direction: item.direction,
      circle_label: item.circle_label,
      role: item.role,
      status: item.status,
    });
  }

  const limit =
    typeof raw.limit === "number" && Number.isFinite(raw.limit)
      ? Math.max(1, Math.min(Math.floor(raw.limit), MCP_MAX_LIMIT))
      : MCP_DEFAULT_LIMIT;

  return {
    window: {
      start_at: raw.window.start_at,
      end_at: raw.window.end_at,
      days: Math.max(1, Math.min(Math.floor(raw.window.days), MCP_MAX_DAYS)),
    },
    role_filter: isRoleFilter(raw.role_filter) ? raw.role_filter : "all",
    limit,
    rides: sanitizedRides,
    truncated: Boolean(raw.truncated || raw.rides.length > MCP_MAX_LIMIT),
    attention: staticAttentionLink(appOrigin),
  };
}
