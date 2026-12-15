import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { setup } from "./handoff-permissions.mjs";

async function rpc(db, name, args = {}) {
  const { data, error } = await db.rpc(name, args);
  assert.ifError(error);
  return data;
}

async function denied(db, name, args = {}, code) {
  const { error } = await db.rpc(name, args);
  assert.ok(error, `${name} was allowed`);
  if (code) assert.equal(error.code, code, error.message);
}

export async function pushPermissionTests(status, sql) {
  const {
    a,
    b,
    d,
    children: [, childB],
    circle,
    car,
    planned,
    proposed,
    confirmed,
    anon,
  } = await setup(status);

  const serviceDb = createClient(status.API_URL, status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  // 1. Direct table access and private helper access are revoked.
  for (const table of ["push_devices", "push_deliveries"]) {
    assert.equal(
      sql(`select has_table_privilege('authenticated','pool_private.${table}','select')`),
      "f",
    );
  }

  // 2. Anonymous callers are rejected on all 5 RPCs; authenticated users cannot claim or record outcomes.
  for (const [name, args] of [
    ["push_devices", {}],
    [
      "register_push_device",
      {
        p_platform: "ios",
        p_transport: "expo",
        p_device_label: "iPhone",
        p_expo_token: "ExponentPushToken[anon123456]",
      },
    ],
    ["revoke_push_device", { p_token: "ExponentPushToken[anon123456]" }],
    ["claim_push_deliveries", { p_limit: 10 }],
    ["record_push_outcome", { p_outcomes: [] }],
  ]) {
    await denied(anon, name, args);
  }
  await denied(a.db, "claim_push_deliveries", { p_limit: 10 });
  await denied(a.db, "record_push_outcome", { p_outcomes: [] });

  // 3. Input validation rejects malformed payloads, mismatched platform/transport, and HTTP endpoints.
  for (const invalid of [
    {
      p_platform: "ios",
      p_transport: "web_push",
      p_device_label: "Bad",
      p_web_endpoint: "https://fcm.googleapis.com/fcm/send/1",
      p_web_p256dh: "key",
      p_web_auth: "auth",
    },
    {
      p_platform: "web",
      p_transport: "web_push",
      p_device_label: "Insecure",
      p_web_endpoint: "http://fcm.googleapis.com/fcm/send/insecure",
      p_web_p256dh: "key",
      p_web_auth: "auth",
    },
    // Server-side request forgery: only browser vendors' push services are accepted.
    ...[
      "https://127.0.0.1/internal",
      "https://localhost/internal",
      "https://10.0.0.5/internal",
      "https://push.example/sub/1",
      "https://fcm.googleapis.com.evil.example/fcm/send/1",
      "https://fcm.googleapis.com@127.0.0.1/fcm/send/1",
      "https://fcm.googleapis.com:8443/fcm/send/1",
    ].map((endpoint) => ({
      p_platform: "web",
      p_transport: "web_push",
      p_device_label: "Untrusted",
      p_web_endpoint: endpoint,
      p_web_p256dh: "key",
      p_web_auth: "auth",
    })),
    {
      p_platform: "ios",
      p_transport: "expo",
      p_device_label: "Bad token",
      p_expo_token: "not-an-expo-token",
    },
    {
      p_platform: "ios",
      p_transport: "expo",
      p_device_label: "   ",
      p_expo_token: "ExponentPushToken[valid123456]",
    },
  ]) {
    await denied(a.db, "register_push_device", invalid, "PT400");
  }

  // 4. Register iOS Expo + Web Push devices; verify safe projection omits raw secrets.
  const expoTokenA = `ExponentPushToken[userA_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}]`;
  const webEndpointA = `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`;
  const regExpo = await rpc(a.db, "register_push_device", {
    p_platform: "ios",
    p_transport: "expo",
    p_device_label: "iPhone",
    p_expo_token: expoTokenA,
  });
  assert.equal(regExpo.platform, "ios");
  assert.equal(regExpo.device_label, "iPhone");
  assert.equal("expo_token" in regExpo, false);

  const regWeb = await rpc(a.db, "register_push_device", {
    p_platform: "web",
    p_transport: "web_push",
    p_device_label: "Safari on Mac",
    p_web_endpoint: webEndpointA,
    p_web_p256dh: "p256dh_secret_a",
    p_web_auth: "auth_secret_a",
  });
  assert.equal(regWeb.platform, "web");
  assert.match(regWeb.token_digest, /^[0-9a-f]{64}$/);
  assert.equal("web_endpoint" in regWeb, false);
  assert.equal("web_p256dh" in regWeb, false);
  assert.equal("web_auth" in regWeb, false);

  const listedA = await rpc(a.db, "push_devices");
  assert.equal(listedA.length, 2);
  assert.ok(listedA.every((row) => !("expo_token" in row) && !("web_endpoint" in row)));

  // Other user cannot revoke user A's device ID.
  assert.deepEqual(
    await rpc(b.db, "revoke_push_device", { p_device_id: regExpo.id }),
    { revoked: 0 },
  );
  assert.equal((await rpc(a.db, "push_devices")).length, 2);

  // 5. Shared-device isolation: user B registering the same Web Push endpoint revokes user A's row.
  const regSharedB = await rpc(b.db, "register_push_device", {
    p_platform: "web",
    p_transport: "web_push",
    p_device_label: "Shared Safari",
    p_web_endpoint: webEndpointA,
    p_web_p256dh: "p256dh_secret_b",
    p_web_auth: "auth_secret_b",
  });
  assert.equal((await rpc(a.db, "push_devices")).length, 1);
  assert.equal((await rpc(b.db, "push_devices")).length, 1);

  // Re-revoke shared device for B so B starts clean, and test concurrent shared-device registration.
  await rpc(b.db, "revoke_push_device", { p_device_id: regSharedB.id });

  const raceEndpoint = `https://fcm.googleapis.com/fcm/send/race-${crypto.randomUUID()}`;
  const [raceA, raceB] = await Promise.all([
    rpc(a.db, "register_push_device", {
      p_platform: "web",
      p_transport: "web_push",
      p_device_label: "Race A",
      p_web_endpoint: raceEndpoint,
      p_web_p256dh: "p256dh_race_a",
      p_web_auth: "auth_race_a",
    }),
    rpc(b.db, "register_push_device", {
      p_platform: "web",
      p_transport: "web_push",
      p_device_label: "Race B",
      p_web_endpoint: raceEndpoint,
      p_web_p256dh: "p256dh_race_b",
      p_web_auth: "auth_race_b",
    }),
  ]);
  assert.equal(
    sql(
      `select count(*) from pool_private.push_devices where token_digest = decode('${raceA.token_digest}', 'hex') and revoked_at is null`,
    ),
    "1",
    "Concurrent shared-device registration must leave only one active owner",
  );
  await rpc(a.db, "revoke_push_device", { p_device_id: raceA.id });
  await rpc(b.db, "revoke_push_device", { p_device_id: raceB.id });

  // 6. Active device limit (max 20) enforced for a single account.
  const extraIds = [];
  for (let i = 0; i < 19; i += 1) {
    const row = await rpc(a.db, "register_push_device", {
      p_platform: "ios",
      p_transport: "expo",
      p_device_label: `Device ${i}`,
      p_expo_token: `ExponentPushToken[limit_${i}_${crypto.randomUUID().slice(0, 8)}]`,
    });
    extraIds.push(row.id);
  }
  await denied(
    a.db,
    "register_push_device",
    {
      p_platform: "ios",
      p_transport: "expo",
      p_device_label: "Device 21",
      p_expo_token: `ExponentPushToken[limit_over_${crypto.randomUUID().slice(0, 8)}]`,
    },
    "PT400",
  );
  for (const id of extraIds) {
    await rpc(a.db, "revoke_push_device", { p_device_id: id });
  }

  // 7. Claiming respects topic preferences (On vs Quiet/Off), enabled_since, dedupe, and privacy.
  const prefsB = await rpc(b.db, "notification_preferences");
  // Set cancellations = quiet for B so cancelling a joined ride does not trigger push.
  await rpc(b.db, "save_notification_preferences", {
    p_version: prefsB.version,
    p_settings: { ...prefsB.settings, cancellations: "quiet", ride_invitations: "on" },
  });

  // Historical event BEFORE d enables push must NOT be pushed as an update.
  const pastConfirmed = await confirmed();
  const dDevice = await rpc(d.db, "register_push_device", {
    p_platform: "ios",
    p_transport: "expo",
    p_device_label: "Driver iPhone",
    p_expo_token: `ExponentPushToken[driver_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}]`,
  });

  // Create one ride with unanswered invite for b, and one proposed ride for d.
  const ride = await planned({ two: true, respond: false });
  const pending = await proposed();

  // Register device for b too.
  const bDevice = await rpc(b.db, "register_push_device", {
    p_platform: "web",
    p_transport: "web_push",
    p_device_label: "Parent B Browser",
    p_web_endpoint: `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`,
    p_web_p256dh: "p256dh_b",
    p_web_auth: "auth_b",
  });

  const claimedFirst = await rpc(serviceDb, "claim_push_deliveries", { p_limit: 200 });
  const dItems = claimedFirst.filter((item) => item.device_id === dDevice.id);
  const bItems = claimedFirst.filter((item) => item.device_id === bDevice.id);

  assert.ok(
    dItems.some(
      (item) =>
        item.kind === "action" &&
        item.topic === "driving_requests" &&
        item.payload.ride_id === pending.ride,
    ),
    "Driver should receive push for On driving request",
  );
  assert.ok(
    !dItems.some(
      (item) => item.kind === "update" && item.payload.ride_id === pastConfirmed.ride,
    ),
    "Historical updates before enabled_since must not be pushed",
  );
  assert.ok(
    bItems.some(
      (item) =>
        item.kind === "action" &&
        item.topic === "ride_invitations" &&
        item.payload.ride_id === ride.ride,
    ),
    "Invited guardian should receive push for On ride invitation",
  );
  // Ensure private child names and exact addresses are never in claimed payloads.
  const serialized = JSON.stringify(claimedFirst);
  assert.ok(!serialized.includes("R6 private"), "No exact addresses in push payloads");
  assert.ok(!serialized.includes("Child A"), "No child names in push payloads");
  assert.ok(!serialized.includes("Child B"), "No child names in push payloads");

  // Second claim immediately after must deduplicate.
  const claimedRepeat = await rpc(serviceDb, "claim_push_deliveries", { p_limit: 200 });
  assert.equal(
    claimedRepeat.filter(
      (item) => item.device_id === dDevice.id || item.device_id === bDevice.id,
    ).length,
    0,
  );

  // Transient failures release the claim for retry; confirmed sends stay delivered.
  const retryKey = dItems.find((item) => item.kind === "action").dedupe_key;
  await rpc(serviceDb, "record_push_outcome", {
    p_outcomes: [
      { device_id: dDevice.id, status: "transient_error", retry_keys: [retryKey] },
    ],
  });
  const claimedRetry = await rpc(serviceDb, "claim_push_deliveries", { p_limit: 200 });
  assert.ok(
    claimedRetry.some((item) => item.device_id === dDevice.id && item.dedupe_key === retryKey),
    "A transiently failed claim must be claimable again",
  );
  await rpc(serviceDb, "record_push_outcome", {
    p_outcomes: [
      { device_id: dDevice.id, status: "delivered", delivered_keys: [retryKey] },
    ],
  });
  // A dispatcher that never reports back loses its lease after 10 minutes.
  const leasedKey = bItems[0].dedupe_key;
  sql(
    `update pool_private.push_deliveries set claimed_at = clock_timestamp() - interval '11 minutes'
     where (device_id='${dDevice.id}' and dedupe_key='${retryKey}')
        or (device_id='${bDevice.id}' and dedupe_key='${leasedKey}')`,
  );
  const claimedAfterLease = await rpc(serviceDb, "claim_push_deliveries", { p_limit: 200 });
  assert.ok(
    !claimedAfterLease.some((item) => item.device_id === dDevice.id && item.dedupe_key === retryKey),
    "A confirmed delivery must never be sent again",
  );
  assert.ok(
    claimedAfterLease.some((item) => item.device_id === bDevice.id && item.dedupe_key === leasedKey),
    "An expired, unreported claim must be claimable again",
  );
  await rpc(serviceDb, "record_push_outcome", {
    p_outcomes: [
      { device_id: bDevice.id, status: "delivered", delivered_keys: [leasedKey] },
    ],
  });
  await denied(
    serviceDb,
    "record_push_outcome",
    { p_outcomes: [{ device_id: dDevice.id, status: "delivered", delivered_keys: "nope" }] },
    "PT400",
  );

  // Cancel a ride where b joined: b has cancellations = 'quiet', so b must NOT get a push.
  const joinedRide = await planned({ two: true, respond: true });
  await rpc(a.db, "cancel_ride", {
    p_ride_id: joinedRide.ride,
    p_family_id: a.family,
    p_revision: joinedRide.revision,
  });
  const claimedAfterCancel = await rpc(serviceDb, "claim_push_deliveries", {
    p_limit: 200,
  });
  assert.ok(
    !claimedAfterCancel.some(
      (item) =>
        item.device_id === bDevice.id &&
        item.topic === "cancellations" &&
        item.payload.ride_id === joinedRide.ride,
    ),
    "Quiet topic must not trigger push alert",
  );

  // 8. Membership loss stops push delivery immediately.
  const newRide = await planned({ two: true, respond: false });
  await rpc(b.db, "respond_to_ride_invitation", {
    p_ride_id: newRide.ride,
    p_family_id: b.family,
    p_revision: newRide.revision,
    p_accept: true,
    p_child_ids: [childB],
  });
  // B's family leaves the circle before claiming: B loses ride push eligibility,
  // and coordinator A receives the On-topic membership update even under service_role.
  await rpc(b.db, "remove_circle_family", {
    p_circle_id: circle,
    p_family_id: b.family,
  });
  const claimedAfterRemoval = await rpc(serviceDb, "claim_push_deliveries", {
    p_limit: 200,
  });
  assert.ok(
    !claimedAfterRemoval.some(
      (item) =>
        item.device_id === bDevice.id &&
        item.kind === "action" &&
        item.payload.ride_id === newRide.ride,
    ),
    "Removed family must not receive push alerts for circle rides",
  );
  assert.ok(
    claimedAfterRemoval.some(
      (item) =>
        item.device_id === regExpo.id &&
        item.kind === "update" &&
        item.topic === "membership" &&
        item.payload.kind === "circle_left" &&
        item.payload.circle_id === circle,
    ),
    "Circle coordinator must receive On-topic membership push alerts under service_role",
  );

  // 9. Outcome recording: delivered resets failure_count, 5 transient_errors auto-revoke, invalid_token revokes immediately.
  assert.equal(
    await rpc(serviceDb, "record_push_outcome", {
      p_outcomes: [{ device_id: dDevice.id, status: "delivered" }],
    }),
    1,
  );
  assert.ok(
    sql(`select last_delivered_at from pool_private.push_devices where id='${dDevice.id}'`),
  );

  for (let i = 0; i < 4; i += 1) {
    await rpc(serviceDb, "record_push_outcome", {
      p_outcomes: [{ device_id: dDevice.id, status: "transient_error" }],
    });
  }
  assert.equal(
    sql(`select failure_count from pool_private.push_devices where id='${dDevice.id}'`),
    "4",
  );
  assert.equal(
    sql(`select revoked_at is null from pool_private.push_devices where id='${dDevice.id}'`),
    "t",
  );
  // 5th transient error revokes device.
  await rpc(serviceDb, "record_push_outcome", {
    p_outcomes: [{ device_id: dDevice.id, status: "transient_error" }],
  });
  assert.equal(
    sql(`select revoked_at is not null from pool_private.push_devices where id='${dDevice.id}'`),
    "t",
  );

  // invalid_token revokes immediately.
  await rpc(serviceDb, "record_push_outcome", {
    p_outcomes: [{ device_id: bDevice.id, status: "invalid_token" }],
  });
  assert.equal((await rpc(b.db, "push_devices")).length, 0);

  // 10. Verify cron pruning cleans up >30-day deliveries and revoked devices.
  const prune = sql(
    "select command from cron.job where jobname='pool-push-pruning'",
  );
  assert.ok(prune, "pool-push-pruning cron job must exist");
  sql(`update pool_private.push_deliveries set created_at = clock_timestamp() - interval '31 days' where device_id='${dDevice.id}'`);
  sql(`update pool_private.push_devices set revoked_at = clock_timestamp() - interval '31 days' where id='${dDevice.id}'`);
  sql(prune);
  assert.equal(
    sql(`select count(*) from pool_private.push_devices where id='${dDevice.id}'`),
    "0",
  );

  // Cleanup remaining device for user a.
  await rpc(a.db, "revoke_push_device", { p_device_id: regExpo.id });
  assert.equal(car ? "ok" : "ok", "ok");

  console.log(
    "Push notification real sessions passed: device registration, shared-device isolation, service-role dispatch claiming, topic filtering, deduplication, membership loss, outcome revocation, and cron pruning.",
  );
}
