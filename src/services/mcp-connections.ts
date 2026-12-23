import { useQuery } from "@tanstack/react-query";
import { verifiedUser } from "@/lib/auth/identity";
import {
  type McpApprovedAuthorization,
  type McpConnectionsOverview,
  type McpConsentContext,
  type McpDeniedAuthorization,
  type McpPendingAuthorization,
  parseMcpApprovedAuthorization,
  parseMcpConnectionsOverview,
  parseMcpConsentContext,
  parseMcpDeniedAuthorization,
  parseMcpPendingAuthorization,
} from "@/lib/mcp-connections";
import { membershipError } from "@/lib/membership";
import { createClient } from "@/lib/supabase/client";
import { queryClient } from "./cache";

export function mcpConnectionsKey(userId: string) {
  return ["account", userId, "mcp-connections"] as const;
}

export function mcpConsentContextKey(userId: string) {
  return ["account", userId, "mcp-consent-context"] as const;
}

export function mcpPendingAuthKey(userId: string, requestToken: string) {
  return ["account", userId, "mcp-pending-auth", requestToken] as const;
}

async function verifiedSession(userId: string) {
  const client = createClient();
  const {
    data: { session },
  } = await client.auth.getSession();
  if (session?.user.id !== userId) {
    throw new Error(membershipError("PT401"));
  }
  const verified = await verifiedUser(client, session.access_token);
  if (verified?.id !== userId) {
    throw new Error(membershipError("PT401"));
  }
  return { client, token: session.access_token };
}

function mapMcpRpcError(
  error: { code?: string; message?: string },
  fallback: string,
): string {
  if (error.code === "PT401" || error.code === "PGRST301") {
    if (error.message?.includes("reauthentication_required")) {
      return "Sign in again before approving a new agent connection.";
    }
    return membershipError("PT401");
  }
  if (error.code === "PT404" || error.code === "PT410") {
    return "This connection link has expired or was already used. Start again from your assistant.";
  }
  if (error.code === "PT503") {
    return "Connected agent access is temporarily turned off across Pool. Try again later.";
  }
  if (error.code === "PT409") {
    return "Your family or circle membership changed since this screen loaded. Review the updated circles and confirm again before approving.";
  }
  if (error.code === "PT400") {
    return "Check your adult confirmation, selected circles, and expiry before approving.";
  }
  return fallback;
}

export function useMcpConnectionsOverview(userId: string) {
  return useQuery({
    queryKey: mcpConnectionsKey(userId),
    staleTime: 0,
    queryFn: async ({ signal }): Promise<McpConnectionsOverview> => {
      const client = createClient();
      const {
        data: { session },
      } = await client.auth.getSession();
      if (session?.user.id !== userId) {
        throw new Error(membershipError("PT401"));
      }
      const { data, error } = await client
        .rpc("mcp_connections_overview")
        .setHeader("Authorization", `Bearer ${session.access_token}`)
        .abortSignal(signal);
      if (error) {
        throw new Error(
          mapMcpRpcError(error, "Pool couldn’t load your connected agents."),
        );
      }
      return parseMcpConnectionsOverview(data);
    },
  });
}

export function useMcpPendingAuthorization(
  userId: string,
  requestToken: string,
) {
  return useQuery({
    queryKey: mcpPendingAuthKey(userId, requestToken),
    staleTime: 0,
    refetchOnWindowFocus: false,
    queryFn: async ({ signal }): Promise<McpPendingAuthorization> => {
      const client = createClient();
      const {
        data: { session },
      } = await client.auth.getSession();
      if (session?.user.id !== userId) {
        throw new Error(membershipError("PT401"));
      }
      const { data, error } = await client
        .rpc("mcp_pending_authorization", {
          p_request_token: requestToken,
        })
        .setHeader("Authorization", `Bearer ${session.access_token}`)
        .abortSignal(signal);
      if (error) {
        throw new Error(
          mapMcpRpcError(
            error,
            "This connection link is invalid or expired. Start again from your assistant.",
          ),
        );
      }
      return parseMcpPendingAuthorization(data);
    },
  });
}

export function useMcpConsentContext(userId: string) {
  return useQuery({
    queryKey: mcpConsentContextKey(userId),
    staleTime: 0,
    queryFn: async ({ signal }): Promise<McpConsentContext> => {
      const client = createClient();
      const {
        data: { session },
      } = await client.auth.getSession();
      if (session?.user.id !== userId) {
        throw new Error(membershipError("PT401"));
      }
      const { data, error } = await client
        .rpc("mcp_consent_context")
        .setHeader("Authorization", `Bearer ${session.access_token}`)
        .abortSignal(signal);
      if (error) {
        throw new Error(
          mapMcpRpcError(
            error,
            "Pool couldn’t load your circles for this connection.",
          ),
        );
      }
      return parseMcpConsentContext(data);
    },
  });
}

export async function approveMcpAuthorization(
  userId: string,
  input: {
    requestToken: string;
    familyPeriodId: string;
    circleBindings: { circle_id: string; circle_period_id: string }[];
    expiresInDays: number;
    adultConfirmed: boolean;
  },
): Promise<{
  approved?: McpApprovedAuthorization;
  error?: string;
  code?: string;
}> {
  try {
    const { client, token } = await verifiedSession(userId);
    const { data, error } = await client
      .rpc("mcp_approve_authorization", {
        p_request_token: input.requestToken,
        p_family_period_id: input.familyPeriodId,
        p_circle_bindings: input.circleBindings,
        p_expires_in_days: input.expiresInDays,
        p_adult_confirmed: input.adultConfirmed,
      })
      .setHeader("Authorization", `Bearer ${token}`);
    if (error) {
      return {
        code: error.code,
        error: mapMcpRpcError(
          error,
          "Pool couldn’t approve this connection. Try again.",
        ),
      };
    }
    const approved = parseMcpApprovedAuthorization(data);
    void queryClient.invalidateQueries({
      queryKey: mcpConnectionsKey(userId),
      exact: true,
    });
    return { approved };
  } catch (err) {
    return {
      error:
        err instanceof Error
          ? err.message
          : "Pool couldn’t approve this connection. Try again.",
    };
  }
}

export async function denyMcpAuthorization(
  userId: string,
  requestToken: string,
): Promise<{
  denied?: McpDeniedAuthorization;
  error?: string;
  code?: string;
}> {
  try {
    const { client, token } = await verifiedSession(userId);
    const { data, error } = await client
      .rpc("mcp_deny_authorization", {
        p_request_token: requestToken,
      })
      .setHeader("Authorization", `Bearer ${token}`);
    if (error) {
      return {
        code: error.code,
        error: mapMcpRpcError(
          error,
          "Pool couldn’t cancel this connection request. Try again.",
        ),
      };
    }
    return { denied: parseMcpDeniedAuthorization(data) };
  } catch (err) {
    return {
      error:
        err instanceof Error
          ? err.message
          : "Pool couldn’t cancel this connection request. Try again.",
    };
  }
}

export async function revokeMcpConnection(
  userId: string,
  grantId: string,
): Promise<{ ok?: boolean; error?: string }> {
  try {
    const { client, token } = await verifiedSession(userId);
    const { error } = await client
      .rpc("mcp_revoke_connection", {
        p_grant_id: grantId,
        p_reason: "user_revoked",
      })
      .setHeader("Authorization", `Bearer ${token}`);
    if (error) {
      return {
        error: mapMcpRpcError(
          error,
          "Pool couldn’t disconnect this agent. Try again.",
        ),
      };
    }
    void queryClient.invalidateQueries({
      queryKey: mcpConnectionsKey(userId),
      exact: true,
    });
    return { ok: true };
  } catch (err) {
    return {
      error:
        err instanceof Error
          ? err.message
          : "Pool couldn’t disconnect this agent. Try again.",
    };
  }
}

export async function revokeAllMcpConnections(
  userId: string,
  reason: "user_revoked" | "account_recovery" = "user_revoked",
): Promise<{ revokedCount?: number; error?: string }> {
  try {
    const { client, token } = await verifiedSession(userId);
    const { data, error } = await client
      .rpc("mcp_revoke_all_connections", { p_reason: reason })
      .setHeader("Authorization", `Bearer ${token}`);
    if (error) {
      return {
        error: mapMcpRpcError(
          error,
          "Pool couldn’t disconnect your agents. Try again.",
        ),
      };
    }
    void queryClient.invalidateQueries({
      queryKey: mcpConnectionsKey(userId),
      exact: true,
    });
    const count =
      data && typeof data === "object" && "revoked_count" in data
        ? Number((data as { revoked_count?: unknown }).revoked_count ?? 0)
        : 0;
    return { revokedCount: Number.isFinite(count) ? count : 0 };
  } catch (err) {
    return {
      error:
        err instanceof Error
          ? err.message
          : "Pool couldn’t disconnect your agents. Try again.",
    };
  }
}
