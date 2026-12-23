import {
  HEX_64_PATTERN,
  MCP_DEFAULT_DAYS,
  MCP_DEFAULT_LIMIT,
  MCP_MAX_DAYS,
  MCP_MAX_LIMIT,
  MCP_SCOPE,
  PKCE_CHALLENGE_PATTERN,
  type McpCreateAuthRequestInput,
  type McpCreateAuthRequestResult,
  type McpExchangeCodeInput,
  type McpExchangeCodeResult,
  type McpRegisterClientInput,
  type McpRegisterClientResult,
  type McpRevokeTokenResult,
  type McpRideDirection,
  type McpRuntimeStatusResult,
  type McpScheduleProvider,
  type McpScheduleQueryInput,
  type McpScheduleQueryResult,
  type McpScheduleRide,
  type McpValidateTokenInput,
  type McpValidateTokenResult,
  isValidRedirectUri,
  isValidResourceUri,
  pkceS256,
  randomHex,
  sha256Hex,
} from "./types.ts";

export const SYNTHETIC_DEMO_EMAIL = "parent@synthetic.pool.test";
export const SYNTHETIC_DEMO_PASSWORD = "synthetic-demo-only";

export const SYNTHETIC_SENSITIVE_MARKERS = [
  "Synthetic Maya",
  "Synthetic Leo",
  "742 Synthetic Secret Lane",
  "901 Synthetic Private Ave",
  "Synthetic Corner",
  "Synthetic Fields",
  "U10 Oakwood Soccer",
  "Westside Swim Club",
  "Synthetic Honda Odyssey",
  "Synthetic Coach Sam",
] as const;

const SYNTHETIC_USER_ID = "10000000-0000-4000-8000-000000000001";
const SYNTHETIC_OTHER_DRIVER_ID = "10000000-0000-4000-8000-000000000002";
const SYNTHETIC_FAMILY_ID = "20000000-0000-4000-8000-000000000001";
export const SYNTHETIC_CIRCLE_ONE_ID = "30000000-0000-4000-8000-000000000001";
export const SYNTHETIC_CIRCLE_TWO_ID = "30000000-0000-4000-8000-000000000002";

type SyntheticCircle = {
  id: string;
  name: string;
  active: boolean;
  periodId: string;
};

type SyntheticRide = {
  id: string;
  circleId: string;
  startsAtMs: number;
  endsAtMs: number;
  timezone: string;
  direction: McpRideDirection;
  familyJoined: boolean;
  driverId: string | null;
  cancelledAtMs: number | null;
  pendingSwap: boolean;
  tripStartedAtMs: number | null;
  tripCompletedAtMs: number | null;
  completedDriverId: string | null;
  // Hidden sensitive fields verifying zero leakage.
  pickupSummary: string;
  destinationSummary: string;
  pickupAddress: string;
  destinationAddress: string;
  childNames: string[];
  vehicleLabel: string;
  driverName: string;
};

type SyntheticClient = {
  clientId: string;
  clientName: string;
  redirectUris: string[];
  createdAtMs: number;
  lastUsedAtMs: number | null;
  revokedAtMs: number | null;
};

type SyntheticAuthRequest = {
  requestDigest: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  scope: "schedule:read";
  resource: string;
  state: string | null;
  expiresAtMs: number;
  consumedAtMs: number | null;
  outcome: "approved" | "denied" | null;
};

type SyntheticGrant = {
  id: string;
  familyPeriodId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  resource: string;
  expiresAtMs: number;
  revokedAtMs: number | null;
  revokedReason: string | null;
  circles: Array<{
    circleId: string;
    circlePeriodId: string;
    circleLabel: string;
  }>;
};

type SyntheticCode = {
  grantId: string;
  codeDigest: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string;
  expiresAtMs: number;
  consumedAtMs: number | null;
};

type SyntheticToken = {
  grantId: string;
  tokenDigest: string;
  resource: string;
  expiresAtMs: number;
  revokedAtMs: number | null;
};

export type SyntheticAuditEvent = {
  event_kind: string;
  outcome: string;
  detail_code?: string;
  circle_count?: number;
  result_count?: number;
  window_days?: number;
  occurred_at: string;
};

export type SyntheticPendingAuthRequest = {
  client_id: string;
  client_name: string;
  redirect_uri: string;
  resource: string;
  state: string | null;
  scope: "schedule:read";
  expires_at: string;
};

export interface SyntheticMcpProvider extends McpScheduleProvider {
  getConsentContext(): {
    family: { family_id: string; family_name: string; family_period_id: string } | null;
    circles: Array<{
      circle_id: string;
      circle_name: string;
      circle_period_id: string;
      label_preview: string;
    }>;
  };
  getPendingAuthRequest(
    requestToken: string,
  ): Promise<
    | { ok: true; value: SyntheticPendingAuthRequest }
    | { ok: false; error: "not_found" | "expired" }
  >;
  denyAuthorization(
    requestToken: string,
  ): Promise<
    | { ok: true; redirectUri: string; state: string | null }
    | { ok: false; error: "not_found" | "expired" }
  >;
  approveAuthorization(input: {
    requestToken: string;
    familyPeriodId: string;
    circleBindings: Array<{ circle_id: string; circle_period_id: string }>;
    expiresInDays?: number;
    adultConfirmed: boolean;
  }): Promise<
    | {
        ok: true;
        grantId: string;
        code: string;
        redirectUri: string;
        state: string | null;
        expiresAt: string;
      }
    | {
        ok: false;
        error:
          | "kill_switch_active"
          | "membership_changed"
          | "validation"
          | "not_found"
          | "expired";
      }
  >;
  getAuditEvents(): SyntheticAuditEvent[];
  setKillSwitch(active: boolean): void;
  startEarlyPickup(rideId: string): void;
  completeRideEarly(rideId: string): void;
  cancelRide(rideId: string): void;
  reassignDriver(rideId: string, newDriverId: string): void;
  withdrawDriver(rideId: string): void;
  removeCircle(circleId: string): void;
  rejoinCircle(circleId: string): string;
  advanceTime(ms: number): void;
  seedBulkRides(count: number): void;
  hasRawSecretStored(rawSecret: string): boolean;
}

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
const DEFAULT_MAX_SYNTHETIC_CLIENTS = 1000;
const DEFAULT_MAX_SYNTHETIC_PENDING_REQUESTS = 500;

export function createSyntheticMcpProvider(options?: {
  now?: () => Date;
  startTimeMs?: number;
  bulkRideCount?: number;
  authRequestTtlMs?: number;
  codeTtlMs?: number;
  tokenTtlMs?: number;
  clientAbandonWindowMs?: number;
  maxClients?: number;
  maxPendingAuthRequests?: number;
}): SyntheticMcpProvider {
  const maxClients = Math.max(1, options?.maxClients ?? DEFAULT_MAX_SYNTHETIC_CLIENTS);
  const maxPendingAuthRequests = Math.max(
    1,
    options?.maxPendingAuthRequests ?? DEFAULT_MAX_SYNTHETIC_PENDING_REQUESTS,
  );
  const baseClock = options?.now
    ? () => options.now!().getTime()
    : options?.startTimeMs !== undefined
      ? () => options.startTimeMs!
      : () => Date.now();
  let clockOffsetMs = 0;
  const currentMs = () => baseClock() + clockOffsetMs;

  const authRequestTtlMs = options?.authRequestTtlMs ?? 10 * 60_000;
  const codeTtlMs = options?.codeTtlMs ?? 5 * 60_000;
  const tokenTtlMs = options?.tokenTtlMs ?? HOUR_MS;
  const clientAbandonWindowMs = options?.clientAbandonWindowMs ?? HOUR_MS;

  let killSwitchActive = false;
  let familyPeriodId = "40000000-0000-4000-8000-000000000001";
  let periodCounter = 2;

  const circles = new Map<string, SyntheticCircle>([
    [
      SYNTHETIC_CIRCLE_ONE_ID,
      {
        id: SYNTHETIC_CIRCLE_ONE_ID,
        name: "U10 Oakwood Soccer",
        active: true,
        periodId: "50000000-0000-4000-8000-000000000001",
      },
    ],
    [
      SYNTHETIC_CIRCLE_TWO_ID,
      {
        id: SYNTHETIC_CIRCLE_TWO_ID,
        name: "Westside Swim Club",
        active: true,
        periodId: "50000000-0000-4000-8000-000000000002",
      },
    ],
  ]);

  const seedTime = currentMs();
  const baseRide = (
    id: string,
    circleId: string,
    offsetMs: number,
    direction: McpRideDirection,
    familyJoined: boolean,
    driverId: string | null,
    pendingSwap = false,
  ): SyntheticRide => ({
    id,
    circleId,
    startsAtMs: seedTime + offsetMs,
    endsAtMs: seedTime + offsetMs + HOUR_MS,
    timezone: "America/Los_Angeles",
    direction,
    familyJoined,
    driverId,
    cancelledAtMs: null,
    pendingSwap,
    tripStartedAtMs: null,
    tripCompletedAtMs: null,
    completedDriverId: null,
    pickupSummary: "Synthetic Corner",
    destinationSummary: "Synthetic Fields",
    pickupAddress: "742 Synthetic Secret Lane",
    destinationAddress: "901 Synthetic Private Ave",
    childNames: ["Synthetic Maya", "Synthetic Leo"],
    vehicleLabel: "Synthetic Honda Odyssey",
    driverName: "Synthetic Coach Sam",
  });

  const rides = new Map<string, SyntheticRide>([
    [
      "60000000-0000-4000-8000-000000000001",
      baseRide(
        "60000000-0000-4000-8000-000000000001",
        SYNTHETIC_CIRCLE_ONE_ID,
        2 * HOUR_MS,
        "outbound",
        true,
        SYNTHETIC_USER_ID,
        true,
      ),
    ],
    [
      "60000000-0000-4000-8000-000000000002",
      baseRide(
        "60000000-0000-4000-8000-000000000002",
        SYNTHETIC_CIRCLE_ONE_ID,
        DAY_MS,
        "return",
        true,
        null,
      ),
    ],
    [
      "60000000-0000-4000-8000-000000000003",
      baseRide(
        "60000000-0000-4000-8000-000000000003",
        SYNTHETIC_CIRCLE_TWO_ID,
        2 * DAY_MS,
        "outbound",
        false,
        SYNTHETIC_USER_ID,
      ),
    ],
    [
      "60000000-0000-4000-8000-000000000004",
      baseRide(
        "60000000-0000-4000-8000-000000000004",
        SYNTHETIC_CIRCLE_ONE_ID,
        10 * DAY_MS,
        "outbound",
        true,
        SYNTHETIC_OTHER_DRIVER_ID,
      ),
    ],
    [
      "60000000-0000-4000-8000-000000000005",
      baseRide(
        "60000000-0000-4000-8000-000000000005",
        SYNTHETIC_CIRCLE_ONE_ID,
        35 * DAY_MS,
        "return",
        true,
        SYNTHETIC_USER_ID,
      ),
    ],
  ]);

  const clients = new Map<string, SyntheticClient>();
  const authRequests = new Map<string, SyntheticAuthRequest>();
  const grants = new Map<string, SyntheticGrant>();
  const codes = new Map<string, SyntheticCode>();
  const tokens = new Map<string, SyntheticToken>();
  const auditEvents: SyntheticAuditEvent[] = [];

  function seedBulkRides(count: number) {
    for (let i = 1; i <= count; i++) {
      const hex = i.toString(16).padStart(12, "0");
      const id = `70000000-0000-4000-8000-${hex}`;
      rides.set(
        id,
        baseRide(
          id,
          SYNTHETIC_CIRCLE_ONE_ID,
          3 * DAY_MS + i * 2 * HOUR_MS,
          i % 2 === 0 ? "return" : "outbound",
          true,
          SYNTHETIC_USER_ID,
        ),
      );
    }
  }

  if (options?.bulkRideCount) {
    seedBulkRides(options.bulkRideCount);
  }

  function nextPeriodUuid(): string {
    periodCounter += 1;
    return `50000000-0000-4000-8000-${periodCounter.toString(16).padStart(12, "0")}`;
  }

  function revokeGrant(grant: SyntheticGrant, reason: string, now: number) {
    if (grant.revokedAtMs !== null) return;
    grant.revokedAtMs = now;
    grant.revokedReason = reason;
    for (const token of tokens.values()) {
      if (token.grantId === grant.id && token.revokedAtMs === null) {
        token.revokedAtMs = now;
      }
    }
    for (const code of codes.values()) {
      if (code.grantId === grant.id && code.consumedAtMs === null) {
        code.consumedAtMs = now;
      }
    }
  }

  function checkTokenState(
    tokenDigest: string,
    expectedResource: string,
    now: number,
  ):
    | { ok: true; token: SyntheticToken; grant: SyntheticGrant; activeCircles: Map<string, string> }
    | {
        ok: false;
        denyReason:
          | "kill_switch_active"
          | "invalid_token"
          | "grant_revoked"
          | "grant_expired"
          | "token_revoked"
          | "token_expired"
          | "reauthorization_required";
        hasGrant: boolean;
      } {
    if (killSwitchActive) {
      return { ok: false, denyReason: "kill_switch_active", hasGrant: false };
    }
    if (!HEX_64_PATTERN.test(tokenDigest) || !isValidResourceUri(expectedResource)) {
      return { ok: false, denyReason: "invalid_token", hasGrant: false };
    }
    const token = tokens.get(tokenDigest);
    if (!token) {
      return { ok: false, denyReason: "invalid_token", hasGrant: false };
    }
    const grant = grants.get(token.grantId);
    if (!grant) {
      return { ok: false, denyReason: "invalid_token", hasGrant: false };
    }
    if (grant.revokedAtMs !== null) {
      return { ok: false, denyReason: "grant_revoked", hasGrant: true };
    }
    if (grant.expiresAtMs <= now) {
      return { ok: false, denyReason: "grant_expired", hasGrant: true };
    }
    if (token.revokedAtMs !== null) {
      return { ok: false, denyReason: "token_revoked", hasGrant: true };
    }
    if (token.expiresAtMs <= now) {
      return { ok: false, denyReason: "token_expired", hasGrant: true };
    }
    if (token.resource !== expectedResource || grant.resource !== expectedResource) {
      return { ok: false, denyReason: "invalid_token", hasGrant: true };
    }
    if (grant.familyPeriodId !== familyPeriodId) {
      return { ok: false, denyReason: "reauthorization_required", hasGrant: true };
    }
    const activeCircles = new Map<string, string>();
    for (const gc of grant.circles) {
      const circle = circles.get(gc.circleId);
      if (circle?.active && circle.periodId === gc.circlePeriodId) {
        activeCircles.set(gc.circleId, gc.circleLabel);
      }
    }
    if (activeCircles.size === 0) {
      return { ok: false, denyReason: "reauthorization_required", hasGrant: true };
    }
    return { ok: true, token, grant, activeCircles };
  }

  return {
    mode: "synthetic",

    async runtimeStatus(): Promise<McpRuntimeStatusResult> {
      return { ok: true, kill_switch_active: killSwitchActive };
    },

    async registerClient(
      input: McpRegisterClientInput,
    ): Promise<McpRegisterClientResult> {
      if (killSwitchActive) {
        return { ok: false, error: "kill_switch_active" };
      }
      if (
        !Array.isArray(input.redirectUris) ||
        input.redirectUris.length === 0 ||
        input.redirectUris.length > 10 ||
        !input.redirectUris.every(
          (uri) => typeof uri === "string" && isValidRedirectUri(uri),
        )
      ) {
        return { ok: false, error: "invalid_redirect_uri" };
      }
      const authMethod = input.tokenEndpointAuthMethod ?? "none";
      const grantTypes = input.grantTypes ?? ["authorization_code"];
      const responseTypes = input.responseTypes ?? ["code"];
      const scope = input.scope ?? MCP_SCOPE;
      if (
        authMethod !== "none" ||
        grantTypes.length !== 1 ||
        grantTypes[0] !== "authorization_code" ||
        responseTypes.length !== 1 ||
        responseTypes[0] !== "code" ||
        scope !== MCP_SCOPE
      ) {
        return { ok: false, error: "invalid_client_metadata" };
      }
      const deduped = [...new Set(input.redirectUris)];
      const cleanedName = (input.clientName ?? "")
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .trim()
        .slice(0, 80);
      const clientName = cleanedName || "Connected MCP client";
      const now = currentMs();
      const referencedClients = new Set<string>();
      for (const grant of grants.values()) referencedClients.add(grant.clientId);
      const countUnreferenced = () => {
        let count = 0;
        for (const existing of clients.values()) {
          if (!referencedClients.has(existing.clientId)) count += 1;
        }
        return count;
      };
      const maxActiveAuthExpiry = (clientId: string): number => {
        let maxExpiry = -Infinity;
        for (const req of authRequests.values()) {
          if (
            req.clientId === clientId &&
            req.consumedAtMs === null &&
            req.expiresAtMs > now &&
            req.expiresAtMs > maxExpiry
          ) {
            maxExpiry = req.expiresAtMs;
          }
        }
        return maxExpiry;
      };
      const clientActivityMs = (client: SyntheticClient) =>
        Math.max(client.createdAtMs, client.lastUsedAtMs ?? client.createdAtMs);

      let unreferencedCount = countUnreferenced();
      if (unreferencedCount >= maxClients) {
        const reclaimLimit = Math.min(
          Math.max(unreferencedCount - maxClients + 1, 16),
          64,
        );
        const reclaimCandidates = [...clients.values()]
          .filter(
            (existing) =>
              !referencedClients.has(existing.clientId) &&
              clientActivityMs(existing) <= now - clientAbandonWindowMs &&
              maxActiveAuthExpiry(existing.clientId) === -Infinity,
          )
          .sort((a, b) => {
            const diff = clientActivityMs(a) - clientActivityMs(b);
            return diff !== 0 ? diff : a.clientId.localeCompare(b.clientId);
          })
          .slice(0, reclaimLimit);
        if (reclaimCandidates.length > 0) {
          const reclaimedIds = new Set(reclaimCandidates.map((c) => c.clientId));
          for (const clientId of reclaimedIds) {
            clients.delete(clientId);
          }
          for (const [digest, req] of authRequests) {
            if (reclaimedIds.has(req.clientId)) {
              authRequests.delete(digest);
            }
          }
          unreferencedCount = countUnreferenced();
        }
      }
      if (unreferencedCount >= maxClients) {
        let nextReclaimAtMs = Infinity;
        for (const existing of clients.values()) {
          if (referencedClients.has(existing.clientId)) continue;
          const candidateAt = Math.max(
            clientActivityMs(existing) + clientAbandonWindowMs,
            maxActiveAuthExpiry(existing.clientId),
          );
          if (candidateAt < nextReclaimAtMs) {
            nextReclaimAtMs = candidateAt;
          }
        }
        const retryAfterSeconds = Number.isFinite(nextReclaimAtMs)
          ? Math.max(1, Math.min(3600, Math.ceil((nextReclaimAtMs - now) / 1000)))
          : 3600;
        return {
          ok: false,
          error: "capacity_exceeded",
          retry_after_seconds: retryAfterSeconds,
        };
      }
      const clientId = `pool-mcp-${randomHex(16)}`;
      clients.set(clientId, {
        clientId,
        clientName,
        redirectUris: deduped,
        createdAtMs: now,
        lastUsedAtMs: null,
        revokedAtMs: null,
      });
      return {
        ok: true,
        client_id: clientId,
        client_name: clientName,
        redirect_uris: deduped,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        scope: "schedule:read",
      };
    },

    async createAuthRequest(
      input: McpCreateAuthRequestInput,
    ): Promise<McpCreateAuthRequestResult> {
      const requestToken = randomHex(32);
      const requestDigest = await sha256Hex(requestToken);
      const now = currentMs();

      if (killSwitchActive) {
        return { ok: false, error: "kill_switch_active" };
      }
      if (
        typeof input.clientId !== "string" ||
        input.clientId.length === 0 ||
        input.clientId !== input.clientId.trim()
      ) {
        return { ok: false, error: "invalid_client" };
      }
      const client = clients.get(input.clientId);
      if (!client || client.revokedAtMs !== null) {
        return { ok: false, error: "invalid_client" };
      }
      if (
        typeof input.redirectUri !== "string" ||
        input.redirectUri !== input.redirectUri.trim() ||
        !isValidRedirectUri(input.redirectUri) ||
        !client.redirectUris.includes(input.redirectUri)
      ) {
        return { ok: false, error: "invalid_redirect_uri" };
      }
      if (
        input.codeChallengeMethod !== "S256" ||
        !PKCE_CHALLENGE_PATTERN.test(input.codeChallenge) ||
        (input.state !== undefined &&
          input.state !== null &&
          input.state.length > 512)
      ) {
        return { ok: false, error: "invalid_request" };
      }
      const scope = input.scope === "" ? MCP_SCOPE : input.scope;
      if (scope !== MCP_SCOPE) {
        return { ok: false, error: "invalid_scope" };
      }
      if (
        typeof input.resource !== "string" ||
        input.resource !== input.resource.trim() ||
        !isValidResourceUri(input.resource)
      ) {
        return { ok: false, error: "invalid_target" };
      }

      const maxTotalAuthRequests = maxPendingAuthRequests * 20;
      if (authRequests.size >= maxTotalAuthRequests) {
        const expired = [...authRequests.values()]
          .filter((existing) => existing.expiresAtMs <= now)
          .sort((a, b) => {
            const diff = a.expiresAtMs - b.expiresAtMs;
            return diff !== 0 ? diff : a.requestDigest.localeCompare(b.requestDigest);
          })
          .slice(0, 64);
        for (const existing of expired) {
          authRequests.delete(existing.requestDigest);
        }
      }

      let pendingCount = 0;
      let minPendingExpiresAtMs = Infinity;
      let minTotalExpiresAtMs = Infinity;
      for (const existing of authRequests.values()) {
        if (existing.expiresAtMs < minTotalExpiresAtMs) {
          minTotalExpiresAtMs = existing.expiresAtMs;
        }
        if (existing.consumedAtMs === null && existing.expiresAtMs > now) {
          pendingCount += 1;
          if (existing.expiresAtMs < minPendingExpiresAtMs) {
            minPendingExpiresAtMs = existing.expiresAtMs;
          }
        }
      }
      const pendingCapHit = pendingCount >= maxPendingAuthRequests;
      const totalCapHit = authRequests.size >= maxTotalAuthRequests;
      if (pendingCapHit || totalCapHit) {
        const nextExpireAtMs =
          pendingCapHit && totalCapHit
            ? Math.max(minPendingExpiresAtMs, minTotalExpiresAtMs)
            : pendingCapHit
              ? minPendingExpiresAtMs
              : minTotalExpiresAtMs;
        const retryAfterSeconds = Number.isFinite(nextExpireAtMs)
          ? Math.max(1, Math.min(600, Math.ceil((nextExpireAtMs - now) / 1000)))
          : 600;
        return {
          ok: false,
          error: "capacity_exceeded",
          retry_after_seconds: retryAfterSeconds,
        };
      }

      const expiresAtMs = now + authRequestTtlMs;
      const state = input.state ? input.state : null;
      client.lastUsedAtMs = now;
      authRequests.set(requestDigest, {
        requestDigest,
        clientId: client.clientId,
        clientName: client.clientName,
        redirectUri: input.redirectUri,
        codeChallenge: input.codeChallenge,
        scope: MCP_SCOPE,
        resource: input.resource,
        state,
        expiresAtMs,
        consumedAtMs: null,
        outcome: null,
      });

      return {
        ok: true,
        request_id: requestToken,
        client_id: client.clientId,
        client_name: client.clientName,
        redirect_uri: input.redirectUri,
        resource: input.resource,
        state,
        scope: "schedule:read",
        expires_at: new Date(expiresAtMs).toISOString(),
      };
    },

    async getPendingAuthRequest(requestToken: string) {
      if (!HEX_64_PATTERN.test(requestToken)) {
        return { ok: false, error: "not_found" };
      }
      const requestDigest = await sha256Hex(requestToken);
      const req = authRequests.get(requestDigest);
      if (!req) return { ok: false, error: "not_found" };
      if (req.consumedAtMs !== null || req.expiresAtMs <= currentMs()) {
        return { ok: false, error: "expired" };
      }
      const client = clients.get(req.clientId);
      if (
        !client ||
        client.revokedAtMs !== null ||
        !client.redirectUris.includes(req.redirectUri)
      ) {
        return { ok: false, error: "not_found" };
      }
      return {
        ok: true,
        value: {
          client_id: req.clientId,
          client_name: req.clientName,
          redirect_uri: req.redirectUri,
          resource: req.resource,
          state: req.state,
          scope: "schedule:read",
          expires_at: new Date(req.expiresAtMs).toISOString(),
        },
      };
    },

    async denyAuthorization(requestToken: string) {
      if (!HEX_64_PATTERN.test(requestToken)) {
        return { ok: false, error: "not_found" };
      }
      const requestDigest = await sha256Hex(requestToken);
      const now = currentMs();
      const req = authRequests.get(requestDigest);
      if (!req) return { ok: false, error: "not_found" };
      if (req.consumedAtMs !== null || req.expiresAtMs <= now) {
        return { ok: false, error: "expired" };
      }
      req.consumedAtMs = now;
      req.outcome = "denied";
      return { ok: true, redirectUri: req.redirectUri, state: req.state };
    },

    getConsentContext() {
      const activeCircles = [...circles.values()]
        .filter((c) => c.active)
        .sort((a, b) => a.id.localeCompare(b.id));
      return {
        family: {
          family_id: SYNTHETIC_FAMILY_ID,
          family_name: "Synthetic Maple Family",
          family_period_id: familyPeriodId,
        },
        circles: activeCircles.map((c, index) => ({
          circle_id: c.id,
          circle_name: c.name,
          circle_period_id: c.periodId,
          label_preview: `Circle ${index + 1}`,
        })),
      };
    },

    async approveAuthorization(input) {
      if (!HEX_64_PATTERN.test(input.requestToken)) {
        return { ok: false, error: "not_found" };
      }
      // Precompute all async digests BEFORE the synchronous atomic check-and-consume.
      const requestDigest = await sha256Hex(input.requestToken);
      const code = randomHex(32);
      const codeDigest = await sha256Hex(code);
      const now = currentMs();

      if (killSwitchActive) {
        return { ok: false, error: "kill_switch_active" };
      }
      if (
        !input.adultConfirmed ||
        input.circleBindings.length === 0 ||
        input.circleBindings.length > 50
      ) {
        return { ok: false, error: "validation" };
      }
      const req = authRequests.get(requestDigest);
      if (!req) {
        return { ok: false, error: "not_found" };
      }
      const client = clients.get(req.clientId);
      if (
        !client ||
        client.revokedAtMs !== null ||
        !client.redirectUris.includes(req.redirectUri)
      ) {
        return { ok: false, error: "not_found" };
      }
      if (req.consumedAtMs !== null || req.expiresAtMs <= now) {
        return { ok: false, error: "expired" };
      }
      if (input.familyPeriodId !== familyPeriodId) {
        return { ok: false, error: "membership_changed" };
      }
      const uniqueIds = new Set(input.circleBindings.map((b) => b.circle_id));
      if (uniqueIds.size !== input.circleBindings.length) {
        return { ok: false, error: "validation" };
      }
      for (const binding of input.circleBindings) {
        const circle = circles.get(binding.circle_id);
        if (!circle || !circle.active || circle.periodId !== binding.circle_period_id) {
          return { ok: false, error: "membership_changed" };
        }
      }

      req.consumedAtMs = now;
      req.outcome = "approved";

      const sorted = [...input.circleBindings].sort((a, b) =>
        a.circle_id.localeCompare(b.circle_id),
      );
      const grantId = crypto.randomUUID();
      const days = Math.max(1, Math.min(input.expiresInDays ?? 7, 30));
      const expiresAtMs = now + days * DAY_MS;

      grants.set(grantId, {
        id: grantId,
        familyPeriodId,
        clientId: client.clientId,
        clientName: client.clientName,
        redirectUri: req.redirectUri,
        resource: req.resource,
        expiresAtMs,
        revokedAtMs: null,
        revokedReason: null,
        circles: sorted.map((b, index) => ({
          circleId: b.circle_id,
          circlePeriodId: b.circle_period_id,
          circleLabel: `Circle ${index + 1}`,
        })),
      });

      codes.set(codeDigest, {
        grantId,
        codeDigest,
        clientId: client.clientId,
        redirectUri: req.redirectUri,
        codeChallenge: req.codeChallenge,
        resource: req.resource,
        expiresAtMs: now + codeTtlMs,
        consumedAtMs: null,
      });

      auditEvents.push({
        event_kind: "grant_approved",
        outcome: "ok",
        circle_count: sorted.length,
        occurred_at: new Date(now).toISOString(),
      });

      return {
        ok: true,
        grantId,
        code,
        redirectUri: req.redirectUri,
        state: req.state,
        expiresAt: new Date(expiresAtMs).toISOString(),
      };
    },

    async exchangeCode(input: McpExchangeCodeInput): Promise<McpExchangeCodeResult> {
      // Pre-compute ALL async cryptography BEFORE touching state so check,
      // replay revocation, consumption, and token minting execute atomically.
      const computed = await pkceS256(input.codeVerifier);
      const accessToken = randomHex(32);
      const tokenDigest = await sha256Hex(accessToken);
      const now = currentMs();

      if (killSwitchActive) {
        return { ok: false, error: "kill_switch_active" };
      }
      if (
        !HEX_64_PATTERN.test(input.codeDigest) ||
        typeof input.clientId !== "string" ||
        input.clientId.length === 0 ||
        input.clientId !== input.clientId.trim() ||
        typeof input.redirectUri !== "string" ||
        input.redirectUri !== input.redirectUri.trim() ||
        !isValidRedirectUri(input.redirectUri) ||
        typeof input.resource !== "string" ||
        input.resource !== input.resource.trim() ||
        !isValidResourceUri(input.resource)
      ) {
        return { ok: false, error: "invalid_grant" };
      }
      const code = codes.get(input.codeDigest);
      if (!code) return { ok: false, error: "invalid_grant" };
      const grant = grants.get(code.grantId);
      if (!grant) return { ok: false, error: "invalid_grant" };

      if (code.consumedAtMs !== null) {
        if (grant.revokedAtMs === null) {
          revokeGrant(grant, "code_replay", now);
          auditEvents.push({
            event_kind: "code_replay_revoked",
            outcome: "revoked",
            detail_code: "code_replay",
            occurred_at: new Date(now).toISOString(),
          });
        }
        return { ok: false, error: "invalid_grant" };
      }

      const client = clients.get(input.clientId);
      if (
        !client ||
        client.revokedAtMs !== null ||
        !client.redirectUris.includes(input.redirectUri)
      ) {
        return { ok: false, error: "invalid_grant" };
      }

      if (
        code.expiresAtMs <= now ||
        code.clientId !== input.clientId ||
        code.redirectUri !== input.redirectUri ||
        code.resource !== input.resource ||
        grant.resource !== input.resource ||
        computed === null ||
        computed !== code.codeChallenge
      ) {
        return { ok: false, error: "invalid_grant" };
      }

      if (
        grant.revokedAtMs !== null ||
        grant.expiresAtMs <= now ||
        grant.familyPeriodId !== familyPeriodId
      ) {
        return { ok: false, error: "invalid_grant" };
      }

      const liveCircleCount = grant.circles.filter((gc) => {
        const circle = circles.get(gc.circleId);
        return circle?.active && circle.periodId === gc.circlePeriodId;
      }).length;
      if (liveCircleCount === 0) {
        return { ok: false, error: "invalid_grant" };
      }

      code.consumedAtMs = now;
      const expiresAtMs = Math.min(now + tokenTtlMs, grant.expiresAtMs);
      tokens.set(tokenDigest, {
        grantId: grant.id,
        tokenDigest,
        resource: code.resource,
        expiresAtMs,
        revokedAtMs: null,
      });

      auditEvents.push({
        event_kind: "token_issued",
        outcome: "ok",
        circle_count: liveCircleCount,
        occurred_at: new Date(now).toISOString(),
      });

      return {
        ok: true,
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: Math.max(1, Math.floor((expiresAtMs - now) / 1000)),
        scope: "schedule:read",
      };
    },

    async validateToken(
      input: McpValidateTokenInput,
    ): Promise<McpValidateTokenResult> {
      const checked = checkTokenState(
        input.tokenDigest,
        input.expectedResource,
        currentMs(),
      );
      if (!checked.ok) {
        const error =
          checked.denyReason === "token_revoked" ||
          checked.denyReason === "token_expired"
            ? "invalid_token"
            : checked.denyReason;
        return { ok: false, error };
      }
      return { ok: true };
    },

    async getSchedule(input: McpScheduleQueryInput): Promise<McpScheduleQueryResult> {
      const now = currentMs();
      if (killSwitchActive) {
        return { ok: false, error: "kill_switch_active" };
      }
      if (!HEX_64_PATTERN.test(input.tokenDigest)) {
        return { ok: false, error: "invalid_token" };
      }
      const roleFilter = input.role ?? "all";
      if (roleFilter !== "all" && roleFilter !== "driver" && roleFilter !== "family") {
        return { ok: false, error: "invalid_request" };
      }
      const rawDays = input.windowDays ?? MCP_DEFAULT_DAYS;
      const rawLimit = input.limit ?? MCP_DEFAULT_LIMIT;
      if (rawDays < 1 || rawLimit < 1) {
        return { ok: false, error: "invalid_request" };
      }
      const days = Math.min(Math.floor(rawDays), MCP_MAX_DAYS);
      const limit = Math.min(Math.floor(rawLimit), MCP_MAX_LIMIT);

      const requestedStart = input.windowStart
        ? Date.parse(input.windowStart)
        : now;
      if (!Number.isFinite(requestedStart)) {
        return { ok: false, error: "invalid_request" };
      }
      const windowStartMs = Math.max(requestedStart, now - 5 * 60_000);
      const windowEndMs = Math.min(
        windowStartMs + days * DAY_MS,
        now + MCP_MAX_DAYS * DAY_MS,
      );

      const checked = checkTokenState(
        input.tokenDigest,
        input.expectedResource,
        now,
      );
      if (!checked.ok) {
        if (checked.hasGrant && checked.denyReason !== "kill_switch_active") {
          auditEvents.push({
            event_kind: "access_denied",
            outcome: "denied",
            detail_code: checked.denyReason,
            occurred_at: new Date(now).toISOString(),
          });
        }
        const error =
          checked.denyReason === "token_revoked" ||
          checked.denyReason === "token_expired"
            ? "invalid_token"
            : checked.denyReason;
        return { ok: false, error };
      }

      const matches: Array<{ internalId: string; ride: McpScheduleRide }> = [];
      for (const ride of rides.values()) {
        const circleLabel = checked.activeCircles.get(ride.circleId);
        if (!circleLabel) continue;
        if (ride.endsAtMs <= windowStartMs || ride.startsAtMs > windowEndMs) {
          continue;
        }

        const effectiveDriverId =
          ride.tripCompletedAtMs !== null
            ? (ride.completedDriverId ?? ride.driverId)
            : ride.driverId;
        const isDriver = effectiveDriverId === SYNTHETIC_USER_ID;
        const isFamily = ride.familyJoined;
        if (roleFilter === "driver" && !isDriver) continue;
        if (roleFilter === "family" && !isFamily) continue;
        if (!isDriver && !isFamily) continue;

        const status =
          ride.cancelledAtMs !== null
            ? "cancelled"
            : effectiveDriverId !== null
              ? "confirmed"
              : "needs_driver";

        matches.push({
          internalId: ride.id,
          ride: {
            starts_at: new Date(ride.startsAtMs).toISOString(),
            ends_at: new Date(ride.endsAtMs).toISOString(),
            timezone: ride.timezone,
            direction: ride.direction,
            circle_label: circleLabel,
            role:
              isDriver && isFamily
                ? "driver_and_family"
                : isDriver
                  ? "driver"
                  : "family",
            status,
          },
        });
      }

      matches.sort((a, b) => {
        const cmp = Date.parse(a.ride.starts_at) - Date.parse(b.ride.starts_at);
        return cmp !== 0 ? cmp : a.internalId.localeCompare(b.internalId);
      });

      const truncated = matches.length > limit;
      const sliced = matches.slice(0, limit).map((entry) => entry.ride);

      auditEvents.push({
        event_kind: "schedule_read",
        outcome: "ok",
        circle_count: checked.activeCircles.size,
        result_count: sliced.length,
        window_days: days,
        occurred_at: new Date(now).toISOString(),
      });

      return {
        ok: true,
        window: {
          start_at: new Date(windowStartMs).toISOString(),
          end_at: new Date(windowEndMs).toISOString(),
          days,
        },
        role_filter: roleFilter,
        limit,
        rides: sliced,
        truncated,
      };
    },

    async revokeToken(
      tokenDigest: string,
      reason: "client_disconnect" | "operator_revoked" = "client_disconnect",
    ): Promise<McpRevokeTokenResult> {
      const now = currentMs();
      if (!HEX_64_PATTERN.test(tokenDigest)) return { ok: true };
      const token = tokens.get(tokenDigest);
      if (!token) return { ok: true };
      const grant = grants.get(token.grantId);
      if (!grant) return { ok: true };
      if (grant.revokedAtMs === null) {
        revokeGrant(grant, reason, now);
        auditEvents.push({
          event_kind: "token_revoked",
          outcome: "revoked",
          detail_code: reason,
          occurred_at: new Date(now).toISOString(),
        });
      }
      return { ok: true };
    },

    getAuditEvents() {
      return [...auditEvents];
    },

    setKillSwitch(active: boolean) {
      killSwitchActive = active;
    },

    startEarlyPickup(rideId: string) {
      const ride = rides.get(rideId);
      if (!ride) throw new Error(`Unknown synthetic ride: ${rideId}`);
      ride.tripStartedAtMs = currentMs();
      ride.pendingSwap = false;
    },

    completeRideEarly(rideId: string) {
      const ride = rides.get(rideId);
      if (!ride) throw new Error(`Unknown synthetic ride: ${rideId}`);
      const now = currentMs();
      if (ride.tripStartedAtMs === null) {
        ride.tripStartedAtMs = now;
        ride.pendingSwap = false;
      }
      ride.tripCompletedAtMs = now;
      ride.completedDriverId = ride.driverId;
    },

    cancelRide(rideId: string) {
      const ride = rides.get(rideId);
      if (!ride) throw new Error(`Unknown synthetic ride: ${rideId}`);
      ride.cancelledAtMs = currentMs();
    },

    reassignDriver(rideId: string, newDriverId: string) {
      const ride = rides.get(rideId);
      if (!ride) throw new Error(`Unknown synthetic ride: ${rideId}`);
      ride.driverId = newDriverId;
      ride.pendingSwap = false;
    },

    withdrawDriver(rideId: string) {
      const ride = rides.get(rideId);
      if (!ride) throw new Error(`Unknown synthetic ride: ${rideId}`);
      ride.driverId = null;
      ride.pendingSwap = false;
    },

    removeCircle(circleId: string) {
      const circle = circles.get(circleId);
      if (!circle) throw new Error(`Unknown synthetic circle: ${circleId}`);
      circle.active = false;
    },

    rejoinCircle(circleId: string) {
      const circle = circles.get(circleId);
      if (!circle) throw new Error(`Unknown synthetic circle: ${circleId}`);
      circle.active = true;
      circle.periodId = nextPeriodUuid();
      return circle.periodId;
    },

    advanceTime(ms: number) {
      clockOffsetMs += ms;
    },

    seedBulkRides,

    hasRawSecretStored(rawSecret: string) {
      return authRequests.has(rawSecret) || codes.has(rawSecret) || tokens.has(rawSecret);
    },
  };
}
