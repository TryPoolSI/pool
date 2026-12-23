import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { mcpScheduleHandler } from "../backend/mcp-schedule/handler.ts";
import { createDenoServeHandler } from "../backend/mcp-schedule/index.ts";
import { createMcpHttpServer, readCliOptions } from "../backend/mcp-schedule/server.ts";
import { createSupabaseMcpProvider } from "../backend/mcp-schedule/supabase-provider.ts";
import {
  SYNTHETIC_CIRCLE_ONE_ID,
  SYNTHETIC_CIRCLE_TWO_ID,
  SYNTHETIC_DEMO_EMAIL,
  SYNTHETIC_DEMO_PASSWORD,
  SYNTHETIC_SENSITIVE_MARKERS,
  createSyntheticMcpProvider,
} from "../backend/mcp-schedule/synthetic.ts";
import {
  ALLOWED_RUNTIME_ENV_KEYS,
  assertPublishableApiKey,
  assertRuntimeCredentialIsolation,
  assertRuntimeDbJwtRole,
  sanitizeSchedulePayload,
} from "../backend/mcp-schedule/types.ts";
import { registerAuthTestLoader } from "./auth-test-loader.mjs";

const execFileAsync = promisify(execFile);
const serverScript = fileURLToPath(
  new URL("../backend/mcp-schedule/server.ts", import.meta.url),
);

const loader = registerAuthTestLoader();
const {
  buildMcpCallbackUrl,
  isValidMcpRedirectUri,
  parseMcpApprovedAuthorization,
  parseMcpAuthRequestToken,
  parseMcpConnectionsOverview,
  parseMcpConsentContext,
  parseMcpDeniedAuthorization,
  parseMcpPendingAuthorization,
} = await import("../src/lib/mcp-connections.ts");
const { protectedReturnPath } = await import("../src/lib/auth/paths.ts");
loader.deregister();

function pkceS256(verifier) {
  return createHash("sha256")
    .update(verifier)
    .digest("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function fakeJwt(role, exp = Math.floor(Date.now() / 1000) + 3600) {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ role, exp })).toString("base64url");
  return `${header}.${payload}.sig`;
}

function extractHidden(html, name) {
  const match = new RegExp(`name="${name}" value="([^"]*)"`).exec(html);
  assert.ok(match, `Missing hidden field ${name}`);
  return match[1];
}

function findRideByStartOffset(rides, baseMs, offsetHours) {
  const target = baseMs + offsetHours * 3600_000;
  return rides.find((r) => Date.parse(r.starts_at) === target);
}

test("full synthetic Streamable HTTP MCP + OAuth 2.1 flow proves discovery, client/audience binding, consent, invariance, hardening, caps, and disconnect", async () => {
  const fixedNowMs = Date.parse("2026-12-21T14:00:00Z");
  const synthetic = createSyntheticMcpProvider({ startTimeMs: fixedNowMs });
  const publicOrigin = "https://mcp.pool.example";
  const canonicalResource = `${publicOrigin}/mcp`;
  const appOrigin = "https://app.pool.example";
  const handler = mcpScheduleHandler({
    mode: "synthetic",
    publicOrigin,
    appOrigin,
    provider: synthetic,
    now: () => new Date(fixedNowMs),
  });

  // 1. Unauthenticated /mcp triggers RFC 9728 discovery challenge with no wildcard CORS.
  const unauth = await handler(
    new Request(canonicalResource, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    }),
  );
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers.get("Access-Control-Allow-Origin"), null);
  assert.match(
    unauth.headers.get("WWW-Authenticate") ?? "",
    /resource_metadata="https:\/\/mcp\.pool\.example\/\.well-known\/oauth-protected-resource"/,
  );

  // Untrusted browser Origin rejected with 403.
  const badOrigin = await handler(
    new Request(canonicalResource, {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
    }),
  );
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.headers.get("Access-Control-Allow-Origin"), null);

  // 2. Discovery metadata (RFC 9728 + RFC 8414, root endpoints, no refresh_token).
  const prm = await (
    await handler(new Request(`${publicOrigin}/.well-known/oauth-protected-resource`))
  ).json();
  assert.equal(prm.resource, canonicalResource);
  assert.deepEqual(prm.authorization_servers, [publicOrigin]);
  assert.deepEqual(prm.scopes_supported, ["schedule:read"]);

  const asMeta = await (
    await handler(new Request(`${publicOrigin}/.well-known/oauth-authorization-server`))
  ).json();
  assert.equal(asMeta.registration_endpoint, `${publicOrigin}/register`);
  assert.equal(asMeta.authorization_endpoint, `${publicOrigin}/authorize`);
  assert.equal(asMeta.token_endpoint, `${publicOrigin}/token`);
  assert.equal(asMeta.revocation_endpoint, `${publicOrigin}/revoke`);
  assert.deepEqual(asMeta.grant_types_supported, ["authorization_code"]);
  assert.deepEqual(asMeta.code_challenge_methods_supported, ["S256"]);
  assert.equal(prm.resource_documentation, `${publicOrigin}/docs`);
  assert.equal(asMeta.service_documentation, `${publicOrigin}/docs`);
  const docsRes = await handler(new Request(asMeta.service_documentation));
  assert.equal(docsRes.status, 200);
  assert.equal(docsRes.headers.get("x-frame-options"), "DENY");
  assert.match(await docsRes.text(), /Pool Read-Only Schedule MCP/);
  assert.equal(
    (await handler(new Request(asMeta.service_documentation, { method: "HEAD" }))).status,
    200,
  );

  // 3. Dynamic Client Registration (rejects non-loopback http://).
  const badDcr = await handler(
    new Request(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Unsafe Client",
        redirect_uris: ["http://evil.example/cb"],
      }),
    }),
  );
  assert.equal(badDcr.status, 400);

  const dcrRes = await handler(
    new Request(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Synthetic Parent Assistant",
        redirect_uris: ["http://127.0.0.1:4321/callback"],
      }),
    }),
  );
  assert.equal(dcrRes.status, 201);
  const client = await dcrRes.json();
  assert.match(client.client_id, /^pool-mcp-[a-f0-9]{32}$/);

  const verifier = "synthetic-verifier-0123456789-abcdefghijklmnopqrstuvwxyz";
  const challenge = pkceS256(verifier);
  const state = "state-abc-123";

  // Unknown client_id, unregistered redirect_uri, missing/mismatched resource rejected on /authorize.
  for (const overrides of [
    { client_id: "unknown-client" },
    { redirect_uri: "https://evil.example/cb" },
    { resource: "" },
    { resource: "https://other.example/mcp" },
  ]) {
    const badAuth = new URL(asMeta.authorization_endpoint);
    badAuth.searchParams.set("response_type", "code");
    badAuth.searchParams.set("client_id", client.client_id);
    badAuth.searchParams.set("redirect_uri", "http://127.0.0.1:4321/callback");
    badAuth.searchParams.set("code_challenge", challenge);
    badAuth.searchParams.set("code_challenge_method", "S256");
    badAuth.searchParams.set("scope", "schedule:read");
    badAuth.searchParams.set("resource", canonicalResource);
    for (const [k, v] of Object.entries(overrides)) {
      if (v) badAuth.searchParams.set(k, v);
      else badAuth.searchParams.delete(k);
    }
    const res = await handler(new Request(badAuth));
    assert.equal(res.status, 400, `Expected 400 for ${JSON.stringify(overrides)}`);
  }

  // 4. Signed-out authorize -> opaque req -> sign-in -> consent -> approval code.
  const authUrl = new URL(asMeta.authorization_endpoint);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", client.client_id);
  authUrl.searchParams.set("redirect_uri", "http://127.0.0.1:4321/callback");
  authUrl.searchParams.set("code_challenge", challenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", "schedule:read");
  authUrl.searchParams.set("resource", canonicalResource);
  authUrl.searchParams.set("state", state);

  const signInPageRes = await handler(new Request(authUrl));
  assert.equal(signInPageRes.status, 200);
  const signInHtml = await signInPageRes.text();
  assert.match(signInHtml, /Sign in to Pool/);
  assert.match(signInHtml, /Registered callback origin:/);
  assert.match(signInHtml, /Pool has not verified this client/);
  assert.doesNotMatch(signInHtml, /Verified callback/);
  assert.match(signInHtml, /Unverified client name/);
  assert.match(signInHtml, /http:\/\/127\.0\.0\.1:4321/);
  assert.ok(signInHtml.includes(client.client_id));
  const reqToken = extractHidden(signInHtml, "req");
  assert.match(reqToken, /^[a-f0-9]{64}$/);
  assert.equal(synthetic.hasRawSecretStored(reqToken), false);

  const signInRes = await handler(
    new Request(asMeta.authorization_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        req: reqToken,
        action: "sign_in",
        email: SYNTHETIC_DEMO_EMAIL,
        password: SYNTHETIC_DEMO_PASSWORD,
      }),
    }),
  );
  assert.equal(signInRes.status, 303);
  const cookie = (signInRes.headers.get("Set-Cookie") ?? "").split(";")[0];
  assert.ok(cookie.startsWith("pool_mcp_syn_session="));

  const consentRes = await handler(
    new Request(signInRes.headers.get("Location"), {
      headers: { Cookie: cookie },
    }),
  );
  assert.equal(consentRes.status, 200);
  const consentHtml = await consentRes.text();
  assert.match(consentHtml, /Registered callback origin:/);
  assert.match(consentHtml, /Pool has not verified this client/);
  assert.doesNotMatch(consentHtml, /Verified callback/);
  assert.match(consentHtml, /Unverified self-reported name/);
  assert.match(consentHtml, /http:\/\/127\.0\.0\.1:4321/);
  assert.ok(consentHtml.includes(client.client_id));
  const csrf = extractHidden(consentHtml, "csrf");
  const familyPeriodId = extractHidden(consentHtml, "family_period_id");
  const bindingMatches = [
    ...consentHtml.matchAll(/name="circle_binding" value="([^"]+)"/g),
  ].map((m) => m[1]);
  assert.equal(bindingMatches.length, 2);

  const approveBody = new URLSearchParams({
    req: reqToken,
    csrf,
    family_period_id: familyPeriodId,
    expires_in_days: "7",
    adult_confirmed: "yes",
    action: "approve",
  });
  for (const b of bindingMatches) approveBody.append("circle_binding", b);

  const approveRes = await handler(
    new Request(asMeta.authorization_endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Cookie: cookie,
      },
      body: approveBody,
    }),
  );
  assert.equal(approveRes.status, 302);
  const callbackUrl = new URL(approveRes.headers.get("Location"));
  assert.equal(callbackUrl.searchParams.get("state"), state);
  const code = callbackUrl.searchParams.get("code");
  assert.match(code ?? "", /^[a-f0-9]{64}$/);
  assert.equal(synthetic.hasRawSecretStored(code), false);

  // 5. Token endpoint rejects refresh_token and missing/wrong resource; accepts valid S256 + canonical resource.
  const refreshDenied = await handler(
    new Request(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: "abc" }),
    }),
  );
  assert.equal(refreshDenied.status, 400);
  assert.equal((await refreshDenied.json()).error, "unsupported_grant_type");

  const wrongResourceToken = await handler(
    new Request(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: client.client_id,
        redirect_uri: "http://127.0.0.1:4321/callback",
        code_verifier: verifier,
        resource: "https://other.example/mcp",
      }),
    }),
  );
  assert.equal(wrongResourceToken.status, 400);
  assert.equal((await wrongResourceToken.json()).error, "invalid_target");

  const tokenRes = await handler(
    new Request(asMeta.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: client.client_id,
        redirect_uri: "http://127.0.0.1:4321/callback",
        code_verifier: verifier,
        resource: canonicalResource,
      }),
    }),
  );
  assert.equal(tokenRes.status, 200);
  const tokens = await tokenRes.json();
  assert.equal(tokens.token_type, "Bearer");
  assert.equal("refresh_token" in tokens, false);
  assert.equal(synthetic.hasRawSecretStored(tokens.access_token), false);

  async function mcpCall(body, extraHeaders = {}, token = tokens.access_token, method = "POST") {
    return handler(
      new Request(canonicalResource, {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
          ...extraHeaders,
        },
        body: method === "POST" ? JSON.stringify(body) : undefined,
      }),
    );
  }

  // 6. Forged 64-hex token must be rejected BEFORE initialize, ping, notifications, tools/list, and DELETE.
  const forgedToken = "f".repeat(64);
  for (const [body, method] of [
    [{ jsonrpc: "2.0", id: 1, method: "initialize" }, "POST"],
    [{ jsonrpc: "2.0", id: 2, method: "ping" }, "POST"],
    [{ jsonrpc: "2.0", method: "notifications/initialized" }, "POST"],
    [{ jsonrpc: "2.0", id: 3, method: "tools/list" }, "POST"],
    [undefined, "DELETE"],
  ]) {
    const res = await mcpCall(body, {}, forgedToken, method);
    assert.equal(res.status, 401);
    assert.match(res.headers.get("WWW-Authenticate") ?? "", /resource_metadata=/);
  }

  // 7. Streamable HTTP hardening: allowed Origin echoed, protocol version, Content-Type, Accept, JSON-RPC IDs.
  const allowedCors = await mcpCall(
    { jsonrpc: "2.0", id: 1, method: "ping" },
    { Origin: publicOrigin },
  );
  assert.equal(allowedCors.status, 200);
  assert.equal(allowedCors.headers.get("Access-Control-Allow-Origin"), publicOrigin);
  assert.equal(allowedCors.headers.get("Vary"), "Origin");

  assert.equal(
    (await mcpCall({ jsonrpc: "2.0", id: 1, method: "ping" }, { "MCP-Protocol-Version": "1999-01-01" })).status,
    400,
  );
  assert.equal(
    (await mcpCall({ jsonrpc: "2.0", id: 1, method: "ping" }, { "Content-Type": "text/plain" })).status,
    415,
  );
  for (const badAccept of [
    "text/html",
    "application/json;q=0,*/*;q=1",
    "application/*;q=0,*/*;q=1",
    "application/json;charset=utf-8;q=0,application/json;q=1",
    "application/json;q=0;charset=utf-8,application/json;q=1",
    'application/json; charset="UTF-8"; q=0, application/json; q=1',
    'application/json;q=0;charset="UTF-8",application/json;q=1',
    "application/json;charset=iso-8859-1;q=1",
    "application/json;q=1;charset=iso-8859-1",
    "application/json;q=1;charset=utf-8;charset=utf-8",
    "application/json;q=1;q=0.5",
  ]) {
    assert.equal(
      (await mcpCall({ jsonrpc: "2.0", id: 1, method: "ping" }, { Accept: badAccept })).status,
      406,
      `Expected 406 for Accept: ${badAccept}`,
    );
  }
  for (const goodAccept of [
    "application/json;q=0.5,*/*;q=0",
    "application/json;charset=utf-8;q=1,application/json;q=0",
    "application/json;q=1;charset=utf-8,application/json;q=0",
    'application/json;q=1;charset="UTF-8"',
    "application/json;charset=iso-8859-1;q=0,application/json;q=1",
    "application/json, text/event-stream",
  ]) {
    assert.equal(
      (await mcpCall({ jsonrpc: "2.0", id: 1, method: "ping" }, { Accept: goodAccept })).status,
      200,
      `Expected 200 for Accept: ${goodAccept}`,
    );
  }
  for (const badId of [null, 1.5, Number.MAX_SAFE_INTEGER + 1, {}, [], true]) {
    const badIdRes = await mcpCall({ jsonrpc: "2.0", id: badId, method: "ping" });
    assert.equal(badIdRes.status, 400, `Expected 400 for id=${JSON.stringify(badId)}`);
    assert.equal((await badIdRes.json()).error.code, -32600);
  }
  for (const badParams of [null, false, 123, "str", []]) {
    const badParamsRes = await mcpCall({
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
      params: badParams,
    });
    assert.equal(badParamsRes.status, 400, `Expected 400 for params=${JSON.stringify(badParams)}`);
    assert.equal((await badParamsRes.json()).error.code, -32600);
  }
  for (const reqMethod of ["initialize", "ping", "tools/list", "tools/call", "unknown/method"]) {
    const missingIdRes = await mcpCall({ jsonrpc: "2.0", method: reqMethod });
    assert.equal(missingIdRes.status, 400, `Expected 400 for ${reqMethod} without id`);
    assert.equal((await missingIdRes.json()).error.code, -32600);
  }
  const notifWithId = await mcpCall({
    jsonrpc: "2.0",
    id: 99,
    method: "notifications/initialized",
  });
  assert.equal(notifWithId.status, 400);
  assert.equal((await notifWithId.json()).error.code, -32600);

  // 8. Initialize, notifications, ping, tools/list (strictly 1 read-only tool).
  const init = await (
    await mcpCall({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    })
  ).json();
  assert.equal(init.result.protocolVersion, "2025-06-18");

  assert.equal(
    (await mcpCall({ jsonrpc: "2.0", method: "notifications/initialized" })).status,
    202,
  );
  assert.equal(
    (await mcpCall({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } })).status,
    202,
  );

  const toolsList = await (
    await mcpCall({ jsonrpc: "2.0", id: 2, method: "tools/list" })
  ).json();
  assert.equal(toolsList.result.tools.length, 1);
  assert.equal(toolsList.result.tools[0].name, "get_upcoming_schedule");
  assert.equal(toolsList.result.tools[0].annotations.readOnlyHint, true);

  const unknownTool = await (
    await mcpCall({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "ride_detail" },
    })
  ).json();
  assert.equal(unknownTool.error.code, -32602);

  // 9. Schedule query: no ride_id, top-level limit, privacy boundary, invariance, caps.
  const callSchedule = async (args = {}) => {
    const res = await mcpCall({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "get_upcoming_schedule", arguments: args },
    });
    assert.equal(res.status, 200);
    return (await res.json()).result.structuredContent;
  };

  const baseline = await callSchedule();
  assert.equal(baseline.window.days, 7);
  assert.equal(baseline.limit, 50);
  assert.equal(baseline.rides.length, 3);
  assert.equal(baseline.attention.pool_url, `${appOrigin}/app/attention`);
  for (const ride of baseline.rides) {
    assert.deepEqual(Object.keys(ride).sort(), [
      "circle_label",
      "direction",
      "ends_at",
      "role",
      "starts_at",
      "status",
      "timezone",
    ]);
  }
  for (const marker of SYNTHETIC_SENSITIVE_MARKERS) {
    assert.ok(!JSON.stringify(baseline).includes(marker), `Leaked marker: ${marker}`);
  }
  assert.ok(!JSON.stringify(baseline).includes("60000000-0000-4000-8000-000000000001"));

  synthetic.startEarlyPickup("60000000-0000-4000-8000-000000000001");
  assert.deepEqual(await callSchedule(), baseline);
  synthetic.completeRideEarly("60000000-0000-4000-8000-000000000001");
  assert.deepEqual(await callSchedule(), baseline);

  synthetic.cancelRide("60000000-0000-4000-8000-000000000002");
  assert.equal(findRideByStartOffset((await callSchedule()).rides, fixedNowMs, 24)?.status, "cancelled");
  synthetic.reassignDriver(
    "60000000-0000-4000-8000-000000000003",
    "10000000-0000-4000-8000-000000000002",
  );
  assert.equal(
    Boolean(findRideByStartOffset((await callSchedule({ role: "driver" })).rides, fixedNowMs, 48)),
    false,
  );
  synthetic.removeCircle(SYNTHETIC_CIRCLE_TWO_ID);
  synthetic.rejoinCircle(SYNTHETIC_CIRCLE_TWO_ID);
  assert.equal(
    Boolean(findRideByStartOffset((await callSchedule()).rides, fixedNowMs, 48)),
    false,
  );
  assert.ok(findRideByStartOffset((await callSchedule()).rides, fixedNowMs, 2));

  const cappedWindow = await callSchedule({ days: 90 });
  assert.equal(cappedWindow.window.days, 30);
  assert.ok(findRideByStartOffset(cappedWindow.rides, fixedNowMs, 240));
  assert.equal(Boolean(findRideByStartOffset(cappedWindow.rides, fixedNowMs, 840)), false);
  assert.equal(SYNTHETIC_CIRCLE_ONE_ID.length, 36);

  synthetic.seedBulkRides(55);
  const smallLimit = await callSchedule({ days: 30, limit: 5 });
  assert.equal(smallLimit.rides.length, 5);
  assert.equal(smallLimit.limit, 5);
  assert.equal(smallLimit.truncated, true);
  const cappedLimit = await callSchedule({ days: 30, limit: 200 });
  assert.equal(cappedLimit.rides.length, 50);
  assert.equal(cappedLimit.limit, 50);
  assert.equal(cappedLimit.truncated, true);

  // DB kill switch returns 503 on /mcp while keeping /revoke operational.
  synthetic.setKillSwitch(true);
  assert.equal(
    (await mcpCall({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "get_upcoming_schedule" } })).status,
    503,
  );
  const revokeRes = await handler(
    new Request(asMeta.revocation_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokens.access_token }),
    }),
  );
  assert.equal(revokeRes.status, 200);
  synthetic.setKillSwitch(false);

  const afterRevoke = await mcpCall({
    jsonrpc: "2.0",
    id: 6,
    method: "tools/call",
    params: { name: "get_upcoming_schedule" },
  });
  assert.equal(afterRevoke.status, 401);
});

test("mounted basePath routes all discovery URLs cleanly and rejects unmounted prefixes", async () => {
  const origin = "https://pool.example";
  const basePath = "/pool-mcp";
  const handler = mcpScheduleHandler({
    mode: "synthetic",
    publicOrigin: origin,
    basePath,
    appOrigin: origin,
  });

  // Wrong prefix must 404 (never silently stripped).
  assert.equal((await handler(new Request(`${origin}/register`, { method: "POST" }))).status, 404);
  assert.equal((await handler(new Request(`${origin}/functions/v1/mcp-schedule/health`))).status, 404);

  const prmRes = await handler(
    new Request(`${origin}/.well-known/oauth-protected-resource${basePath}/mcp`),
  );
  assert.equal(prmRes.status, 200);
  const prm = await prmRes.json();
  assert.equal(prm.resource, `${origin}${basePath}/mcp`);

  const asRes = await handler(
    new Request(`${origin}/.well-known/oauth-authorization-server${basePath}`),
  );
  assert.equal(asRes.status, 200);
  const asMeta = await asRes.json();
  assert.equal(asMeta.registration_endpoint, `${origin}${basePath}/register`);
  assert.equal(asMeta.authorization_endpoint, `${origin}${basePath}/authorize`);
  assert.equal(asMeta.token_endpoint, `${origin}${basePath}/token`);
  assert.equal(asMeta.revocation_endpoint, `${origin}${basePath}/revoke`);
  assert.equal(prm.resource_documentation, `${origin}${basePath}/docs`);
  assert.equal(asMeta.service_documentation, `${origin}${basePath}/docs`);
  assert.equal((await handler(new Request(`${origin}${basePath}/docs`))).status, 200);

  const reg = await handler(
    new Request(asMeta.registration_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Mounted Client",
        redirect_uris: ["http://127.0.0.1:4321/cb"],
      }),
    }),
  );
  assert.equal(reg.status, 201);
  assert.equal((await handler(new Request(`${origin}${basePath}/health`))).status, 200);
  assert.equal(
    (await handler(new Request(prm.resource, { method: "POST" }))).status,
    401,
  );
});

test("env kill switch policy blocks register/authorize/token/mcp without DB hits while keeping revoke and discovery operational", async () => {
  let providerCalls = 0;
  let revokeShouldFail = true;
  const stubProvider = {
    mode: "supabase",
    async runtimeStatus() {
      providerCalls += 1;
      return { ok: true, kill_switch_active: false };
    },
    async registerClient() {
      providerCalls += 1;
      return { ok: false, error: "unavailable" };
    },
    async createAuthRequest() {
      providerCalls += 1;
      return { ok: false, error: "unavailable" };
    },
    async exchangeCode() {
      providerCalls += 1;
      return { ok: false, error: "unavailable" };
    },
    async validateToken() {
      providerCalls += 1;
      return { ok: false, error: "unavailable" };
    },
    async getSchedule() {
      providerCalls += 1;
      return { ok: false, error: "unavailable" };
    },
    async revokeToken() {
      return revokeShouldFail ? { ok: false, error: "unavailable" } : { ok: true };
    },
  };
  const origin = "https://mcp.pool.example";
  const handler = mcpScheduleHandler({
    mode: "supabase",
    publicOrigin: origin,
    killSwitch: true,
    provider: stubProvider,
    env: { MCP_DATA_MODE: "supabase" },
  });

  const health = await handler(new Request(`${origin}/health`));
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), {
    status: "ok",
    mode: "supabase",
    kill_switch_active: true,
    kill_switch_source: "env",
  });
  assert.equal((await handler(new Request(`${origin}/.well-known/oauth-authorization-server`))).status, 200);
  assert.equal((await handler(new Request(`${origin}/register`, { method: "POST" }))).status, 503);
  assert.equal((await handler(new Request(`${origin}/authorize`))).status, 503);
  assert.equal((await handler(new Request(`${origin}/token`, { method: "POST" }))).status, 503);
  assert.equal((await handler(new Request(`${origin}/mcp`, { method: "POST" }))).status, 503);
  assert.equal(providerCalls, 0);

  // /revoke returns 503 on DB failure and 200 when confirmed.
  const revokeFail = await handler(
    new Request(`${origin}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: "a".repeat(64) }),
    }),
  );
  assert.equal(revokeFail.status, 503);
  revokeShouldFail = false;
  const revokeOk = await handler(
    new Request(`${origin}/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: "a".repeat(64) }),
    }),
  );
  assert.equal(revokeOk.status, 200);
});

test("runtime credential isolation rejects privileged env vars, secret keys, expired JWTs, and fails server.ts CLI closed", async () => {
  for (const key of [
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
    "CUSTOM_JWT_SECRET",
    "APP_SIGNING_KEY",
    "JWT_PRIVATE_KEY",
    "SUPABASE_EXTRA_FLAG",
    "PGRST_DB_SCHEMAS",
    "GOTRUE_SITE_URL",
    "PGHOST",
    "POSTGRES_USER",
    "JWT_ISSUER",
    "MCP_EXTRA_FLAG",
  ]) {
    assert.throws(() => assertRuntimeCredentialIsolation({ [key]: "present" }, "supabase"), key);
    assert.throws(() => mcpScheduleHandler({ mode: "supabase", env: { [key]: "present" } }), key);
  }
  assert.throws(() =>
    assertRuntimeCredentialIsolation({ UNEXPECTED_VAR: "sb_secret_leaked_value" }, "supabase"),
  );
  assert.throws(() =>
    assertRuntimeCredentialIsolation(
      { INLINE_KEY: "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----" },
      "supabase",
    ),
  );
  for (const role of ["service_role", "supabase_admin", "postgres"]) {
    assert.throws(() =>
      assertRuntimeCredentialIsolation({ RANDOM_TOKEN: fakeJwt(role) }, "supabase"),
    );
  }
  assert.throws(() =>
    assertRuntimeCredentialIsolation({ DB_CONN: "postgresql://user:pass@host/db" }, "supabase"),
  );
  assert.doesNotThrow(() =>
    assertRuntimeCredentialIsolation({ SUPABASE_PUBLISHABLE_KEY: "sb_publishable_ok" }, "supabase"),
  );
  assert.doesNotThrow(() => {
    const fullAllowlistedEnv = Object.fromEntries(
      ALLOWED_RUNTIME_ENV_KEYS.map((key) => [key, "allowlisted-value"]),
    );
    assertRuntimeCredentialIsolation(fullAllowlistedEnv, "supabase");
  });
  assert.doesNotThrow(() => assertRuntimeCredentialIsolation({}, "supabase"));
  assert.doesNotThrow(() =>
    assertRuntimeCredentialIsolation({ SUPABASE_SERVICE_ROLE_KEY: "ok-in-synthetic" }, "synthetic"),
  );

  // Publishable key format enforcement.
  assert.throws(() => assertPublishableApiKey(""));
  assert.throws(() => assertPublishableApiKey("sb_secret_oops"));
  assert.throws(() => assertPublishableApiKey(fakeJwt("service_role")));
  assert.throws(() => assertPublishableApiKey(fakeJwt("pool_mcp_runtime")));
  assert.throws(() => assertPublishableApiKey("not-a-valid-key"));
  assert.doesNotThrow(() => assertPublishableApiKey("sb_publishable_test_123"));
  assert.doesNotThrow(() => assertPublishableApiKey(fakeJwt("anon")));

  // Runtime DB JWT enforcement (empty, malformed, wrong role, expired, not yet valid).
  const expiredJwt = fakeJwt("pool_mcp_runtime", Math.floor(Date.now() / 1000) - 10);
  assert.throws(() => assertRuntimeDbJwtRole(""));
  assert.throws(() => assertRuntimeDbJwtRole(expiredJwt));
  assert.throws(() => assertRuntimeDbJwtRole(fakeJwt("service_role")));
  assert.throws(() => assertRuntimeDbJwtRole(fakeJwt("anon")));
  assert.throws(() => assertRuntimeDbJwtRole("not-a-jwt"));
  assert.doesNotThrow(() => assertRuntimeDbJwtRole(fakeJwt("pool_mcp_runtime")));

  assert.throws(() =>
    createSupabaseMcpProvider({
      supabaseUrl: "https://pool-db.example",
      publishableKey: "sb_secret_oops",
      runtimeDbJwt: fakeJwt("pool_mcp_runtime"),
    }),
  );
  assert.throws(() =>
    createSupabaseMcpProvider({
      supabaseUrl: "https://pool-db.example",
      publishableKey: "sb_publishable_test",
      runtimeDbJwt: "",
    }),
  );
  assert.throws(() =>
    createSupabaseMcpProvider({
      supabaseUrl: "https://pool-db.example",
      publishableKey: "sb_publishable_test",
      runtimeDbJwt: expiredJwt,
    }),
  );
  assert.throws(() =>
    createSupabaseMcpProvider({
      supabaseUrl: "https://pool-db.example",
      publishableKey: "sb_publishable_test",
      runtimeDbJwt: fakeJwt("service_role"),
    }),
  );

  // Per-request expiry check fails closed without calling fetch.
  let nowMs = Date.parse("2026-12-21T14:00:00Z");
  let fetchCalls = 0;
  const expiringProvider = createSupabaseMcpProvider({
    supabaseUrl: "https://pool-db.example",
    publishableKey: "sb_publishable_test",
    runtimeDbJwt: fakeJwt("pool_mcp_runtime", Math.floor(nowMs / 1000) + 60),
    now: () => new Date(nowMs),
    fetcher: async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ kill_switch_active: false }), { status: 200 });
    },
  });
  assert.deepEqual(await expiringProvider.runtimeStatus(), {
    ok: true,
    kill_switch_active: false,
  });
  assert.equal(fetchCalls, 1);
  nowMs += 61_000;
  assert.deepEqual(await expiringProvider.runtimeStatus(), {
    ok: false,
    error: "unavailable",
  });
  assert.equal(fetchCalls, 1);

  // Actual CLI entrypoint fails closed at startup in supabase mode on a valid non-zero port,
  // and starts/shuts down cleanly with valid allowlisted configuration.
  const allocatePort = () =>
    new Promise((resolvePort, reject) => {
      const probe = createNetServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const address = probe.address();
        probe.close(() => resolvePort(address.port));
      });
    });

  const testPort = await allocatePort();
  const baseCliEnv = {
    PATH: process.env.PATH ?? "",
    HOME: process.env.HOME ?? "",
    MCP_HOST: "127.0.0.1",
    MCP_PORT: String(testPort),
    MCP_DATA_MODE: "supabase",
    SUPABASE_URL: "https://pool-db.example",
    SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
    MCP_RUNTIME_DB_JWT: fakeJwt("pool_mcp_runtime"),
  };
  for (const [override, expectedPattern] of [
    [{ SUPABASE_SECRET_KEYS: "secret" }, /privileged environment variables present:.*SUPABASE_SECRET_KEYS/i],
    [{ SUPABASE_JWT_SECRET: "jwt-secret" }, /privileged environment variables present:.*SUPABASE_JWT_SECRET/i],
    [{ SUPABASE_JWT_SIGNING_KEYS: "keys" }, /privileged environment variables present:.*SUPABASE_JWT_SIGNING_KEYS/i],
    [{ SUPABASE_DB_PASSWORD: "pw" }, /privileged environment variables present:.*SUPABASE_DB_PASSWORD/i],
    [{ JWT_SECRET: "secret" }, /privileged environment variables present:.*JWT_SECRET/i],
    [{ PGRST_JWT_SECRET: "secret" }, /privileged environment variables present:.*PGRST_JWT_SECRET/i],
    [{ GOTRUE_JWT_SECRET: "secret" }, /privileged environment variables present:.*GOTRUE_JWT_SECRET/i],
    [{ SUPABASE_UNEXPECTED: "nope" }, /privileged environment variables present:.*SUPABASE_UNEXPECTED/i],
    [{ MIGRATION_DATABASE_URL: "postgres://u:p@h/db" }, /privileged environment variables present:.*MIGRATION_DATABASE_URL/i],
    [{ SUPABASE_PUBLISHABLE_KEY: "sb_secret_wrong" }, /privileged environment variables present:.*SUPABASE_PUBLISHABLE_KEY \(contains sb_secret_ key material\)/i],
    [{ SUPABASE_PUBLISHABLE_KEY: "not-a-valid-key" }, /SUPABASE_PUBLISHABLE_KEY must match sb_publishable_\*/i],
    [{ MCP_RUNTIME_DB_JWT: "" }, /MCP_RUNTIME_DB_JWT must be a signed JWT for role pool_mcp_runtime/i],
    [{ MCP_RUNTIME_DB_JWT: expiredJwt }, /MCP_RUNTIME_DB_JWT is expired/i],
  ]) {
    await assert.rejects(
      execFileAsync(process.execPath, [serverScript], {
        env: { ...baseCliEnv, ...override },
        timeout: 5000,
      }),
      (err) => {
        assert.notEqual(err.code, 0);
        assert.doesNotMatch(err.stderr ?? "", /Invalid MCP_PORT/i);
        assert.match(err.stderr ?? "", expectedPattern);
        return true;
      },
    );
  }

  // Valid-config control: server.ts starts cleanly, serves 200 on /health, and exits cleanly on SIGTERM.
  const stubServer = createHttpServer((req, res) => {
    if (req.method === "POST" && req.url === "/rest/v1/rpc/mcp_runtime_status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ kill_switch_active: false }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  let controlChild;
  try {
    await new Promise((resolveListen) => stubServer.listen(0, "127.0.0.1", resolveListen));
    const stubPort = stubServer.address().port;
    const controlPort = await allocatePort();
    controlChild = spawn(process.execPath, [serverScript], {
      env: {
        ...baseCliEnv,
        MCP_PORT: String(controlPort),
        SUPABASE_URL: `http://127.0.0.1:${stubPort}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderrBuf = "";
    controlChild.stderr.on("data", (chunk) => {
      stderrBuf += String(chunk);
    });
    const healthUrl = `http://127.0.0.1:${controlPort}/health`;
    let healthRes;
    for (let attempt = 0; attempt < 40; attempt++) {
      if (controlChild.exitCode !== null) {
        throw new Error(`server.ts exited early (${controlChild.exitCode}): ${stderrBuf}`);
      }
      try {
        healthRes = await fetch(healthUrl, { signal: AbortSignal.timeout(1000) });
        if (healthRes.ok) break;
      } catch {
        /* Waiting for server startup. */
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(healthRes?.ok, `Expected 200 from ${healthUrl}, stderr=${stderrBuf}`);
    assert.deepEqual(await healthRes.json(), {
      status: "ok",
      mode: "supabase",
      kill_switch_active: false,
      kill_switch_source: "none",
    });
    const exitResult = await new Promise((resolveExit, rejectExit) => {
      const timer = setTimeout(() => {
        controlChild.kill("SIGKILL");
        rejectExit(new Error("server.ts did not exit on SIGTERM"));
      }, 5000);
      controlChild.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolveExit({ code, signal });
      });
      controlChild.kill("SIGTERM");
    });
    assert.deepEqual(exitResult, { code: 0, signal: null });
  } finally {
    if (controlChild && controlChild.exitCode === null) {
      controlChild.kill("SIGKILL");
    }
    await new Promise((resolveClose) => stubServer.close(() => resolveClose()));
  }
});

test("OAuth /register and /authorize enforce per-IP rate limits and DB capacity caps", async () => {
  let nowMs = Date.parse("2026-12-21T14:00:00Z");
  const synthetic = createSyntheticMcpProvider({
    now: () => new Date(nowMs),
    maxClients: 2,
    maxPendingAuthRequests: 1,
  });
  const origin = "https://mcp.pool.example";
  const handler = mcpScheduleHandler({
    mode: "synthetic",
    publicOrigin: origin,
    provider: synthetic,
    now: () => new Date(nowMs),
    rateLimits: {
      registerMax: 2,
      registerWindowMs: 60_000,
      authorizeMax: 2,
      authorizeWindowMs: 60_000,
    },
  });

  const registerOnce = (ip = "203.0.113.10") =>
    handler(
      new Request(`${origin}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_name: "Rate Probe",
          redirect_uris: ["https://client.example/cb"],
        }),
      }),
      { remoteAddress: ip },
    );

  const reg1 = await registerOnce();
  assert.equal(reg1.status, 201);
  const client1 = await reg1.json();
  assert.equal((await registerOnce()).status, 201);

  const limitedReg = await registerOnce();
  assert.equal(limitedReg.status, 429);
  assert.ok(Number(limitedReg.headers.get("Retry-After")) >= 1);

  // Different IP hits DB capacity cap (maxClients=2) -> 429 with accurate Retry-After (3600s).
  const cappedReg = await registerOnce("203.0.113.11");
  assert.equal(cappedReg.status, 429);
  assert.equal(cappedReg.headers.get("Retry-After"), "3600");

  // Window advances 61s -> /authorize rate limit resets, pending cap enforces accurate Retry-After,
  // and register capacity Retry-After shrinks to match oldest abandonment time.
  nowMs += 61_000;
  const shrunkCapReg = await registerOnce("203.0.113.12");
  assert.equal(shrunkCapReg.status, 429);
  assert.equal(shrunkCapReg.headers.get("Retry-After"), "3539");

  const authUrl = new URL(`${origin}/authorize`);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("client_id", client1.client_id);
  authUrl.searchParams.set("redirect_uri", "https://client.example/cb");
  authUrl.searchParams.set("code_challenge", pkceS256("rate-verifier-".padEnd(48, "x")));
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("scope", "schedule:read");
  authUrl.searchParams.set("resource", `${origin}/mcp`);

  assert.equal((await handler(new Request(authUrl), { remoteAddress: "203.0.113.20" })).status, 200);
  const cappedAuth = await handler(new Request(authUrl), { remoteAddress: "203.0.113.20" });
  assert.equal(cappedAuth.status, 429);
  assert.equal(cappedAuth.headers.get("Retry-After"), "600");
  const limitedAuth = await handler(new Request(authUrl), { remoteAddress: "203.0.113.20" });
  assert.equal(limitedAuth.status, 429);
  assert.ok(Number(limitedAuth.headers.get("Retry-After")) >= 1);

  // Advance past 1-hour abandonment window -> abandoned ungranted client2 is reclaimed automatically.
  nowMs += 3_600_000;
  const recoveredReg = await registerOnce("203.0.113.13");
  assert.equal(recoveredReg.status, 201);

  // Ungranted client with an active unexpired auth request must NOT be reclaimed early.
  const activeAuthSynthetic = createSyntheticMcpProvider({
    now: () => new Date(nowMs),
    maxClients: 1,
    clientAbandonWindowMs: 60_000,
    authRequestTtlMs: 300_000,
  });
  const activeClient = await activeAuthSynthetic.registerClient({
    clientName: "Active Auth Client",
    redirectUris: ["https://active-auth.example/cb"],
  });
  assert.equal(activeClient.ok, true);
  assert.equal(
    (
      await activeAuthSynthetic.createAuthRequest({
        clientId: activeClient.client_id,
        redirectUri: "https://active-auth.example/cb",
        codeChallenge: pkceS256("active-auth-verifier-".padEnd(48, "a")),
        codeChallengeMethod: "S256",
        scope: "schedule:read",
        resource: `${origin}/mcp`,
      })
    ).ok,
    true,
  );
  nowMs += 120_000; // Past abandonment window, but auth request still has 180s left.
  const blockedActive = await activeAuthSynthetic.registerClient({
    clientName: "Blocked By Active Auth",
    redirectUris: ["https://blocked.example/cb"],
  });
  assert.equal(blockedActive.ok, false);
  assert.equal(blockedActive.error, "capacity_exceeded");
  assert.equal(blockedActive.retry_after_seconds, 180);
  nowMs += 181_000; // Auth request expired; reclamation succeeds.
  const reclaimedAfterExpiry = await activeAuthSynthetic.registerClient({
    clientName: "Recovered After Auth Expiry",
    redirectUris: ["https://recovered.example/cb"],
  });
  assert.equal(reclaimedAfterExpiry.ok, true);
});

test("Deno entrypoint validates MCP_DATA_MODE strictly and re-reads live env on every request", async () => {
  const originalDeno = globalThis.Deno;
  const indexUrl = new URL("../backend/mcp-schedule/index.ts", import.meta.url);
  let caseSeq = 0;

  const importWithDenoEnv = async (envRef) => {
    let servedHandler;
    globalThis.Deno = {
      env: { toObject: () => ({ ...envRef }) },
      serve: (fn) => {
        servedHandler = fn;
      },
    };
    caseSeq += 1;
    await import(`${indexUrl.href}?deno_case=${caseSeq}`);
    return servedHandler;
  };

  let stubCalls = 0;
  const stubServer = createHttpServer((req, res) => {
    stubCalls += 1;
    if (req.method === "POST" && req.url === "/rest/v1/rpc/mcp_runtime_status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ kill_switch_active: false }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  try {
    for (const badMode of ["prod", "", "supabse"]) {
      await assert.rejects(
        importWithDenoEnv({ MCP_DATA_MODE: badMode }),
        /Invalid MCP_DATA_MODE/,
      );
    }

    await new Promise((resolveListen) => stubServer.listen(0, "127.0.0.1", resolveListen));
    const stubPort = stubServer.address().port;
    const validJwt = fakeJwt("pool_mcp_runtime");
    const expiredJwt = fakeJwt("pool_mcp_runtime", Math.floor(Date.now() / 1000) - 10);
    const liveEnv = {
      MCP_DATA_MODE: "supabase",
      MCP_PUBLIC_ORIGIN: "https://mcp.pool.example",
      SUPABASE_URL: `http://127.0.0.1:${stubPort}`,
      SUPABASE_PUBLISHABLE_KEY: "sb_publishable_live_test",
      MCP_RUNTIME_DB_JWT: validJwt,
    };

    const servedHandler = await importWithDenoEnv(liveEnv);
    assert.equal(typeof servedHandler, "function");

    const okHealth = await servedHandler(new Request("https://mcp.pool.example/health"));
    assert.equal(okHealth.status, 200);
    assert.deepEqual(await okHealth.json(), {
      status: "ok",
      mode: "supabase",
      kill_switch_active: false,
      kill_switch_source: "none",
    });
    assert.equal(stubCalls, 1);

    // Live kill-switch toggle takes effect immediately without hitting stub backend.
    liveEnv.MCP_KILL_SWITCH = "true";
    const ksHealth = await servedHandler(new Request("https://mcp.pool.example/health"));
    assert.equal(ksHealth.status, 200);
    assert.deepEqual(await ksHealth.json(), {
      status: "ok",
      mode: "supabase",
      kill_switch_active: true,
      kill_switch_source: "env",
    });
    assert.equal(
      (await servedHandler(new Request("https://mcp.pool.example/mcp", { method: "POST" }))).status,
      503,
    );
    assert.equal(stubCalls, 1);
    liveEnv.MCP_KILL_SWITCH = "false";

    // Live invalid publishable key fails closed without calling stub backend.
    liveEnv.SUPABASE_PUBLISHABLE_KEY = "not-a-valid-key";
    assert.equal((await servedHandler(new Request("https://mcp.pool.example/health"))).status, 503);
    assert.equal(stubCalls, 1);
    liveEnv.SUPABASE_PUBLISHABLE_KEY = "sb_publishable_live_test";

    // Live expired runtime JWT fails closed without calling stub backend.
    liveEnv.MCP_RUNTIME_DB_JWT = expiredJwt;
    assert.equal((await servedHandler(new Request("https://mcp.pool.example/health"))).status, 503);
    assert.equal(stubCalls, 1);
    liveEnv.MCP_RUNTIME_DB_JWT = validJwt;

    // Injecting JWT_SECRET after startup is rejected on the very next request.
    liveEnv.JWT_SECRET = "injected-after-startup";
    await assert.rejects(
      () => servedHandler(new Request("https://mcp.pool.example/health")),
      /JWT_SECRET/,
    );
    assert.equal(stubCalls, 1);
    delete liveEnv.JWT_SECRET;

    // Deleting MCP_DATA_MODE after starting in supabase mode fails closed immediately with zero DB calls.
    delete liveEnv.MCP_DATA_MODE;
    await assert.rejects(
      () => servedHandler(new Request("https://mcp.pool.example/health")),
      /MCP_DATA_MODE changed after startup/,
    );
    await assert.rejects(
      () => servedHandler(new Request("https://mcp.pool.example/mcp", { method: "POST" })),
      /MCP_DATA_MODE changed after startup/,
    );
    assert.equal(stubCalls, 1);

    // createDenoServeHandler() also attaches live Deno.env.toObject automatically.
    liveEnv.MCP_DATA_MODE = "supabase";
    const directDenoHandler = createDenoServeHandler();
    const directOk = await directDenoHandler(
      new Request("https://mcp.pool.example/health"),
    );
    assert.equal(directOk.status, 200);
    assert.equal(stubCalls, 2);
    delete liveEnv.MCP_DATA_MODE;
    await assert.rejects(
      () => directDenoHandler(new Request("https://mcp.pool.example/health")),
      /MCP_DATA_MODE changed after startup/,
    );
    assert.equal(stubCalls, 2);
  } finally {
    if (originalDeno === undefined) {
      delete globalThis.Deno;
    } else {
      globalThis.Deno = originalDeno;
    }
    await new Promise((resolveClose) => stubServer.close(() => resolveClose()));
  }
});

test("Node createMcpHttpServer re-evaluates live MCP_KILL_SWITCH, credentials, and MCP_DATA_MODE with zero fetch calls on invalidation", async () => {
  let stubCalls = 0;
  const stubServer = createHttpServer((req, res) => {
    stubCalls += 1;
    if (req.method === "POST" && req.url === "/rest/v1/rpc/mcp_runtime_status") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ kill_switch_active: false }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const validJwt = fakeJwt("pool_mcp_runtime");
  await new Promise((resolveListen) => stubServer.listen(0, "127.0.0.1", resolveListen));
  const stubPort = stubServer.address().port;

  const exerciseServer = async (liveEnv, server) => {
    await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
      const startCalls = stubCalls;
      const okHealth = await fetch(`${baseUrl}/health`);
      assert.equal(okHealth.status, 200);
      assert.deepEqual(await okHealth.json(), {
        status: "ok",
        mode: "supabase",
        kill_switch_active: false,
        kill_switch_source: "none",
      });
      assert.equal(stubCalls, startCalls + 1);

      // Mutation (b): toggling MCP_KILL_SWITCH=true in-process halts traffic with zero fetch calls.
      liveEnv.MCP_KILL_SWITCH = "true";
      const ksHealth = await fetch(`${baseUrl}/health`);
      assert.equal(ksHealth.status, 200);
      assert.deepEqual(await ksHealth.json(), {
        status: "ok",
        mode: "supabase",
        kill_switch_active: true,
        kill_switch_source: "env",
      });
      assert.equal((await fetch(`${baseUrl}/mcp`, { method: "POST" })).status, 503);
      assert.equal((await fetch(`${baseUrl}/register`, { method: "POST" })).status, 503);
      assert.equal(stubCalls, startCalls + 1);
      liveEnv.MCP_KILL_SWITCH = "false";

      // Mutation (c): deleting MCP_RUNTIME_DB_JWT in-process fails closed with zero fetch calls.
      delete liveEnv.MCP_RUNTIME_DB_JWT;
      assert.equal((await fetch(`${baseUrl}/health`)).status, 503);
      assert.equal((await fetch(`${baseUrl}/mcp`, { method: "POST" })).status, 503);
      assert.equal(
        (
          await fetch(`${baseUrl}/revoke`, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ token: "a".repeat(64) }),
          })
        ).status,
        503,
      );
      assert.equal(stubCalls, startCalls + 1);
      liveEnv.MCP_RUNTIME_DB_JWT = validJwt;

      // Deleting SUPABASE_PUBLISHABLE_KEY fails closed with zero fetch calls.
      delete liveEnv.SUPABASE_PUBLISHABLE_KEY;
      assert.equal((await fetch(`${baseUrl}/health`)).status, 503);
      assert.equal(stubCalls, startCalls + 1);
      liveEnv.SUPABASE_PUBLISHABLE_KEY = "sb_publishable_live_node";

      // Deleting MCP_DATA_MODE fails closed with zero fetch calls.
      delete liveEnv.MCP_DATA_MODE;
      assert.equal((await fetch(`${baseUrl}/health`)).status, 500);
      assert.equal(stubCalls, startCalls + 1);
      liveEnv.MCP_DATA_MODE = "supabase";
    } finally {
      await new Promise((resolveClose) => server.close(() => resolveClose()));
    }
  };

  try {
    // Path 1: readCliOptions(liveEnv)
    const liveEnv = {
      MCP_HOST: "127.0.0.1",
      MCP_PORT: "4310",
      MCP_DATA_MODE: "supabase",
      MCP_KILL_SWITCH: "false",
      SUPABASE_URL: `http://127.0.0.1:${stubPort}`,
      SUPABASE_PUBLISHABLE_KEY: "sb_publishable_live_node",
      MCP_RUNTIME_DB_JWT: validJwt,
    };
    const cli = readCliOptions(liveEnv);
    await exerciseServer(liveEnv, createMcpHttpServer(cli.handlerOptions));

    // Explicit killSwitch override still wins over liveEnv.MCP_KILL_SWITCH=false.
    const overrideCalls = stubCalls;
    const overrideServer = createMcpHttpServer({
      ...cli.handlerOptions,
      killSwitch: true,
    });
    await new Promise((resolveListen) =>
      overrideServer.listen(0, "127.0.0.1", resolveListen),
    );
    try {
      const overridePort = overrideServer.address().port;
      const overrideHealth = await fetch(
        `http://127.0.0.1:${overridePort}/health`,
      );
      assert.equal(overrideHealth.status, 200);
      assert.deepEqual(await overrideHealth.json(), {
        status: "ok",
        mode: "supabase",
        kill_switch_active: true,
        kill_switch_source: "env",
      });
      assert.equal(stubCalls, overrideCalls);
    } finally {
      await new Promise((resolveClose) =>
        overrideServer.close(() => resolveClose()),
      );
    }

    // Path 2: createMcpHttpServer() defaulting directly to process.env
    const keys = [
      "MCP_DATA_MODE",
      "MCP_KILL_SWITCH",
      "SUPABASE_URL",
      "SUPABASE_PUBLISHABLE_KEY",
      "MCP_RUNTIME_DB_JWT",
    ];
    const previous = new Map(keys.map((k) => [k, process.env[k]]));
    try {
      process.env.MCP_DATA_MODE = "supabase";
      process.env.MCP_KILL_SWITCH = "false";
      process.env.SUPABASE_URL = `http://127.0.0.1:${stubPort}`;
      process.env.SUPABASE_PUBLISHABLE_KEY = "sb_publishable_live_node";
      process.env.MCP_RUNTIME_DB_JWT = validJwt;
      await exerciseServer(process.env, createMcpHttpServer());
    } finally {
      for (const k of keys) {
        const val = previous.get(k);
        if (val === undefined) delete process.env[k];
        else process.env[k] = val;
      }
    }
  } finally {
    await new Promise((resolveClose) => stubServer.close(() => resolveClose()));
  }
});

test("synthetic auth-request total cap returns exact Retry-After for consumed rows and both-cap intersections", async () => {
  let nowMs = Date.parse("2026-12-21T14:00:00Z");
  const synthetic = createSyntheticMcpProvider({
    now: () => new Date(nowMs),
    maxPendingAuthRequests: 1,
    authRequestTtlMs: 600_000,
  });
  const resource = "https://mcp.pool.example/mcp";
  const client = await synthetic.registerClient({
    clientName: "Total Cap Probe",
    redirectUris: ["https://total-cap.example/cb"],
  });
  assert.equal(client.ok, true);
  const challenge = pkceS256("total-cap-verifier-".padEnd(48, "z"));

  // Fill the total cap (1 * 20 = 20) with consumed requests: oldest expires in 5s.
  for (let i = 0; i < 20; i++) {
    const req = await synthetic.createAuthRequest({
      clientId: client.client_id,
      redirectUri: "https://total-cap.example/cb",
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
      scope: "schedule:read",
      resource,
    });
    assert.equal(req.ok, true);
    const denied = await synthetic.denyAuthorization(req.request_id);
    assert.equal(denied.ok, true);
    if (i === 0) {
      nowMs += 595_000;
    }
  }
  const totalCapBlocked = await synthetic.createAuthRequest({
    clientId: client.client_id,
    redirectUri: "https://total-cap.example/cb",
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
    scope: "schedule:read",
    resource,
  });
  assert.deepEqual(totalCapBlocked, {
    ok: false,
    error: "capacity_exceeded",
    retry_after_seconds: 5,
  });

  // Both-caps-triggered intersection: 1 pending expiring in 120s + 19 consumed expiring in 5s -> 120s.
  let nowBothMs = Date.parse("2026-12-21T15:00:00Z");
  const syntheticBoth = createSyntheticMcpProvider({
    now: () => new Date(nowBothMs),
    maxPendingAuthRequests: 1,
    authRequestTtlMs: 120_000,
  });
  const clientBoth = await syntheticBoth.registerClient({
    clientName: "Both Caps Probe",
    redirectUris: ["https://both-caps.example/cb"],
  });
  assert.equal(clientBoth.ok, true);
  for (let i = 0; i < 19; i++) {
    const req = await syntheticBoth.createAuthRequest({
      clientId: clientBoth.client_id,
      redirectUri: "https://both-caps.example/cb",
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
      scope: "schedule:read",
      resource,
    });
    assert.equal(req.ok, true);
    assert.equal((await syntheticBoth.denyAuthorization(req.request_id)).ok, true);
  }
  nowBothMs += 115_000; // 19 consumed rows now expire in 5s.
  const pendingReq = await syntheticBoth.createAuthRequest({
    clientId: clientBoth.client_id,
    redirectUri: "https://both-caps.example/cb",
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
    scope: "schedule:read",
    resource,
  });
  assert.equal(pendingReq.ok, true); // Pending expires in 120s.
  const bothCapBlocked = await syntheticBoth.createAuthRequest({
    clientId: clientBoth.client_id,
    redirectUri: "https://both-caps.example/cb",
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
    scope: "schedule:read",
    resource,
  });
  assert.deepEqual(bothCapBlocked, {
    ok: false,
    error: "capacity_exceeded",
    retry_after_seconds: 120,
  });
});

test("Deno ServeHandlerInfo remoteAddr isolates rate-limit buckets per client hostname", async () => {
  const origin = "https://mcp.pool.example";
  const denoHandler = createDenoServeHandler({
    mode: "synthetic",
    publicOrigin: origin,
    rateLimits: { registerMax: 1, registerWindowMs: 60_000 },
  });
  const nodeStyleHandler = mcpScheduleHandler({
    mode: "synthetic",
    publicOrigin: origin,
    rateLimits: { registerMax: 1, registerWindowMs: 60_000 },
  });
  const registerReq = () =>
    new Request(`${origin}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Deno IP Probe",
        redirect_uris: ["https://client.example/cb"],
      }),
    });
  const infoA = { remoteAddr: { transport: "tcp", hostname: "198.51.100.1", port: 12345 } };
  const infoB = { remoteAddr: { transport: "tcp", hostname: "198.51.100.2", port: 12346 } };

  for (const fn of [denoHandler, nodeStyleHandler]) {
    assert.equal((await fn(registerReq(), infoA)).status, 201);
    assert.equal((await fn(registerReq(), infoA)).status, 429);
    assert.equal((await fn(registerReq(), infoB)).status, 201);
  }
});

test("whitespace-padded redirect_uri, resource, and client_id are rejected without normalization", async () => {
  const synthetic = createSyntheticMcpProvider();
  const origin = "https://mcp.pool.example";
  const resource = `${origin}/mcp`;
  const redirectUri = "https://client.example/callback";
  const handler = mcpScheduleHandler({
    mode: "synthetic",
    publicOrigin: origin,
    provider: synthetic,
  });

  // /register rejects padded redirect_uri
  assert.equal(
    (
      await handler(
        new Request(`${origin}/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_name: "Whitespace Probe",
            redirect_uris: [` ${redirectUri}`],
          }),
        }),
      )
    ).status,
    400,
  );
  assert.equal(
    (
      await synthetic.registerClient({
        clientName: "Whitespace Probe",
        redirectUris: [`${redirectUri} `],
      })
    ).ok,
    false,
  );

  const dcr = await synthetic.registerClient({
    clientName: "Exact Match Probe",
    redirectUris: [redirectUri],
  });
  assert.equal(dcr.ok, true);
  const verifier = "whitespace-verifier-0123456789-abcdefghijklmnop";
  const challenge = pkceS256(verifier);

  // /authorize rejects padded client_id, redirect_uri, and resource
  for (const overrides of [
    { client_id: ` ${dcr.client_id}` },
    { redirect_uri: `${redirectUri} ` },
    { resource: ` ${resource}` },
    { resource: `${resource} ` },
  ]) {
    const authUrl = new URL(`${origin}/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", dcr.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("scope", "schedule:read");
    authUrl.searchParams.set("resource", resource);
    for (const [k, v] of Object.entries(overrides)) {
      authUrl.searchParams.set(k, v);
    }
    assert.equal(
      (await handler(new Request(authUrl))).status,
      400,
      `Expected /authorize 400 for ${JSON.stringify(overrides)}`,
    );
  }

  // Synthetic provider createAuthRequest rejects padded values directly
  assert.equal(
    (
      await synthetic.createAuthRequest({
        clientId: ` ${dcr.client_id}`,
        redirectUri,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scope: "schedule:read",
        resource,
      })
    ).error,
    "invalid_client",
  );
  assert.equal(
    (
      await synthetic.createAuthRequest({
        clientId: dcr.client_id,
        redirectUri: `${redirectUri} `,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scope: "schedule:read",
        resource,
      })
    ).error,
    "invalid_redirect_uri",
  );
  assert.equal(
    (
      await synthetic.createAuthRequest({
        clientId: dcr.client_id,
        redirectUri,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scope: "schedule:read",
        resource: ` ${resource} `,
      })
    ).error,
    "invalid_target",
  );

  // Mint valid code to test /token, exchangeCode, validateToken, and getSchedule
  const req = await synthetic.createAuthRequest({
    clientId: dcr.client_id,
    redirectUri,
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
    scope: "schedule:read",
    resource,
  });
  assert.equal(req.ok, true);
  const ctx = synthetic.getConsentContext();
  const approved = await synthetic.approveAuthorization({
    requestToken: req.request_id,
    familyPeriodId: ctx.family.family_period_id,
    circleBindings: [
      {
        circle_id: ctx.circles[0].circle_id,
        circle_period_id: ctx.circles[0].circle_period_id,
      },
    ],
    adultConfirmed: true,
  });
  assert.equal(approved.ok, true);

  for (const overrides of [
    { resource: ` ${resource}` },
    { resource: `${resource} ` },
    { redirect_uri: ` ${redirectUri}` },
    { client_id: `${dcr.client_id} ` },
  ]) {
    const res = await handler(
      new Request(`${origin}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: approved.code,
          client_id: dcr.client_id,
          redirect_uri: redirectUri,
          code_verifier: verifier,
          resource,
          ...overrides,
        }),
      }),
    );
    assert.equal(res.status, 400, `Expected /token 400 for ${JSON.stringify(overrides)}`);
  }

  const codeDigest = createHash("sha256").update(approved.code).digest("hex");
  assert.deepEqual(
    await synthetic.exchangeCode({
      codeDigest,
      clientId: dcr.client_id,
      redirectUri: ` ${redirectUri}`,
      codeVerifier: verifier,
      resource,
    }),
    { ok: false, error: "invalid_grant" },
  );
  assert.deepEqual(
    await synthetic.exchangeCode({
      codeDigest,
      clientId: dcr.client_id,
      redirectUri,
      codeVerifier: verifier,
      resource: `${resource} `,
    }),
    { ok: false, error: "invalid_grant" },
  );
  const exchanged = await synthetic.exchangeCode({
    codeDigest,
    clientId: dcr.client_id,
    redirectUri,
    codeVerifier: verifier,
    resource,
  });
  assert.equal(exchanged.ok, true);
  const tokenDigest = createHash("sha256").update(exchanged.access_token).digest("hex");
  assert.deepEqual(
    await synthetic.validateToken({ tokenDigest, expectedResource: ` ${resource}` }),
    { ok: false, error: "invalid_token" },
  );
  assert.deepEqual(
    await synthetic.getSchedule({ tokenDigest, expectedResource: `${resource} ` }),
    { ok: false, error: "invalid_token" },
  );
});

test("createSupabaseMcpProvider distinguishes backend failures (503) from confirmed revocation (200)", async () => {
  const calls = [];
  const runtimeJwt = fakeJwt("pool_mcp_runtime");
  const provider = createSupabaseMcpProvider({
    supabaseUrl: "https://pool-db.example",
    publishableKey: "sb_publishable_test",
    runtimeDbJwt: runtimeJwt,
    fetcher: async (url, init) => {
      calls.push({ url, headers: init.headers });
      if (url.endsWith("mcp_runtime_status")) {
        return new Response(JSON.stringify({ kill_switch_active: false }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  assert.deepEqual(await provider.runtimeStatus(), { ok: true, kill_switch_active: false });
  assert.equal(calls[0].url, "https://pool-db.example/rest/v1/rpc/mcp_runtime_status");
  assert.equal(calls[0].headers.Authorization, `Bearer ${runtimeJwt}`);
  assert.equal(calls[0].headers.apikey, "sb_publishable_test");
  assert.deepEqual(await provider.revokeToken("a".repeat(64)), { ok: true });

  const failing = createSupabaseMcpProvider({
    supabaseUrl: "https://pool-db.example",
    publishableKey: "sb_publishable_test",
    runtimeDbJwt: runtimeJwt,
    fetcher: async () => new Response("error", { status: 503 }),
  });
  assert.deepEqual(await failing.runtimeStatus(), { ok: false, error: "unavailable" });
  assert.deepEqual(await failing.revokeToken("a".repeat(64)), {
    ok: false,
    error: "unavailable",
  });
});

test("synthetic provider uses real wall-clock expiry and consumes codes atomically under concurrency", async () => {
  const synthetic = createSyntheticMcpProvider({
    authRequestTtlMs: 500,
    codeTtlMs: 120,
    tokenTtlMs: 120,
  });
  const resource = "http://127.0.0.1:4310/mcp";
  const client = await synthetic.registerClient({
    clientName: "Concurrency Probe",
    redirectUris: ["http://127.0.0.1:4321/cb"],
  });
  assert.equal(client.ok, true);
  const ctx = synthetic.getConsentContext();
  const verifier = "concurrency-verifier-0123456789-abcdefghijklmnop";
  const challenge = pkceS256(verifier);

  // Concurrent code exchange: exactly one succeeds, the second triggers replay revocation!
  const req1 = await synthetic.createAuthRequest({
    clientId: client.client_id,
    redirectUri: "http://127.0.0.1:4321/cb",
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
    scope: "schedule:read",
    resource,
  });
  const approved1 = await synthetic.approveAuthorization({
    requestToken: req1.request_id,
    familyPeriodId: ctx.family.family_period_id,
    circleBindings: [
      {
        circle_id: ctx.circles[0].circle_id,
        circle_period_id: ctx.circles[0].circle_period_id,
      },
    ],
    adultConfirmed: true,
  });
  const codeDigest1 = createHash("sha256").update(approved1.code).digest("hex");
  const [exA, exB] = await Promise.all([
    synthetic.exchangeCode({
      codeDigest: codeDigest1,
      clientId: client.client_id,
      redirectUri: "http://127.0.0.1:4321/cb",
      codeVerifier: verifier,
      resource,
    }),
    synthetic.exchangeCode({
      codeDigest: codeDigest1,
      clientId: client.client_id,
      redirectUri: "http://127.0.0.1:4321/cb",
      codeVerifier: verifier,
      resource,
    }),
  ]);
  const winners = [exA, exB].filter((r) => r.ok);
  assert.equal(winners.length, 1, "Only one concurrent exchange may succeed");
  const winningTokenDigest = createHash("sha256").update(winners[0].access_token).digest("hex");
  assert.deepEqual(
    await synthetic.validateToken({ tokenDigest: winningTokenDigest, expectedResource: resource }),
    { ok: false, error: "grant_revoked" },
    "Replay must revoke the winning token immediately",
  );

  // Real wall-clock expiry test.
  const req2 = await synthetic.createAuthRequest({
    clientId: client.client_id,
    redirectUri: "http://127.0.0.1:4321/cb",
    codeChallenge: challenge,
    codeChallengeMethod: "S256",
    scope: "schedule:read",
    resource,
  });
  const approved2 = await synthetic.approveAuthorization({
    requestToken: req2.request_id,
    familyPeriodId: ctx.family.family_period_id,
    circleBindings: [
      {
        circle_id: ctx.circles[0].circle_id,
        circle_period_id: ctx.circles[0].circle_period_id,
      },
    ],
    adultConfirmed: true,
  });
  const codeDigest2 = createHash("sha256").update(approved2.code).digest("hex");
  await new Promise((resolveWait) => setTimeout(resolveWait, 160));
  assert.deepEqual(
    await synthetic.exchangeCode({
      codeDigest: codeDigest2,
      clientId: client.client_id,
      redirectUri: "http://127.0.0.1:4321/cb",
      codeVerifier: verifier,
      resource,
    }),
    { ok: false, error: "invalid_grant" },
  );
});

test("sanitizeSchedulePayload strips ride_id and unexpected sensitive keys and caps rides at 50", () => {
  const ride = {
    ride_id: "11111111-1111-4111-8111-111111111111",
    starts_at: "2026-12-22T15:00:00Z",
    ends_at: "2026-12-22T16:00:00Z",
    timezone: "UTC",
    direction: "outbound",
    circle_label: "Circle 1",
    role: "driver",
    status: "confirmed",
    pickup_summary: "MUST NOT APPEAR",
    child_name: "MUST NOT APPEAR",
  };
  const sanitized = sanitizeSchedulePayload(
    {
      ok: true,
      window: {
        start_at: "2026-12-21T14:00:00Z",
        end_at: "2026-12-28T14:00:00Z",
        days: 99,
      },
      role_filter: "all",
      limit: 99,
      rides: Array.from({ length: 55 }, () => ride),
      truncated: false,
    },
    "https://app.pool.example/",
  );
  assert.equal(sanitized.window.days, 30);
  assert.equal(sanitized.limit, 50);
  assert.equal(sanitized.rides.length, 50);
  assert.equal(sanitized.truncated, true);
  assert.ok(!JSON.stringify(sanitized).includes("ride_id"));
  assert.ok(!JSON.stringify(sanitized).includes("MUST NOT APPEAR"));
  assert.equal(sanitized.attention.pool_url, "https://app.pool.example/app/attention");
});

test("client helpers validate opaque 64-hex request IDs, RPC payloads, and protected return paths", () => {
  assert.equal(isValidMcpRedirectUri("https://assistant.example/cb"), true);
  assert.equal(isValidMcpRedirectUri("http://127.0.0.1:4321/cb"), true);
  assert.equal(isValidMcpRedirectUri("http://evil.example/cb"), false);
  assert.equal(isValidMcpRedirectUri("https://assistant.example/cb#frag"), false);

  const req = "a1b2c3d4".repeat(8);
  assert.equal(parseMcpAuthRequestToken(req), req);
  assert.equal(parseMcpAuthRequestToken("bad"), null);
  assert.equal(
    protectedReturnPath("/app/account/connected-agents/authorize", { req, extra: "drop" }),
    `/app/account/connected-agents/authorize?req=${req}`,
  );
  assert.equal(
    protectedReturnPath("/app/account/connected-agents/authorize", { req: "bad!" }),
    "/app/account/connected-agents/authorize",
  );
  assert.equal(
    buildMcpCallbackUrl("http://127.0.0.1:4321/cb", { code: "abc", state: "xyz" }),
    "http://127.0.0.1:4321/cb?code=abc&state=xyz",
  );
  assert.equal(
    parseMcpPendingAuthorization({
      client_id: "pool-mcp-" + "0".repeat(32),
      client_name: "Parent Agent",
      redirect_uri: "http://127.0.0.1:4321/cb",
      scope: "schedule:read",
      resource: "https://mcp.pool.example/mcp",
      state: "xyz",
      expires_at: "2026-12-21T14:10:00Z",
    }).clientName,
    "Parent Agent",
  );
  assert.equal(
    parseMcpDeniedAuthorization({
      denied: true,
      redirect_uri: "http://127.0.0.1:4321/cb",
      state: "xyz",
    }).denied,
    true,
  );
  assert.equal(
    parseMcpConsentContext({
      kill_switch_active: false,
      kill_switch_reason: "",
      eligible: true,
      ineligible_reason: null,
      profile_name: "Pat",
      family: {
        family_id: "11111111-1111-4111-8111-111111111111",
        family_name: "Maple",
        family_period_id: "22222222-2222-4222-8222-222222222222",
        role: "owner",
      },
      circles: [
        {
          circle_id: "33333333-3333-4333-8333-333333333333",
          circle_name: "Soccer",
          circle_period_id: "44444444-4444-4444-8444-444444444444",
        },
      ],
    }).circles.length,
    1,
  );
  assert.equal(
    parseMcpConnectionsOverview({
      kill_switch_active: false,
      kill_switch_reason: "",
      eligible: true,
      ineligible_reason: null,
      history_truncated: true,
      connections: [
        {
          grant_id: "11111111-1111-4111-8111-111111111111",
          client_id: "pool-mcp-" + "1".repeat(32),
          client_name: "Parent Agent",
          redirect_uri: "https://agent.example/cb",
          scope: "schedule:read",
          created_at: "2026-12-21T12:00:00Z",
          expires_at: "2026-12-28T12:00:00Z",
          effective_expires_at: "2026-12-21T13:00:00Z",
          status: "active",
          circles: [],
        },
      ],
      audit_events: [],
    }).connections[0].redirectUri,
    "https://agent.example/cb",
  );
  assert.equal(
    parseMcpApprovedAuthorization({
      grant_id: "11111111-1111-4111-8111-111111111111",
      code: "a".repeat(64),
      redirect_uri: "http://127.0.0.1:4321/cb",
      state: "xyz",
      client_name: "Parent Agent",
      expires_at: "2026-12-28T14:00:00Z",
      code_expires_at: "2026-12-21T14:05:00Z",
      circles: [
        {
          circle_id: "33333333-3333-4333-8333-333333333333",
          circle_label: "Circle 1",
        },
      ],
    }).circles[0].circleLabel,
    "Circle 1",
  );
  assert.throws(() => parseMcpApprovedAuthorization({ code: "short" }));
});

test("live env precedence overrides explicit static provider options and enforces MCP_DATA_MODE for options.env with zero fetches", async () => {
  const validJwt = fakeJwt("pool_mcp_runtime");
  let fetchCalls = 0;
  const fetchedUrls = [];
  const fetcher = async (url) => {
    fetchCalls += 1;
    fetchedUrls.push(String(url));
    return new Response(JSON.stringify({ kill_switch_active: false }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  // Case 1: getEnv + explicit stale supabaseUrl / publishableKey / runtimeDbJwt
  // (for both mcpScheduleHandler and createDenoServeHandler).
  for (const [label, makeHandler] of [
    ["mcpScheduleHandler", mcpScheduleHandler],
    ["createDenoServeHandler", createDenoServeHandler],
  ]) {
    const liveEnv = {
      MCP_DATA_MODE: "supabase",
      SUPABASE_URL: "https://live.pool.example",
      SUPABASE_PUBLISHABLE_KEY: "sb_publishable_live",
      MCP_RUNTIME_DB_JWT: validJwt,
    };
    const handler = makeHandler({
      mode: "supabase",
      publicOrigin: "https://mcp.pool.example",
      supabaseUrl: "https://stale.pool.example",
      publishableKey: "sb_publishable_stale",
      runtimeDbJwt: validJwt,
      getEnv: () => liveEnv,
      fetcher,
    });

    const beforeCalls = fetchCalls;
    const okRes = await handler(new Request("https://mcp.pool.example/health"));
    assert.equal(okRes.status, 200, label);
    assert.equal(fetchCalls, beforeCalls + 1, label);
    assert.ok(fetchedUrls.at(-1).startsWith("https://live.pool.example/"), label);

    for (const key of ["SUPABASE_URL", "SUPABASE_PUBLISHABLE_KEY", "MCP_RUNTIME_DB_JWT"]) {
      const saved = liveEnv[key];
      delete liveEnv[key];
      const callsBeforeDelete = fetchCalls;
      assert.equal(
        (await handler(new Request("https://mcp.pool.example/health"))).status,
        503,
        `${label} /health after deleting ${key}`,
      );
      assert.equal(
        (
          await handler(
            new Request("https://mcp.pool.example/mcp", { method: "POST" }),
          )
        ).status,
        503,
        `${label} /mcp after deleting ${key}`,
      );
      assert.equal(fetchCalls, callsBeforeDelete, `${label} zero fetches after deleting ${key}`);
      liveEnv[key] = saved;
    }
  }

  // Case 2: options.env without getEnv still enforces live MCP_DATA_MODE and live provider values.
  const env = {
    MCP_DATA_MODE: "supabase",
    SUPABASE_URL: "https://live-env.pool.example",
    SUPABASE_PUBLISHABLE_KEY: "sb_publishable_live_env",
    MCP_RUNTIME_DB_JWT: validJwt,
  };
  const envHandler = mcpScheduleHandler({
    mode: "supabase",
    publicOrigin: "https://mcp.pool.example",
    supabaseUrl: "https://stale-env.pool.example",
    env,
    fetcher,
  });
  const callsBeforeEnvOk = fetchCalls;
  assert.equal(
    (await envHandler(new Request("https://mcp.pool.example/health"))).status,
    200,
  );
  assert.equal(fetchCalls, callsBeforeEnvOk + 1);
  assert.ok(fetchedUrls.at(-1).startsWith("https://live-env.pool.example/"));

  delete env.SUPABASE_URL;
  assert.equal(
    (await envHandler(new Request("https://mcp.pool.example/health"))).status,
    503,
  );
  assert.equal(fetchCalls, callsBeforeEnvOk + 1);
  env.SUPABASE_URL = "https://live-env.pool.example";

  delete env.MCP_DATA_MODE;
  await assert.rejects(
    () => envHandler(new Request("https://mcp.pool.example/health")),
    /MCP_DATA_MODE changed after startup/,
  );
  await assert.rejects(
    () => envHandler(new Request("https://mcp.pool.example/mcp", { method: "POST" })),
    /MCP_DATA_MODE changed after startup/,
  );
  assert.equal(fetchCalls, callsBeforeEnvOk + 1);

  // Also verify createMcpHttpServer({ mode: "supabase", env, fetcher }) returns HTTP 500 with zero fetches.
  env.MCP_DATA_MODE = "supabase";
  const httpServer = createMcpHttpServer({
    mode: "supabase",
    env,
    fetcher,
  });
  await new Promise((resolveListen) => httpServer.listen(0, "127.0.0.1", resolveListen));
  try {
    const port = httpServer.address().port;
    const callsBeforeServer = fetchCalls;
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
    assert.equal(fetchCalls, callsBeforeServer + 1);
    delete env.MCP_DATA_MODE;
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 500);
    assert.equal(
      (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST" })).status,
      500,
    );
    assert.equal(fetchCalls, callsBeforeServer + 1);
  } finally {
    await new Promise((resolveClose) => httpServer.close(() => resolveClose()));
  }
});
