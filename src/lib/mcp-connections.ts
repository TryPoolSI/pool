export const MCP_EXPIRY_OPTIONS = [7, 14, 30] as const;
export type McpExpiryDays = (typeof MCP_EXPIRY_OPTIONS)[number];

export type McpPendingAuthorization = {
  clientId: string;
  clientName: string;
  redirectUri: string;
  scope: "schedule:read";
  resource: string;
  state?: string;
  expiresAt: string;
};

export type McpConsentCircle = {
  circleId: string;
  circleName: string;
  circlePeriodId: string;
};

export type McpConsentContext = {
  killSwitchActive: boolean;
  killSwitchReason: string;
  eligible: boolean;
  ineligibleReason: string | null;
  profileName: string | null;
  family: {
    familyId: string;
    familyName: string;
    familyPeriodId: string;
    role: string;
  } | null;
  circles: McpConsentCircle[];
};

export type McpConnectionStatus =
  | "pending"
  | "active"
  | "reauthorization_required"
  | "expired"
  | "revoked";

export type McpBoundCircle = {
  circleId: string;
  circleLabel: string;
  circleName: string | null;
  active: boolean;
};

export type McpConnection = {
  grantId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  scope: string;
  createdAt: string;
  expiresAt: string;
  tokenExpiresAt: string | null;
  codeExpiresAt: string | null;
  effectiveExpiresAt: string;
  revokedAt: string | null;
  revokedReason: string | null;
  lastUsedAt: string | null;
  status: McpConnectionStatus;
  circles: McpBoundCircle[];
};

export type McpAuditEvent = {
  id: string;
  grantId: string | null;
  eventKind: string;
  outcome: string;
  detailCode: string | null;
  circleCount: number | null;
  resultCount: number | null;
  windowDays: number | null;
  occurredAt: string;
};

export type McpConnectionsOverview = {
  killSwitchActive: boolean;
  killSwitchReason: string;
  eligible: boolean;
  ineligibleReason: string | null;
  connections: McpConnection[];
  historyTruncated: boolean;
  auditEvents: McpAuditEvent[];
};

export type McpApprovedAuthorization = {
  grantId: string;
  code: string;
  redirectUri: string;
  state?: string;
  clientName: string;
  expiresAt: string;
  codeExpiresAt: string;
  circles: { circleId: string; circleLabel: string }[];
};

export type McpDeniedAuthorization = {
  denied: true;
  redirectUri: string;
  state?: string;
};

const REQ_TOKEN_PATTERN = /^[a-f0-9]{64}$/;
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidMcpRedirectUri(value: string): boolean {
  if (typeof value !== "string" || value.length < 1 || value.length > 512) {
    return false;
  }
  if (/[\u0000-\u001f\u007f\s#\\]/.test(value)) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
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

export function parseMcpAuthRequestToken(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return REQ_TOKEN_PATTERN.test(trimmed) ? trimmed : null;
}

export function formatMcpCallbackOrigin(redirectUri: string): string {
  try {
    return new URL(redirectUri).origin;
  } catch {
    return redirectUri;
  }
}

export function buildMcpCallbackUrl(
  redirectUri: string,
  params: { code?: string; error?: string; state?: string },
): string {
  const target = new URL(redirectUri);
  if (params.code) target.searchParams.set("code", params.code);
  if (params.error) target.searchParams.set("error", params.error);
  if (params.state) target.searchParams.set("state", params.state);
  return target.toString();
}

function asRecord(value: unknown, message: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(message);
  }
  return value as Record<string, unknown>;
}

export function parseMcpPendingAuthorization(
  value: unknown,
): McpPendingAuthorization {
  const obj = asRecord(value, "Invalid pending authorization response.");
  if (
    typeof obj.client_id !== "string" ||
    typeof obj.client_name !== "string" ||
    typeof obj.redirect_uri !== "string" ||
    !isValidMcpRedirectUri(obj.redirect_uri) ||
    obj.scope !== "schedule:read" ||
    typeof obj.resource !== "string" ||
    typeof obj.expires_at !== "string"
  ) {
    throw new Error("Invalid fields in pending authorization response.");
  }
  return {
    clientId: obj.client_id,
    clientName: obj.client_name,
    redirectUri: obj.redirect_uri,
    scope: "schedule:read",
    resource: obj.resource,
    state: typeof obj.state === "string" && obj.state ? obj.state : undefined,
    expiresAt: obj.expires_at,
  };
}

export function parseMcpDeniedAuthorization(
  value: unknown,
): McpDeniedAuthorization {
  const obj = asRecord(value, "Invalid denied authorization response.");
  if (
    obj.denied !== true ||
    typeof obj.redirect_uri !== "string" ||
    !isValidMcpRedirectUri(obj.redirect_uri)
  ) {
    throw new Error("Invalid fields in denied authorization response.");
  }
  return {
    denied: true,
    redirectUri: obj.redirect_uri,
    state: typeof obj.state === "string" && obj.state ? obj.state : undefined,
  };
}

export function parseMcpConsentContext(value: unknown): McpConsentContext {
  const obj = asRecord(value, "Invalid MCP consent context response.");
  const rawFamily = obj.family;
  let family: McpConsentContext["family"] = null;
  if (rawFamily !== null && rawFamily !== undefined) {
    const f = asRecord(rawFamily, "Invalid family in MCP consent context.");
    if (
      typeof f.family_id !== "string" ||
      typeof f.family_name !== "string" ||
      typeof f.family_period_id !== "string" ||
      typeof f.role !== "string"
    ) {
      throw new Error("Invalid family fields in MCP consent context.");
    }
    family = {
      familyId: f.family_id,
      familyName: f.family_name,
      familyPeriodId: f.family_period_id,
      role: f.role,
    };
  }
  const circlesRaw = Array.isArray(obj.circles) ? obj.circles : [];
  const circles: McpConsentCircle[] = circlesRaw.map((entry) => {
    const c = asRecord(entry, "Invalid circle in MCP consent context.");
    if (
      typeof c.circle_id !== "string" ||
      !UUID_PATTERN.test(c.circle_id) ||
      typeof c.circle_name !== "string" ||
      typeof c.circle_period_id !== "string" ||
      !UUID_PATTERN.test(c.circle_period_id)
    ) {
      throw new Error("Invalid circle fields in MCP consent context.");
    }
    return {
      circleId: c.circle_id,
      circleName: c.circle_name,
      circlePeriodId: c.circle_period_id,
    };
  });

  return {
    killSwitchActive: Boolean(obj.kill_switch_active),
    killSwitchReason:
      typeof obj.kill_switch_reason === "string" ? obj.kill_switch_reason : "",
    eligible: Boolean(obj.eligible),
    ineligibleReason:
      typeof obj.ineligible_reason === "string" ? obj.ineligible_reason : null,
    profileName: typeof obj.profile_name === "string" ? obj.profile_name : null,
    family,
    circles,
  };
}

function isConnectionStatus(value: unknown): value is McpConnectionStatus {
  return (
    value === "pending" ||
    value === "active" ||
    value === "reauthorization_required" ||
    value === "expired" ||
    value === "revoked"
  );
}

export function parseMcpConnectionsOverview(value: unknown): McpConnectionsOverview {
  const obj = asRecord(value, "Invalid MCP connections overview response.");
  const connectionsRaw = Array.isArray(obj.connections) ? obj.connections : [];
  const connections: McpConnection[] = connectionsRaw.map((entry) => {
    const c = asRecord(entry, "Invalid connection in MCP overview.");
    if (
      typeof c.grant_id !== "string" ||
      typeof c.client_id !== "string" ||
      typeof c.client_name !== "string" ||
      typeof c.redirect_uri !== "string" ||
      !isValidMcpRedirectUri(c.redirect_uri) ||
      typeof c.scope !== "string" ||
      typeof c.created_at !== "string" ||
      typeof c.expires_at !== "string" ||
      !isConnectionStatus(c.status)
    ) {
      throw new Error("Invalid connection fields in MCP overview.");
    }
    const circlesRaw = Array.isArray(c.circles) ? c.circles : [];
    const circles: McpBoundCircle[] = circlesRaw.map((circleEntry) => {
      const bc = asRecord(circleEntry, "Invalid bound circle.");
      if (
        typeof bc.circle_id !== "string" ||
        typeof bc.circle_label !== "string"
      ) {
        throw new Error("Invalid bound circle fields.");
      }
      return {
        circleId: bc.circle_id,
        circleLabel: bc.circle_label,
        circleName: typeof bc.circle_name === "string" ? bc.circle_name : null,
        active: Boolean(bc.active),
      };
    });
    const tokenExpiresAt =
      typeof c.token_expires_at === "string" ? c.token_expires_at : null;
    const codeExpiresAt =
      typeof c.code_expires_at === "string" ? c.code_expires_at : null;
    const effectiveExpiresAt =
      typeof c.effective_expires_at === "string"
        ? c.effective_expires_at
        : (tokenExpiresAt ?? codeExpiresAt ?? c.expires_at);
    return {
      grantId: c.grant_id,
      clientId: c.client_id,
      clientName: c.client_name,
      redirectUri: c.redirect_uri,
      scope: c.scope,
      createdAt: c.created_at,
      expiresAt: c.expires_at,
      tokenExpiresAt,
      codeExpiresAt,
      effectiveExpiresAt,
      revokedAt: typeof c.revoked_at === "string" ? c.revoked_at : null,
      revokedReason:
        typeof c.revoked_reason === "string" ? c.revoked_reason : null,
      lastUsedAt: typeof c.last_used_at === "string" ? c.last_used_at : null,
      status: c.status,
      circles,
    };
  });

  const eventsRaw = Array.isArray(obj.audit_events) ? obj.audit_events : [];
  const auditEvents: McpAuditEvent[] = eventsRaw.map((entry) => {
    const e = asRecord(entry, "Invalid audit event in MCP overview.");
    if (
      typeof e.id !== "string" ||
      typeof e.event_kind !== "string" ||
      typeof e.outcome !== "string" ||
      typeof e.occurred_at !== "string"
    ) {
      throw new Error("Invalid audit event fields.");
    }
    return {
      id: e.id,
      grantId: typeof e.grant_id === "string" ? e.grant_id : null,
      eventKind: e.event_kind,
      outcome: e.outcome,
      detailCode: typeof e.detail_code === "string" ? e.detail_code : null,
      circleCount: typeof e.circle_count === "number" ? e.circle_count : null,
      resultCount: typeof e.result_count === "number" ? e.result_count : null,
      windowDays: typeof e.window_days === "number" ? e.window_days : null,
      occurredAt: e.occurred_at,
    };
  });

  return {
    killSwitchActive: Boolean(obj.kill_switch_active),
    killSwitchReason:
      typeof obj.kill_switch_reason === "string" ? obj.kill_switch_reason : "",
    eligible: Boolean(obj.eligible),
    ineligibleReason:
      typeof obj.ineligible_reason === "string" ? obj.ineligible_reason : null,
    connections,
    historyTruncated: Boolean(obj.history_truncated),
    auditEvents,
  };
}

export function parseMcpApprovedAuthorization(
  value: unknown,
): McpApprovedAuthorization {
  const obj = asRecord(value, "Invalid MCP approval response.");
  if (
    typeof obj.grant_id !== "string" ||
    typeof obj.code !== "string" ||
    !/^[a-f0-9]{64}$/.test(obj.code) ||
    typeof obj.redirect_uri !== "string" ||
    !isValidMcpRedirectUri(obj.redirect_uri) ||
    typeof obj.client_name !== "string" ||
    typeof obj.expires_at !== "string" ||
    typeof obj.code_expires_at !== "string"
  ) {
    throw new Error("Invalid fields in MCP approval response.");
  }
  const circlesRaw = Array.isArray(obj.circles) ? obj.circles : [];
  const circles = circlesRaw.map((entry) => {
    const c = asRecord(entry, "Invalid approved circle.");
    if (
      typeof c.circle_id !== "string" ||
      typeof c.circle_label !== "string"
    ) {
      throw new Error("Invalid approved circle fields.");
    }
    return { circleId: c.circle_id, circleLabel: c.circle_label };
  });
  return {
    grantId: obj.grant_id,
    code: obj.code,
    redirectUri: obj.redirect_uri,
    state: typeof obj.state === "string" && obj.state ? obj.state : undefined,
    clientName: obj.client_name,
    expiresAt: obj.expires_at,
    codeExpiresAt: obj.code_expires_at,
    circles,
  };
}

export function mcpStatusLabel(status: McpConnectionStatus): string {
  switch (status) {
    case "pending":
      return "Pending code exchange";
    case "active":
      return "Active";
    case "reauthorization_required":
      return "Needs reauthorization";
    case "expired":
      return "Access expired";
    case "revoked":
      return "Disconnected";
  }
}

export function mcpAuditSummary(event: McpAuditEvent): string {
  switch (event.eventKind) {
    case "grant_approved":
      return event.circleCount === 1
        ? "Approved connection for 1 circle"
        : `Approved connection for ${event.circleCount ?? 0} circles`;
    case "token_issued":
      return "Issued short-lived access token";
    case "schedule_read":
      return `Schedule read (${event.resultCount ?? 0} rides, ${event.windowDays ?? 7}-day window)`;
    case "grant_revoked":
      return event.detailCode === "account_recovery"
        ? "Disconnected after password reset"
        : "Disconnected connection";
    case "token_revoked":
      return "Disconnected by client";
    case "code_replay_revoked":
      return "Disconnected after replayed sign-in code";
    case "access_denied":
      return "Denied inactive connection request";
    default:
      return "Connection activity";
  }
}

export function mcpIneligibleMessage(reason: string | null): string {
  switch (reason) {
    case "kill_switch_active":
      return "Connected agent access is temporarily turned off across Pool.";
    case "profile_required":
      return "Finish setting up your Pool profile before connecting an agent.";
    case "family_required":
      return "Create or join a family before connecting an agent.";
    case "circle_required":
      return "Join at least one circle before connecting an agent.";
    default:
      return "Your account is not eligible to connect an agent right now.";
  }
}
