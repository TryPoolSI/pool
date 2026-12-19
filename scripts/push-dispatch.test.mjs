import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { test } from "node:test";
import { pushDispatchHandler } from "../backend/push-dispatch/handler.ts";
import { formatPushMessage } from "../backend/push-dispatch/payload.ts";
import {
  isTrustedWebPushEndpoint,
  sendWebPushNotifications,
} from "../backend/push-dispatch/web-push.ts";

const rideId = "5b32961a-5cd3-4c17-83eb-f44e017f4e7a";
const inviteId = "6b32961a-5cd3-4c17-83eb-f44e017f4e7b";
const deviceExpoId = "7b32961a-5cd3-4c17-83eb-f44e017f4e7c";
const deviceWebId = "8b32961a-5cd3-4c17-83eb-f44e017f4e7d";

function b64u(bytes) {
  return btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function makeRequest({
  method = "POST",
  secret = "test-dispatch-secret",
  body,
} = {}) {
  const headers = { "content-type": "application/json" };
  if (secret !== null) headers.authorization = `Bearer ${secret}`;
  return new Request("https://pool-edge.example/push-dispatch", {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

test("formatPushMessage keeps copy coarse and safe-normalizes deep links", () => {
  const action = formatPushMessage({
    device_id: deviceExpoId,
    platform: "ios",
    transport: "expo",
    expo_token: "ExponentPushToken[abc123456]",
    web_endpoint: null,
    web_p256dh: null,
    web_auth: null,
    dedupe_key: "action:ride/1:v1",
    kind: "action",
    topic: "trip_steps",
    payload: {
      key: `ride/${rideId}`,
      ride_id: rideId,
      can_open_ride: true,
      pickup_summary: "Oak Park",
      destination_summary: "North Fields",
      responsibilities: [{ kind: "confirm_handoff", quantity: 1, mode: "on" }],
    },
  });
  assert.equal(action.title, "Confirm handoff");
  assert.equal(action.body, "Oak Park → North Fields");
  assert.equal(action.path, `/app/rides/${rideId}`);

  const privateRelease = formatPushMessage({
    device_id: deviceExpoId,
    platform: "ios",
    transport: "expo",
    expo_token: "ExponentPushToken[abc123456]",
    web_endpoint: null,
    web_p256dh: null,
    web_auth: null,
    dedupe_key: "update:release:v1",
    kind: "update",
    topic: "coverage",
    payload: {
      key: "release",
      ride_id: rideId,
      can_open_ride: false,
      kind: "driver_released",
      pickup_summary: "Library",
      destination_summary: "Practice",
    },
  });
  assert.equal(privateRelease.title, "Someone else took over driving");
  assert.equal(privateRelease.path, "/app/notifications");

  const invite = formatPushMessage({
    device_id: deviceWebId,
    platform: "web",
    transport: "web_push",
    expo_token: null,
    web_endpoint: "https://fcm.googleapis.com/fcm/send/1",
    web_p256dh: "key",
    web_auth: "auth",
    dedupe_key: "action:invitation:v1",
    kind: "action",
    topic: "account_invitations",
    payload: {
      key: `invitation/${inviteId}`,
      invitation_id: inviteId,
      scope_name: "River family",
      responsibilities: [{ kind: "review_invitation", quantity: 1, mode: "on" }],
    },
  });
  assert.equal(invite.title, "Review an invitation");
  assert.equal(invite.body, "River family");
  assert.equal(invite.path, `/app/invitations?invitation=${inviteId}`);
});

test("pushDispatchHandler rejects unconfigured secrets, bad auth, invalid limits, and non-POST", async () => {
  const unconfigured = pushDispatchHandler({
    supabaseUrl: "https://pool-db.example",
    serviceRoleKey: "service-role",
    dispatchSecret: undefined,
  });
  assert.equal((await unconfigured(makeRequest())).status, 503);

  const handler = pushDispatchHandler({
    supabaseUrl: "https://pool-db.example",
    serviceRoleKey: "service-role",
    dispatchSecret: "test-dispatch-secret",
    fetcher: async () => {
      assert.fail("fetcher must not run before auth/validation");
    },
  });
  assert.equal((await handler(makeRequest({ method: "OPTIONS" }))).status, 204);
  assert.equal((await handler(makeRequest({ method: "GET" }))).status, 405);
  assert.equal((await handler(makeRequest({ secret: null }))).status, 401);
  assert.equal((await handler(makeRequest({ secret: "wrong-secret" }))).status, 401);
  assert.equal((await handler(makeRequest({ body: { limit: 0 } }))).status, 400);
  assert.equal((await handler(makeRequest({ body: { limit: 201 } }))).status, 400);
});

test("reminder webhook uses its own claim and only acknowledges a completed batch", async () => {
  const userId = "11111111-1111-4111-8111-111111111111";
  const reminder = { rideId, userId, reminderKind: "driver_pre_ride" };
  const key = `reminder:${rideId}:${userId}:driver_pre_ride`;
  const item = {
    device_id: deviceExpoId, platform: "ios", transport: "expo",
    expo_token: "ExponentPushToken[test123456]", dedupe_key: key,
    kind: "update", topic: "ride_reminders",
    payload: { ride_id: rideId, kind: "driver_pre_ride", minutes: 25,
      pickup_summary: "Library", destination_summary: "Fields" },
  };
  let pending = 1;
  let deliveries = [item];
  let succeeds = true;
  let recorded;
  const handler = pushDispatchHandler({
    supabaseUrl: "https://pool-db.example",
    serviceRoleKey: "service-role-key",
    dispatchSecret: "test-dispatch-secret",
    fetcher: async (input, init) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/claim_reminder_push_deliveries")) {
        assert.deepEqual(JSON.parse(init.body), {
          p_limit: 100, p_ride_id: rideId, p_user_id: userId, p_reminder_kind: "driver_pre_ride",
        });
        return Response.json({ pending, deliveries });
      }
      if (url.pathname.endsWith("/record_push_outcome")) {
        recorded = JSON.parse(init.body).p_outcomes;
        return Response.json(1);
      }
      if (url.hostname === "exp.host") {
        const [message] = JSON.parse(init.body);
        assert.equal(message.title, "You're driving in 25 min");
        assert.equal(message.body, "Library → Fields");
        assert.equal(message.data.path, `/app/rides/${rideId}`);
        return Response.json({ data: [{ status: succeeds ? "ok" : "error" }] });
      }
      assert.fail(`Unexpected URL: ${input}`);
    },
  });

  assert.equal((await handler(makeRequest({ body: { ...reminder, userId: "invalid" } }))).status, 400);
  assert.equal((await handler(makeRequest({ body: reminder }))).status, 200);
  assert.deepEqual(recorded[0].delivered_keys, [key]);
  succeeds = false;
  assert.equal((await handler(makeRequest({ body: reminder }))).status, 503);
  assert.deepEqual(recorded[0].retry_keys, [key]);
  pending = 2;
  succeeds = true;
  assert.equal((await handler(makeRequest({ body: reminder }))).status, 503);
  deliveries = [];
  assert.equal((await handler(makeRequest({ body: reminder }))).status, 503);
  pending = 0;
  assert.equal((await handler(makeRequest({ body: reminder }))).status, 200);
});

test("pushDispatchHandler batches Expo sends, handles DeviceNotRegistered, and skips Web Push without VAPID", async () => {
  const rpcCalls = [];
  const expoCalls = [];
  const claimed = [
    {
      device_id: deviceExpoId,
      platform: "ios",
      transport: "expo",
      expo_token: "ExponentPushToken[valid123456]",
      web_endpoint: null,
      web_p256dh: null,
      web_auth: null,
      dedupe_key: "action:ride/1:v1",
      kind: "action",
      topic: "driving_requests",
      payload: {
        key: `ride/${rideId}`,
        ride_id: rideId,
        can_open_ride: true,
        pickup_summary: "Library",
        destination_summary: "Fields",
        responsibilities: [
          { kind: "reply_to_driver_request", quantity: 1, mode: "on" },
        ],
      },
    },
    {
      device_id: "9b32961a-5cd3-4c17-83eb-f44e017f4e7e",
      platform: "ios",
      transport: "expo",
      expo_token: "ExponentPushToken[stale123456]",
      web_endpoint: null,
      web_p256dh: null,
      web_auth: null,
      dedupe_key: "update:cancel:v1",
      kind: "update",
      topic: "cancellations",
      payload: {
        key: "cancel",
        ride_id: rideId,
        can_open_ride: true,
        kind: "ride_cancelled",
        pickup_summary: "Library",
        destination_summary: "Fields",
      },
    },
    {
      device_id: deviceWebId,
      platform: "web",
      transport: "web_push",
      expo_token: null,
      web_endpoint: "https://fcm.googleapis.com/fcm/send/web1",
      web_p256dh: "p256dh",
      web_auth: "auth",
      dedupe_key: "action:ride/1:v2",
      kind: "action",
      topic: "trip_steps",
      payload: {
        key: `ride/${rideId}`,
        ride_id: rideId,
        can_open_ride: true,
        pickup_summary: "Library",
        destination_summary: "Fields",
        responsibilities: [{ kind: "confirm_pickup", quantity: 1, mode: "on" }],
      },
    },
  ];

  const handler = pushDispatchHandler({
    supabaseUrl: "https://pool-db.example",
    serviceRoleKey: "service-role-key",
    dispatchSecret: "test-dispatch-secret",
    expoAccessToken: "expo-token",
    fetcher: async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "pool-db.example") {
        const body = JSON.parse(init.body);
        rpcCalls.push({ path: url.pathname, body, headers: init.headers });
        if (url.pathname.endsWith("/claim_push_deliveries")) {
          return Response.json(claimed);
        }
        if (url.pathname.endsWith("/record_push_outcome")) {
          return Response.json(2);
        }
        assert.fail(`Unexpected RPC: ${url.pathname}`);
      }
      if (url.hostname === "exp.host") {
        const payload = JSON.parse(init.body);
        expoCalls.push({ payload, headers: init.headers });
        return Response.json({
          data: [
            { status: "ok" },
            { status: "error", details: { error: "DeviceNotRegistered" } },
          ],
        });
      }
      assert.fail(`Unexpected host: ${url.hostname}`);
    },
  });

  const response = await handler(makeRequest({ body: { limit: 50 } }));
  assert.equal(response.status, 200);
  const summary = await response.json();
  assert.deepEqual(summary, {
    claimed: 3,
    delivered: 1,
    invalidTokens: 1,
    transientErrors: 0,
    skipped: 1,
  });
  assert.equal(expoCalls.length, 1);
  assert.equal(expoCalls[0].headers.Authorization, "Bearer expo-token");
  assert.equal(expoCalls[0].payload[0].title, "Reply to a driving request");
  assert.equal(expoCalls[0].payload[1].title, "The ride was cancelled");

  assert.equal(rpcCalls.length, 2);
  assert.equal(rpcCalls[0].path, "/rest/v1/rpc/claim_push_deliveries");
  assert.deepEqual(rpcCalls[0].body, { p_limit: 50 });
  assert.equal(rpcCalls[1].path, "/rest/v1/rpc/record_push_outcome");
  assert.deepEqual(rpcCalls[1].body, {
    p_outcomes: [
      {
        device_id: deviceExpoId,
        status: "delivered",
        delivered_keys: ["action:ride/1:v1"],
        retry_keys: [],
      },
      {
        device_id: "9b32961a-5cd3-4c17-83eb-f44e017f4e7e",
        status: "invalid_token",
        delivered_keys: [],
        retry_keys: [],
      },
    ],
  });
});

test("pushDispatchHandler sends encrypted Web Push with VAPID and reports 410 as invalid_token", async () => {
  const vapidPair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const subscriberPair = await webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const vapidPublic = b64u(await webcrypto.subtle.exportKey("raw", vapidPair.publicKey));
  const vapidPkcs8 = b64u(await webcrypto.subtle.exportKey("pkcs8", vapidPair.privateKey));
  const subscriberPublic = b64u(await webcrypto.subtle.exportKey("raw", subscriberPair.publicKey));
  const authSecret = b64u(webcrypto.getRandomValues(new Uint8Array(16)));

  const webPushRequests = [];
  let recordedOutcomes;

  const handler = pushDispatchHandler({
    supabaseUrl: "https://pool-db.example",
    serviceRoleKey: "service-role-key",
    dispatchSecret: "test-dispatch-secret",
    webPushVapid: {
      subject: "mailto:support@pool.example",
      publicKey: vapidPublic,
      privateKey: vapidPkcs8,
    },
    fetcher: async (input, init) => {
      const url = new URL(input);
      if (url.hostname === "pool-db.example") {
        if (url.pathname.endsWith("/claim_push_deliveries")) {
          return Response.json([
            {
              device_id: deviceWebId,
              platform: "web",
              transport: "web_push",
              expo_token: null,
              web_endpoint: "https://fcm.googleapis.com/fcm/send/gone",
              web_p256dh: subscriberPublic,
              web_auth: authSecret,
              dedupe_key: "action:ride/1:v1",
              kind: "action",
              topic: "trip_steps",
              payload: {
                key: `ride/${rideId}`,
                ride_id: rideId,
                can_open_ride: true,
                pickup_summary: "Home",
                destination_summary: "School",
                responsibilities: [{ kind: "confirm_handoff", quantity: 1, mode: "on" }],
              },
            },
          ]);
        }
        if (url.pathname.endsWith("/record_push_outcome")) {
          recordedOutcomes = JSON.parse(init.body);
          return Response.json(1);
        }
      }
      if (url.hostname === "fcm.googleapis.com") {
        webPushRequests.push({
          headers: init.headers,
          bodySize: init.body.byteLength,
        });
        return new Response(null, { status: 410 });
      }
      assert.fail(`Unexpected URL: ${input}`);
    },
  });

  const response = await handler(makeRequest());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    claimed: 1,
    delivered: 0,
    invalidTokens: 1,
    transientErrors: 0,
    skipped: 0,
  });
  assert.equal(webPushRequests.length, 1);
  assert.match(webPushRequests[0].headers.Authorization, /^vapid t=[^.]+\.[^.]+\.[^,]+, k=/);
  assert.equal(webPushRequests[0].headers["Content-Encoding"], "aes128gcm");
  assert.ok(webPushRequests[0].bodySize > 86);
  assert.deepEqual(recordedOutcomes, {
    p_outcomes: [
      { device_id: deviceWebId, status: "invalid_token", delivered_keys: [], retry_keys: [] },
    ],
  });
});

test("isTrustedWebPushEndpoint only allows browser vendor push services", () => {
  for (const endpoint of [
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/QabcDEF",
    "https://wns2-by3p.notify.windows.com/w/?token=abc",
  ]) {
    assert.equal(isTrustedWebPushEndpoint(endpoint), true, endpoint);
  }
  for (const endpoint of [
    "https://127.0.0.1/internal",
    "https://localhost/internal",
    "https://[::1]/internal",
    "https://169.254.169.254/latest/meta-data",
    "https://push.example/sub/1",
    "http://fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com.evil.example/fcm/send/abc",
    "https://fcm.googleapis.com@127.0.0.1/fcm/send/abc",
    "https://user:pass@fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com:8443/fcm/send/abc",
    "https://FCM.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com",
    "not a url",
  ]) {
    assert.equal(isTrustedWebPushEndpoint(endpoint), false, endpoint);
  }
});

test("sendWebPushNotifications never fetches untrusted endpoints", async () => {
  const vapidPair = await webcrypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const subscriberPair = await webcrypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const outcomes = await sendWebPushNotifications(
    [
      {
        deviceId: deviceWebId,
        dedupeKey: "action:ride/1:v1",
        endpoint: "https://127.0.0.1/internal",
        p256dh: b64u(await webcrypto.subtle.exportKey("raw", subscriberPair.publicKey)),
        auth: b64u(webcrypto.getRandomValues(new Uint8Array(16))),
        message: { title: "t", body: "b", path: "/app/notifications", tag: "t" },
      },
    ],
    {
      vapid: {
        subject: "mailto:support@pool.example",
        publicKey: b64u(await webcrypto.subtle.exportKey("raw", vapidPair.publicKey)),
        privateKey: b64u(await webcrypto.subtle.exportKey("pkcs8", vapidPair.privateKey)),
      },
      fetcher: async () => assert.fail("untrusted endpoint must not be fetched"),
    },
  );
  assert.deepEqual(outcomes, [
    { deviceId: deviceWebId, dedupeKey: "action:ride/1:v1", status: "invalid_token" },
  ]);
});

test("pushDispatchHandler releases transiently failed claims for retry and keeps confirmed sends", async () => {
  const claimed = ["action:ride/1:v1", "update:cancel:v1", "update:cancel:v2"].map(
    (dedupe_key) => ({
      device_id: deviceExpoId,
      platform: "ios",
      transport: "expo",
      expo_token: "ExponentPushToken[valid123456]",
      web_endpoint: null,
      web_p256dh: null,
      web_auth: null,
      dedupe_key,
      kind: dedupe_key.startsWith("action") ? "action" : "update",
      topic: "cancellations",
      payload: {
        key: "cancel",
        ride_id: rideId,
        can_open_ride: true,
        kind: "ride_cancelled",
        pickup_summary: "Library",
        destination_summary: "Fields",
        responsibilities: [{ kind: "confirm_pickup", quantity: 1, mode: "on" }],
      },
    }),
  );
  let recorded;
  const handler = pushDispatchHandler({
    supabaseUrl: "https://pool-db.example",
    serviceRoleKey: "service-role-key",
    dispatchSecret: "test-dispatch-secret",
    fetcher: async (input, init) => {
      const url = new URL(input);
      if (url.pathname.endsWith("/claim_push_deliveries")) return Response.json(claimed);
      if (url.pathname.endsWith("/record_push_outcome")) {
        recorded = JSON.parse(init.body);
        return Response.json(1);
      }
      if (url.hostname === "exp.host") {
        return Response.json({
          data: [
            { status: "ok" },
            { status: "error", details: { error: "MessageRateExceeded" } },
          ],
        });
      }
      assert.fail(`Unexpected URL: ${input}`);
    },
  });

  const response = await handler(makeRequest());
  assert.deepEqual(await response.json(), {
    claimed: 3,
    delivered: 1,
    invalidTokens: 0,
    transientErrors: 2,
    skipped: 0,
  });
  assert.deepEqual(recorded, {
    p_outcomes: [
      {
        device_id: deviceExpoId,
        status: "transient_error",
        delivered_keys: ["action:ride/1:v1"],
        retry_keys: ["update:cancel:v1", "update:cancel:v2"],
      },
    ],
  });
});
