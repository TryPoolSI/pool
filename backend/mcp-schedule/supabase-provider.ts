import {
  assertPublishableApiKey,
  assertRuntimeDbJwtRole,
  type McpCreateAuthRequestInput,
  type McpCreateAuthRequestResult,
  type McpExchangeCodeInput,
  type McpExchangeCodeResult,
  type McpRegisterClientInput,
  type McpRegisterClientResult,
  type McpRevokeTokenResult,
  type McpRuntimeStatusResult,
  type McpScheduleProvider,
  type McpScheduleQueryInput,
  type McpScheduleQueryResult,
  type McpValidateTokenInput,
  type McpValidateTokenResult,
} from "./types.ts";

type SupabaseProviderOptions = {
  supabaseUrl?: string;
  publishableKey?: string;
  runtimeDbJwt?: string;
  getSupabaseUrl?: () => string;
  getPublishableKey?: () => string;
  getRuntimeDbJwt?: () => string;
  fetcher?: typeof fetch;
  now?: () => Date;
};

type RpcOutcome<T> =
  | { ok: true; data: T }
  | { ok: false; reason: "config" | "network" | "http"; status?: number };

// Calls ONLY the seven dedicated least-privilege pool_mcp_runtime RPCs.
// Rejects privileged or non-pool_mcp_runtime JWTs, rejects secret API keys,
// enforces JWT expiration at startup and per request, and distinguishes backend
// unavailability from normal "not found" responses.
export function createSupabaseMcpProvider({
  supabaseUrl,
  publishableKey,
  runtimeDbJwt,
  getSupabaseUrl,
  getPublishableKey,
  getRuntimeDbJwt,
  fetcher = fetch,
  now = () => new Date(),
}: SupabaseProviderOptions): McpScheduleProvider {
  const readSupabaseUrl = () =>
    (getSupabaseUrl ? getSupabaseUrl() : (supabaseUrl ?? ""))
      .trim()
      .replace(/\/+$/, "");
  const readPublishableKey = () =>
    (getPublishableKey ? getPublishableKey() : (publishableKey ?? "")).trim();
  const readRuntimeDbJwt = () =>
    (getRuntimeDbJwt ? getRuntimeDbJwt() : (runtimeDbJwt ?? "")).trim();

  const parseSupabaseBaseUrl = (rawUrl: string): string => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      throw new Error("SUPABASE_URL must be a valid HTTP or HTTPS URL in supabase mode.");
    }
    if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
      throw new Error("SUPABASE_URL must use HTTP or HTTPS in supabase mode.");
    }
    return rawUrl;
  };

  parseSupabaseBaseUrl(readSupabaseUrl());
  assertPublishableApiKey(readPublishableKey());
  assertRuntimeDbJwtRole(readRuntimeDbJwt(), now().getTime());

  async function callRpc<T>(
    fn: string,
    body: Record<string, unknown>,
  ): Promise<RpcOutcome<T>> {
    const currentPublishableKey = readPublishableKey();
    const currentJwt = readRuntimeDbJwt();
    let currentBaseUrl: string;
    try {
      currentBaseUrl = parseSupabaseBaseUrl(readSupabaseUrl());
      assertPublishableApiKey(currentPublishableKey);
      assertRuntimeDbJwtRole(currentJwt, now().getTime());
    } catch {
      return { ok: false, reason: "config" };
    }
    try {
      const response = await fetcher(`${currentBaseUrl}/rest/v1/rpc/${fn}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${currentJwt}`,
          apikey: currentPublishableKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        return { ok: false, reason: "http", status: response.status };
      }
      const data = (await response.json()) as T;
      return { ok: true, data };
    } catch {
      return { ok: false, reason: "network" };
    }
  }

  return {
    mode: "supabase",

    async runtimeStatus(): Promise<McpRuntimeStatusResult> {
      const result = await callRpc<{ kill_switch_active?: boolean }>(
        "mcp_runtime_status",
        {},
      );
      if (
        !result.ok ||
        !result.data ||
        typeof result.data.kill_switch_active !== "boolean"
      ) {
        return { ok: false, error: "unavailable" };
      }
      return { ok: true, kill_switch_active: result.data.kill_switch_active };
    },

    async registerClient(
      input: McpRegisterClientInput,
    ): Promise<McpRegisterClientResult> {
      const result = await callRpc<McpRegisterClientResult>(
        "mcp_register_oauth_client",
        {
          p_client_name: input.clientName ?? null,
          p_redirect_uris: input.redirectUris,
          p_token_endpoint_auth_method: input.tokenEndpointAuthMethod ?? "none",
          p_grant_types: input.grantTypes ?? ["authorization_code"],
          p_response_types: input.responseTypes ?? ["code"],
          p_scope: input.scope ?? "schedule:read",
        },
      );
      if (!result.ok || !result.data || typeof result.data.ok !== "boolean") {
        return { ok: false, error: "unavailable" };
      }
      return result.data;
    },

    async createAuthRequest(
      input: McpCreateAuthRequestInput,
    ): Promise<McpCreateAuthRequestResult> {
      const result = await callRpc<McpCreateAuthRequestResult>(
        "mcp_create_auth_request",
        {
          p_client_id: input.clientId,
          p_redirect_uri: input.redirectUri,
          p_code_challenge: input.codeChallenge,
          p_code_challenge_method: input.codeChallengeMethod,
          p_scope: input.scope,
          p_resource: input.resource,
          p_state: input.state ?? null,
        },
      );
      if (!result.ok || !result.data || typeof result.data.ok !== "boolean") {
        return { ok: false, error: "unavailable" };
      }
      return result.data;
    },

    async exchangeCode(input: McpExchangeCodeInput): Promise<McpExchangeCodeResult> {
      const result = await callRpc<McpExchangeCodeResult>(
        "mcp_oauth_exchange_code",
        {
          p_code_digest: input.codeDigest,
          p_client_id: input.clientId,
          p_redirect_uri: input.redirectUri,
          p_code_verifier: input.codeVerifier,
          p_resource: input.resource,
        },
      );
      if (!result.ok || !result.data || typeof result.data.ok !== "boolean") {
        return { ok: false, error: "unavailable" };
      }
      return result.data;
    },

    async validateToken(
      input: McpValidateTokenInput,
    ): Promise<McpValidateTokenResult> {
      const result = await callRpc<McpValidateTokenResult>(
        "mcp_validate_token_by_digest",
        {
          p_token_digest: input.tokenDigest,
          p_expected_resource: input.expectedResource,
        },
      );
      if (!result.ok || !result.data || typeof result.data.ok !== "boolean") {
        return { ok: false, error: "unavailable" };
      }
      return result.data;
    },

    async getSchedule(input: McpScheduleQueryInput): Promise<McpScheduleQueryResult> {
      const result = await callRpc<McpScheduleQueryResult>(
        "mcp_schedule_for_token",
        {
          p_token_digest: input.tokenDigest,
          p_window_start: input.windowStart ?? null,
          p_window_days: input.windowDays ?? 7,
          p_role: input.role ?? "all",
          p_limit: input.limit ?? 50,
          p_expected_resource: input.expectedResource,
        },
      );
      if (!result.ok || !result.data || typeof result.data.ok !== "boolean") {
        return { ok: false, error: "unavailable" };
      }
      return result.data;
    },

    async revokeToken(
      tokenDigest: string,
      reason: "client_disconnect" | "operator_revoked" = "client_disconnect",
    ): Promise<McpRevokeTokenResult> {
      const result = await callRpc<{ ok?: boolean }>(
        "mcp_revoke_token_by_digest",
        {
          p_token_digest: tokenDigest,
          p_reason: reason,
        },
      );
      if (!result.ok || !result.data || result.data.ok !== true) {
        return { ok: false, error: "unavailable" };
      }
      return { ok: true };
    },
  };
}
