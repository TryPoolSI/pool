import {
  HEX_64_PATTERN,
  MCP_DEFAULT_DAYS,
  MCP_DEFAULT_LIMIT,
  MCP_MAX_DAYS,
  MCP_MAX_LIMIT,
  type McpRoleFilter,
  type McpScheduleProvider,
  sanitizeSchedulePayload,
  sha256Hex,
} from "./types.ts";

export const SCHEDULE_TOOL_NAME = "get_upcoming_schedule";

export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

const SERVER_INFO = {
  name: "pool-schedule-mcp",
  version: "0.1.0",
};

const SCHEDULE_TOOL_DEFINITION = {
  name: SCHEDULE_TOOL_NAME,
  title: "Get upcoming Pool schedule",
  description:
    "Read-only schedule of upcoming Pool carpool rides that the signed-in adult is assigned to drive or their family has joined, limited to the circles approved during consent. Returns planned times, timezone, direction, a privacy-safe generated circle label, the adult's own role, coarse coverage/cancellation status, and a static link into Pool for anything needing attention. Ride IDs, child/roster details, addresses, pickup/dropoff summaries, contact/vehicle details, free text, and live pickup/handoff/completion state are never returned.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    properties: {
      days: {
        type: "integer",
        minimum: 1,
        default: MCP_DEFAULT_DAYS,
        description:
          "Number of days ahead to include (defaults to 7, hard-capped at 30).",
      },
      role: {
        type: "string",
        enum: ["all", "driver", "family"],
        default: "all",
        description:
          "Filter to rides the adult is driving ('driver'), their family joined ('family'), or both ('all').",
      },
      limit: {
        type: "integer",
        minimum: 1,
        default: MCP_DEFAULT_LIMIT,
        description:
          "Maximum number of rides to return (defaults to 50, hard-capped at 50).",
      },
    },
  },
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

const SUPPORTED_NOTIFICATION_METHODS = new Set([
  "notifications/initialized",
  "notifications/cancelled",
  "notifications/progress",
  "notifications/roots/list_changed",
]);

type JsonRpcId = string | number;

type McpRouteOptions = {
  canonicalResource: string;
  resourceMetadataUrl: string;
  appOrigin: string;
  allowedOrigins: Set<string>;
  provider: McpScheduleProvider;
  envKillSwitch: boolean;
  now?: () => Date;
};

function buildMcpCorsHeaders(allowedOrigin: string | null): Record<string, string> {
  if (!allowedOrigin) return {};
  return {
    "Access-Control-Allow-Origin": allowedOrigin,
    "Access-Control-Allow-Methods": "POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Session-Id",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
    Vary: "Origin",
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
      "Cache-Control": "private, no-store",
      "Content-Type": "application/json; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders,
    },
  });
}

function rpcError(
  id: JsonRpcId | null,
  code: number,
  message: string,
  corsHeaders: Record<string, string>,
  status = 200,
): Response {
  return jsonResponse(
    { jsonrpc: "2.0", id, error: { code, message } },
    status,
    corsHeaders,
  );
}

function wwwAuthenticate(
  resourceMetadataUrl: string,
  error?: string,
  description?: string,
): string {
  const parts = [`resource_metadata="${resourceMetadataUrl}"`];
  if (error) parts.push(`error="${error}"`);
  if (description) parts.push(`error_description="${description}"`);
  return `Bearer ${parts.join(", ")}`;
}

function parseBearerToken(request: Request): string | null {
  const header = request.headers.get("Authorization");
  if (!header) return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(header.trim());
  if (!match) return null;
  return match[1];
}

function isValidJsonRpcId(value: unknown): value is JsonRpcId {
  return (
    typeof value === "string" ||
    (typeof value === "number" && Number.isSafeInteger(value))
  );
}

function isJsonContentType(request: Request): boolean {
  const contentType = request.headers.get("Content-Type");
  if (!contentType) return false;
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

const Q_VALUE_PATTERN = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

function splitHeaderRespectingQuotes(header: string, separator: string): string[] | null {
  const parts: string[] = [];
  let current = "";
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < header.length; i += 1) {
    const ch = header[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (inQuotes) {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inQuotes = false;
      }
      current += ch;
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      current += ch;
    } else if (ch === separator) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  if (inQuotes || escaped) {
    return null;
  }
  parts.push(current);
  return parts;
}

function unquoteHeaderValue(rawVal: string): string | null {
  if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
    let out = "";
    let escaped = false;
    for (let i = 1; i < rawVal.length - 1; i += 1) {
      const ch = rawVal[i];
      if (escaped) {
        out += ch;
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        return null;
      } else {
        out += ch;
      }
    }
    return escaped ? null : out;
  }
  if (rawVal.includes('"')) {
    return null;
  }
  return rawVal;
}

// Negotiate against the server's offered representation: application/json; charset=utf-8
// following RFC 9110 section 12.5.1 specificity (type/subtype + matching media params).
function acceptsJson(request: Request): boolean {
  const accept = request.headers.get("Accept");
  if (!accept || !accept.trim()) return true;
  const ranges = splitHeaderRespectingQuotes(accept, ",");
  if (!ranges) return false;
  let bestSpecificity = 0;
  let bestQ = 0;
  for (const rawRange of ranges) {
    const parts = splitHeaderRespectingQuotes(rawRange.trim(), ";");
    if (!parts) continue;
    const media = parts[0]?.trim().toLowerCase();
    if (!media) continue;
    const baseSpecificity =
      media === "application/json"
        ? 3
        : media === "application/*"
          ? 2
          : media === "*/*"
            ? 1
            : 0;
    if (baseSpecificity === 0) continue;

    let q = 1;
    let validRange = true;
    let seenQ = false;
    let matchedParamCount = 0;
    const seenMediaParams = new Set<string>();
    for (const rawParam of parts.slice(1)) {
      const trimmedParam = rawParam.trim();
      if (!trimmedParam) continue;
      const eqIndex = trimmedParam.indexOf("=");
      if (eqIndex < 0) {
        validRange = false;
        break;
      }
      const key = trimmedParam.slice(0, eqIndex).trim().toLowerCase();
      if (!key) {
        validRange = false;
        break;
      }
      const rawVal = trimmedParam.slice(eqIndex + 1).trim();
      if (key === "q") {
        if (seenQ || rawVal.startsWith('"') || !Q_VALUE_PATTERN.test(rawVal)) {
          validRange = false;
          break;
        }
        q = Number(rawVal);
        seenQ = true;
      } else {
        const value = unquoteHeaderValue(rawVal);
        if (value === null || seenMediaParams.has(key)) {
          validRange = false;
          break;
        }
        seenMediaParams.add(key);
        // Only offered representation parameter is charset=utf-8; any other
        // or contradictory media-type parameter does not match our representation.
        if (key !== "charset" || value.toLowerCase() !== "utf-8") {
          validRange = false;
          break;
        }
        matchedParamCount += 1;
      }
    }
    if (!validRange) continue;
    const specificity = baseSpecificity * 100 + matchedParamCount;
    if (specificity > bestSpecificity) {
      bestSpecificity = specificity;
      bestQ = q;
    } else if (specificity === bestSpecificity && q > bestQ) {
      bestQ = q;
    }
  }
  return bestSpecificity > 0 && bestQ > 0;
}

function parseToolArguments(raw: unknown):
  | { ok: true; days: number; role: McpRoleFilter; limit: number }
  | { ok: false; message: string } {
  if (raw === undefined || raw === null) {
    return {
      ok: true,
      days: MCP_DEFAULT_DAYS,
      role: "all",
      limit: MCP_DEFAULT_LIMIT,
    };
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, message: "Tool arguments must be an object." };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (key !== "days" && key !== "role" && key !== "limit") {
      return { ok: false, message: `Unexpected argument: ${key}` };
    }
  }

  let days = MCP_DEFAULT_DAYS;
  if (obj.days !== undefined) {
    if (typeof obj.days !== "number" || !Number.isInteger(obj.days) || obj.days < 1) {
      return { ok: false, message: "Argument 'days' must be a positive integer." };
    }
    days = Math.min(obj.days, MCP_MAX_DAYS);
  }

  let role: McpRoleFilter = "all";
  if (obj.role !== undefined) {
    if (obj.role !== "all" && obj.role !== "driver" && obj.role !== "family") {
      return {
        ok: false,
        message: "Argument 'role' must be 'all', 'driver', or 'family'.",
      };
    }
    role = obj.role;
  }

  let limit = MCP_DEFAULT_LIMIT;
  if (obj.limit !== undefined) {
    if (typeof obj.limit !== "number" || !Number.isInteger(obj.limit) || obj.limit < 1) {
      return { ok: false, message: "Argument 'limit' must be a positive integer." };
    }
    limit = Math.min(obj.limit, MCP_MAX_LIMIT);
  }

  return { ok: true, days, role, limit };
}

function tokenErrorResponse(
  errorCode: string,
  resourceMetadataUrl: string,
  corsHeaders: Record<string, string>,
): Response {
  if (errorCode === "kill_switch_active" || errorCode === "unavailable") {
    return jsonResponse(
      {
        error: "service_unavailable",
        error_description: "Pool MCP schedule access is temporarily unavailable.",
      },
      503,
      corsHeaders,
    );
  }
  const description =
    errorCode === "reauthorization_required"
      ? "Membership changed. Reauthorize this connection in Pool."
      : errorCode === "grant_expired"
        ? "Connection expired. Reconnect in Pool."
        : "Connection is no longer active. Reconnect in Pool.";
  return jsonResponse(
    { error: "invalid_token", error_description: description },
    401,
    corsHeaders,
    {
      "WWW-Authenticate": wwwAuthenticate(
        resourceMetadataUrl,
        "invalid_token",
        description,
      ),
    },
  );
}

export async function handleMcpRequest(
  request: Request,
  options: McpRouteOptions,
): Promise<Response> {
  const {
    canonicalResource,
    resourceMetadataUrl,
    appOrigin,
    allowedOrigins,
    provider,
    envKillSwitch,
  } = options;

  // Enforce explicit Origin validation on /mcp (never wildcard CORS).
  const originHeader = request.headers.get("Origin");
  let allowedOrigin: string | null = null;
  if (originHeader !== null) {
    if (originHeader === "null" || !allowedOrigins.has(originHeader)) {
      return jsonResponse(
        {
          error: "forbidden_origin",
          error_description: "Untrusted Origin header.",
        },
        403,
        {},
      );
    }
    allowedOrigin = originHeader;
  }
  const corsHeaders = buildMcpCorsHeaders(allowedOrigin);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (request.method !== "POST" && request.method !== "DELETE") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: {
        ...corsHeaders,
        Allow: "POST, DELETE, OPTIONS",
        "Cache-Control": "private, no-store",
        "Content-Type": "text/plain; charset=utf-8",
      },
    });
  }

  // Validate MCP-Protocol-Version header strictly when present.
  const protocolVersionHeader = request.headers.get("MCP-Protocol-Version");
  if (
    protocolVersionHeader !== null &&
    !(SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(
      protocolVersionHeader.trim(),
    )
  ) {
    return jsonResponse(
      {
        error: "unsupported_protocol_version",
        error_description: `Unsupported MCP-Protocol-Version header. Supported versions: ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")}.`,
      },
      400,
      corsHeaders,
    );
  }

  if (envKillSwitch) {
    return jsonResponse(
      {
        error: "service_unavailable",
        error_description: "Pool MCP schedule access is temporarily disabled.",
      },
      503,
      corsHeaders,
    );
  }

  // Authenticate and validate the bearer token against the backend/DB BEFORE
  // processing ANY protected /mcp request (DELETE, initialize, ping,
  // notifications, tools/list, tools/call).
  const rawToken = parseBearerToken(request);
  if (!rawToken || !HEX_64_PATTERN.test(rawToken)) {
    const status = await provider.runtimeStatus();
    if (!status.ok || status.kill_switch_active) {
      return jsonResponse(
        {
          error: "service_unavailable",
          error_description: "Pool MCP schedule access is temporarily disabled.",
        },
        503,
        corsHeaders,
      );
    }
    return jsonResponse(
      {
        error: "invalid_token",
        error_description: "Authorization required to access Pool schedule.",
      },
      401,
      corsHeaders,
      { "WWW-Authenticate": wwwAuthenticate(resourceMetadataUrl, "invalid_token") },
    );
  }

  const tokenDigest = await sha256Hex(rawToken);
  const validation = await provider.validateToken({
    tokenDigest,
    expectedResource: canonicalResource,
  });
  if (!validation.ok) {
    return tokenErrorResponse(validation.error, resourceMetadataUrl, corsHeaders);
  }

  if (request.method === "DELETE") {
    return new Response(null, {
      status: 204,
      headers: { ...corsHeaders, "Cache-Control": "private, no-store" },
    });
  }

  if (!isJsonContentType(request)) {
    return jsonResponse(
      {
        error: "unsupported_media_type",
        error_description: "Content-Type must be application/json.",
      },
      415,
      corsHeaders,
    );
  }

  if (!acceptsJson(request)) {
    return jsonResponse(
      {
        error: "not_acceptable",
        error_description: "Accept header must allow application/json.",
      },
      406,
      corsHeaders,
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = await request.json();
  } catch {
    return rpcError(null, -32700, "Parse error", corsHeaders, 400);
  }

  if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
    return rpcError(null, -32600, "Invalid Request", corsHeaders, 400);
  }

  const message = parsedBody as Record<string, unknown>;
  const hasId = Object.prototype.hasOwnProperty.call(message, "id");
  if (hasId && !isValidJsonRpcId(message.id)) {
    return rpcError(null, -32600, "Invalid Request: malformed id.", corsHeaders, 400);
  }
  const id: JsonRpcId | null = hasId ? (message.id as JsonRpcId) : null;

  if (
    message.jsonrpc !== "2.0" ||
    typeof message.method !== "string" ||
    message.method.length === 0
  ) {
    return rpcError(id, -32600, "Invalid Request", corsHeaders, 400);
  }

  const hasParams = Object.prototype.hasOwnProperty.call(message, "params");
  if (
    hasParams &&
    (message.params === null ||
      typeof message.params !== "object" ||
      Array.isArray(message.params))
  ) {
    return rpcError(
      id,
      -32600,
      "Invalid Request: params must be an object.",
      corsHeaders,
      400,
    );
  }

  if (hasId && message.method.startsWith("notifications/")) {
    return rpcError(
      id,
      -32600,
      "Invalid Request: notifications must not include an id.",
      corsHeaders,
      400,
    );
  }

  if (!hasId) {
    if (!SUPPORTED_NOTIFICATION_METHODS.has(message.method)) {
      return rpcError(
        null,
        -32600,
        "Invalid Request: request method requires an id.",
        corsHeaders,
        400,
      );
    }
    return new Response(null, {
      status: 202,
      headers: { ...corsHeaders, "Cache-Control": "private, no-store" },
    });
  }

  switch (message.method) {
    case "initialize": {
      const requestedVersion =
        message.params && typeof message.params === "object" && !Array.isArray(message.params)
          ? (message.params as Record<string, unknown>).protocolVersion
          : undefined;
      const negotiated =
        typeof requestedVersion === "string" &&
        (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)
          ? requestedVersion
          : SUPPORTED_PROTOCOL_VERSIONS[0];
      return jsonResponse(
        {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: negotiated,
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
            instructions:
              "Use get_upcoming_schedule to answer when the parent is driving or what upcoming rides their family has joined. For anything needing attention, link the parent to Pool.",
          },
        },
        200,
        corsHeaders,
      );
    }

    case "ping":
      return jsonResponse({ jsonrpc: "2.0", id, result: {} }, 200, corsHeaders);

    case "tools/list":
      return jsonResponse(
        {
          jsonrpc: "2.0",
          id,
          result: { tools: [SCHEDULE_TOOL_DEFINITION] },
        },
        200,
        corsHeaders,
      );

    case "tools/call": {
      const params =
        message.params && typeof message.params === "object" && !Array.isArray(message.params)
          ? (message.params as Record<string, unknown>)
          : {};
      if (params.name !== SCHEDULE_TOOL_NAME) {
        return rpcError(
          id,
          -32602,
          `Unknown tool. Only '${SCHEDULE_TOOL_NAME}' is available.`,
          corsHeaders,
        );
      }

      const parsedArgs = parseToolArguments(params.arguments);
      if (!parsedArgs.ok) {
        return rpcError(id, -32602, parsedArgs.message, corsHeaders);
      }

      const nowIso = (options.now ? options.now() : new Date()).toISOString();
      const result = await provider.getSchedule({
        tokenDigest,
        expectedResource: canonicalResource,
        windowStart: nowIso,
        windowDays: parsedArgs.days,
        role: parsedArgs.role,
        limit: parsedArgs.limit,
      });

      if (!result.ok) {
        if (result.error === "invalid_request") {
          return rpcError(id, -32602, "Invalid schedule request.", corsHeaders);
        }
        return tokenErrorResponse(result.error, resourceMetadataUrl, corsHeaders);
      }

      const payload = sanitizeSchedulePayload(result, appOrigin);
      return jsonResponse(
        {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
            isError: false,
          },
        },
        200,
        corsHeaders,
      );
    }

    default:
      return rpcError(id, -32601, `Method not found: ${message.method}`, corsHeaders);
  }
}
