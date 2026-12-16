import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { registerAuthTestLoader } from "./auth-test-loader.mjs";
import { dispatchRideReminders } from "./dispatch-ride-reminders.mjs";
import {
  deduplicateDueReminders,
  formatPreRideReminder,
  reminderDedupeKey,
} from "../backend/ride-reminders/copy.ts";
import { rideRemindersHandler } from "../backend/ride-reminders/handler.ts";

registerAuthTestLoader();

const {
  buildAppleMapsUrl,
  buildExternalMapsUrl,
  buildGoogleMapsUrl,
} = await import("@/lib/external-maps");

const rideId = "5b32961a-5cd3-4c17-83eb-f44e017f4e7a";
const driverId = "11111111-1111-4111-8111-111111111111";
const parentId = "22222222-2222-4222-8222-222222222222";

test("Maps URL builders create Apple Maps on iOS and Google Maps universal URLs on web and Android", () => {
  const exact = {
    pickup: "123 Cedar Corner Rd, Denver, CO",
    destination: "456 North Fields Way, Denver, CO",
  };

  const iosUrl = new URL(buildExternalMapsUrl(exact, "ios"));
  assert.equal(iosUrl.origin, "https://maps.apple.com");
  assert.equal(iosUrl.searchParams.get("saddr"), exact.pickup);
  assert.equal(iosUrl.searchParams.get("daddr"), exact.destination);
  assert.equal(iosUrl.searchParams.get("dirflg"), "d");
  assert.equal(buildAppleMapsUrl(exact), iosUrl.href);

  for (const platform of ["web", "android"]) {
    const url = new URL(buildExternalMapsUrl(exact, platform));
    assert.equal(url.origin, "https://www.google.com");
    assert.equal(url.pathname, "/maps/dir/");
    assert.equal(url.searchParams.get("api"), "1");
    assert.equal(url.searchParams.get("origin"), exact.pickup);
    assert.equal(url.searchParams.get("destination"), exact.destination);
    assert.equal(url.searchParams.get("travelmode"), "driving");
    assert.equal(buildGoogleMapsUrl(exact), url.href);
  }
});

test("Maps URL builders return null when exact locations are absent or blank and handle partial addresses", () => {
  assert.equal(buildExternalMapsUrl(null, "ios"), null);
  assert.equal(buildExternalMapsUrl(undefined, "web"), null);
  assert.equal(
    buildExternalMapsUrl({ pickup: "   ", destination: "" }, "ios"),
    null,
  );
  assert.equal(
    buildExternalMapsUrl({ pickup: "", destination: "  " }, "web"),
    null,
  );

  const destOnlyIos = new URL(
    buildExternalMapsUrl({ pickup: "  ", destination: "456 North Fields Way" }, "ios"),
  );
  assert.equal(destOnlyIos.searchParams.has("saddr"), false);
  assert.equal(destOnlyIos.searchParams.get("daddr"), "456 North Fields Way");

  const destOnlyWeb = new URL(
    buildExternalMapsUrl({ pickup: null, destination: "456 North Fields Way" }, "web"),
  );
  assert.equal(destOnlyWeb.searchParams.has("origin"), false);
  assert.equal(destOnlyWeb.searchParams.get("destination"), "456 North Fields Way");
});

test("pre-ride reminder copy uses coarse route summaries and calculates countdown from pickup time", () => {
  const driverMessage = formatPreRideReminder({
    ride_id: rideId,
    user_id: driverId,
    reminder_kind: "driver_pre_ride",
    lead_minutes: 30,
    starts_at: "2026-12-15T15:30:00Z",
    claimed_at: "2026-12-15T15:00:00Z",
    timezone: "America/Denver",
    pickup_summary: "Cedar Corner",
    destination_summary: "North Fields",
  });
  assert.equal(
    driverMessage.title,
    "Reminder: driving carpool in 30 min (Cedar Corner → North Fields)",
  );
  assert.equal(driverMessage.url, `/app/rides/${rideId}`);
  assert.equal(
    driverMessage.dedupeKey,
    `${rideId}:${driverId}:driver_pre_ride`,
  );

  const lateDriverMessage = formatPreRideReminder({
    ride_id: rideId,
    user_id: driverId,
    reminder_kind: "driver_pre_ride",
    lead_minutes: 30,
    starts_at: "2026-12-15T15:30:00Z",
    claimed_at: "2026-12-15T15:25:00Z",
    timezone: "America/Denver",
    pickup_summary: "Cedar Corner",
    destination_summary: "North Fields",
  });
  assert.equal(
    lateDriverMessage.title,
    "Reminder: driving carpool in 5 min (Cedar Corner → North Fields)",
  );

  const familyMessage = formatPreRideReminder(
    {
      ride_id: rideId,
      user_id: parentId,
      reminder_kind: "family_pre_ride",
      lead_minutes: 60,
      starts_at: "2026-12-15T15:30:00Z",
      timezone: "America/Denver",
      pickup_summary: "Cedar Corner",
      destination_summary: "North Fields",
    },
    "2026-12-15T15:18:00Z",
  );
  assert.equal(
    familyMessage.title,
    "Reminder: carpool in 12 min (Cedar Corner → North Fields)",
  );
  assert.equal(
    familyMessage.dedupeKey,
    `${rideId}:${parentId}:family_pre_ride`,
  );
});

test("deduplicateDueReminders deduplicates per (ride_id, user_id, reminder_kind)", () => {
  const base = {
    ride_id: rideId,
    user_id: driverId,
    reminder_kind: "driver_pre_ride",
    lead_minutes: 30,
  };
  const sameKeyDuplicate = { ...base, lead_minutes: 15 };
  const differentKind = { ...base, reminder_kind: "family_pre_ride" };
  const differentUser = { ...base, user_id: parentId };
  const differentRide = {
    ...base,
    ride_id: "6b32961a-5cd3-4c17-83eb-f44e017f4e7b",
  };

  assert.equal(reminderDedupeKey(base), reminderDedupeKey(sameKeyDuplicate));
  const result = deduplicateDueReminders([
    base,
    sameKeyDuplicate,
    differentKind,
    differentUser,
    differentRide,
  ]);
  assert.equal(result.length, 4);
  assert.deepEqual(
    result.map((row) => reminderDedupeKey(row)),
    [
      reminderDedupeKey(base),
      reminderDedupeKey(differentKind),
      reminderDedupeKey(differentUser),
      reminderDedupeKey(differentRide),
    ],
  );
});

test("rideRemindersHandler enforces auth, validates inputs, deduplicates, and dispatches privacy-safe payloads", async () => {
  const dueRows = [
    {
      ride_id: rideId,
      user_id: driverId,
      reminder_kind: "driver_pre_ride",
      lead_minutes: 30,
      starts_at: "2026-12-15T15:30:00Z",
      timezone: "America/Denver",
      pickup_summary: "Cedar Corner",
      destination_summary: "North Fields",
    },
    {
      ride_id: rideId,
      user_id: driverId,
      reminder_kind: "driver_pre_ride",
      lead_minutes: 30,
      starts_at: "2026-12-15T15:30:00Z",
      timezone: "America/Denver",
      pickup_summary: "Cedar Corner",
      destination_summary: "North Fields",
    },
    {
      ride_id: rideId,
      user_id: parentId,
      reminder_kind: "family_pre_ride",
      lead_minutes: 60,
      starts_at: "2026-12-15T15:30:00Z",
      timezone: "America/Denver",
      pickup_summary: "Cedar Corner",
      destination_summary: "North Fields",
    },
  ];

  const unconfigured = rideRemindersHandler({
    supabaseUrl: "https://pool-db.example",
    serviceRoleKey: "service-role-secret",
    dispatchSecret: "",
  });
  assert.equal(
    (
      await unconfigured(
        new Request("https://pool-edge.example/ride-reminders", {
          method: "POST",
        }),
      )
    ).status,
    503,
  );

  const unconfiguredCalls = [];
  const unconfiguredDelivery = rideRemindersHandler({
    supabaseUrl: "https://pool-db.example",
    serviceRoleKey: "service-role-secret",
    dispatchSecret: "cron-secret-token",
    async fetcher(input) {
      unconfiguredCalls.push(input);
      return Response.json([]);
    },
  });
  assert.equal(
    (
      await unconfiguredDelivery(
        new Request("https://pool-edge.example/ride-reminders", {
          method: "POST",
          headers: { authorization: "Bearer cron-secret-token" },
        }),
      )
    ).status,
    503,
  );
  assert.equal(unconfiguredCalls.length, 0);

  const calls = [];
  const handler = rideRemindersHandler({
    supabaseUrl: "https://pool-db.example",
    serviceRoleKey: "service-role-secret",
    dispatchSecret: "cron-secret-token",
    webhookUrl: "https://push-gateway.example/send",
    webhookToken: "gateway-token",
    async fetcher(input, init) {
      const url = new URL(input);
      calls.push({ url, init });
      if (url.hostname === "pool-db.example") {
        assert.equal(init.headers.Authorization, "Bearer service-role-secret");
        if (url.pathname === "/rest/v1/rpc/ride_reminders_due") {
          return Response.json(dueRows);
        }
        assert.equal(url.pathname, "/rest/v1/rpc/ride_reminder_delivered");
        return Response.json(true);
      }
      assert.equal(url.hostname, "push-gateway.example");
      assert.equal(init.headers.Authorization, "Bearer gateway-token");
      assert.doesNotMatch(init.body, /service-role-secret/);
      return new Response(null, { status: 202 });
    },
  });

  const makeReq = ({
    method = "POST",
    auth = "Bearer cron-secret-token",
    body = "",
  } = {}) =>
    new Request("https://pool-edge.example/ride-reminders", {
      method,
      headers: {
        ...(auth ? { authorization: auth } : {}),
        "content-type": "application/json",
      },
      body: method === "POST" ? body : undefined,
    });

  assert.equal((await handler(makeReq({ method: "OPTIONS" }))).status, 204);
  assert.equal((await handler(makeReq({ method: "GET" }))).status, 405);
  assert.equal((await handler(makeReq({ auth: "" }))).status, 401);
  assert.equal((await handler(makeReq({ auth: "Bearer wrong" }))).status, 401);
  assert.equal(
    (await handler(makeReq({ body: JSON.stringify({ limit: 0 }) }))).status,
    400,
  );
  assert.equal(
    (await handler(makeReq({ body: JSON.stringify({ now: "not-a-date" }) }))).status,
    400,
  );

  const response = await handler(
    makeReq({
      body: JSON.stringify({
        now: "2026-12-15T15:00:00Z",
        limit: 50,
      }),
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  const data = await response.json();
  assert.equal(data.claimed, 2);
  assert.equal(data.delivered, 2);
  assert.equal(data.failed, 0);
  assert.equal(data.deliveryConfigured, true);
  assert.equal(
    data.messages[0].title,
    "Reminder: driving carpool in 30 min (Cedar Corner → North Fields)",
  );
  assert.equal(
    data.messages[1].title,
    "Reminder: carpool in 30 min (Cedar Corner → North Fields)",
  );
  assert.equal(calls.length, 5);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    p_now: "2026-12-15T15:00:00Z",
    p_limit: 50,
  });
  assert.deepEqual(
    calls
      .filter((c) => c.url.pathname === "/rest/v1/rpc/ride_reminder_delivered")
      .map((c) => JSON.parse(c.init.body)),
    [
      {
        p_ride_id: rideId,
        p_user_id: driverId,
        p_reminder_kind: "driver_pre_ride",
      },
      {
        p_ride_id: rideId,
        p_user_id: parentId,
        p_reminder_kind: "family_pre_ride",
      },
    ],
  );
});

test("rideRemindersHandler releases failed or timed-out deliveries for subsequent retry", async () => {
  const dueRows = [
    {
      ride_id: rideId,
      user_id: driverId,
      reminder_kind: "driver_pre_ride",
      lead_minutes: 30,
      starts_at: "2026-12-15T15:30:00Z",
      timezone: "America/Denver",
      pickup_summary: "Cedar Corner",
      destination_summary: "North Fields",
    },
    {
      ride_id: rideId,
      user_id: parentId,
      reminder_kind: "family_pre_ride",
      lead_minutes: 60,
      starts_at: "2026-12-15T15:30:00Z",
      timezone: "America/Denver",
      pickup_summary: "Cedar Corner",
      destination_summary: "North Fields",
    },
  ];

  const rpcCalls = [];
  const handler = rideRemindersHandler({
    supabaseUrl: "https://pool-db.example",
    serviceRoleKey: "service-role-secret",
    dispatchSecret: "cron-secret-token",
    async fetcher(input, init) {
      const url = new URL(input);
      rpcCalls.push({ pathname: url.pathname, body: JSON.parse(init.body) });
      if (url.pathname === "/rest/v1/rpc/ride_reminders_due") {
        return Response.json(dueRows);
      }
      return Response.json(true);
    },
    async deliver(message) {
      if (message.reminderKind === "driver_pre_ride") {
        return { ok: false, status: 502 };
      }
      throw new Error("timeout");
    },
  });

  const response = await handler(
    new Request("https://pool-edge.example/ride-reminders", {
      method: "POST",
      headers: { authorization: "Bearer cron-secret-token" },
    }),
  );
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.claimed, 2);
  assert.equal(data.delivered, 0);
  assert.equal(data.failed, 2);
  assert.deepEqual(
    rpcCalls
      .filter((c) => c.pathname === "/rest/v1/rpc/ride_reminder_release")
      .map((c) => c.body),
    [
      {
        p_ride_id: rideId,
        p_user_id: driverId,
        p_reminder_kind: "driver_pre_ride",
      },
      {
        p_ride_id: rideId,
        p_user_id: parentId,
        p_reminder_kind: "family_pre_ride",
      },
    ],
  );
  assert.equal(
    rpcCalls.some((c) => c.pathname === "/rest/v1/rpc/ride_reminder_delivered"),
    false,
  );
});

test("dispatchRideReminders invokes the ride-reminders edge function and checks workflow schedule", async () => {
  await assert.rejects(
    dispatchRideReminders({ SUPABASE_URL: "", REMINDER_DISPATCH_SECRET: "s" }),
    /Missing SUPABASE_URL/,
  );
  await assert.rejects(
    dispatchRideReminders({
      SUPABASE_URL: "http://evil.example",
      REMINDER_DISPATCH_SECRET: "s",
    }),
    /Unsupported SUPABASE_URL protocol/,
  );

  let seen;
  const result = await dispatchRideReminders(
    {
      SUPABASE_URL: "https://pool-project.supabase.co/",
      REMINDER_DISPATCH_SECRET: "dispatch-secret",
    },
    async (url, init) => {
      seen = { url, init };
      return Response.json({ claimed: 2, delivered: 2, failed: 0 });
    },
  );
  assert.equal(seen.url, "https://pool-project.supabase.co/functions/v1/ride-reminders");
  assert.equal(seen.init.method, "POST");
  assert.equal(seen.init.headers.Authorization, "Bearer dispatch-secret");
  assert.deepEqual(result, { claimed: 2, delivered: 2, failed: 0 });

  await assert.rejects(
    dispatchRideReminders(
      {
        SUPABASE_URL: "https://pool-project.supabase.co",
        REMINDER_DISPATCH_SECRET: "dispatch-secret",
      },
      async () => Response.json({ claimed: 2, delivered: 1, failed: 1 }),
    ),
    /failed to deliver 1 of 2/,
  );

  const workflow = readFileSync(
    new URL("../.github/workflows/ride-reminders.yml", import.meta.url),
    "utf8",
  );
  assert.match(workflow, /cron:\s*["']\*\/5 \* \* \* \*["']/);
  assert.match(workflow, /node scripts\/dispatch-ride-reminders\.mjs/);
});
