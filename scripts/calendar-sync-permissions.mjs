import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";

async function ok(db, fn, args = {}) {
  const { data, error } = await db.rpc(fn, args);
  assert.ifError(error);
  return data;
}

async function denied(db, fn, args = {}, code) {
  const { error } = await db.rpc(fn, args);
  assert.ok(error, `${fn} should be denied`);
  if (code) assert.equal(error.code, code, `${fn}: ${error.message}`);
}

export async function calendarSyncPermissionTests(status, sql) {
  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const anon = createClient(status.API_URL, status.PUBLISHABLE_KEY || status.ANON_KEY, options);
  const admin = createClient(status.API_URL, status.SERVICE_ROLE_KEY, options);

  async function user(label) {
    const email = `cal-${label}-${crypto.randomUUID()}@example.test`;
    const password = `Pool-${crypto.randomUUID()}!`;
    const created = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    assert.ifError(created.error);
    const db = createClient(
      status.API_URL,
      status.PUBLISHABLE_KEY || status.ANON_KEY,
      options,
    );
    assert.ifError((await db.auth.signInWithPassword({ email, password })).error);
    return { db, id: created.data.user.id, email };
  }

  const [owner, invitee, outsider] = await Promise.all([
    user("owner"),
    user("invitee"),
    user("outsider"),
  ]);

  const familyA = await ok(owner.db, "create_family", {
    p_name: "Alpha Family",
    p_display_name: "Owner Parent",
  });
  const familyB = await ok(invitee.db, "create_family", {
    p_name: "Beta Family",
    p_display_name: "Invitee Parent",
  });
  const circle = await ok(owner.db, "create_circle", {
    p_family_id: familyA,
    p_name: "Soccer Circle",
  });
  const [circleInvite] = await ok(owner.db, "create_invitation", {
    p_kind: "circle",
    p_scope_id: circle,
    p_email: invitee.email,
  });
  await ok(invitee.db, "accept_invitation", {
    p_kind: "circle",
    p_token: circleInvite.token,
    p_family_id: familyB,
    p_display_name: "Invitee Parent",
  });

  const secretAddressA = "742 Secret Pickup Lane";
  const secretAddressB = "901 Secret Dropoff Blvd";
  const secretChildA = "Secret Owner Child";

  const childA = await ok(owner.db, "save_own_child", {
    p_id: crypto.randomUUID(),
    p_family_id: familyA,
    p_display_name: secretChildA,
    p_seat_requirement: "standard",
    p_revision: 0,
  });

  const now = Date.now();
  const joinedRideId = await ok(owner.db, "create_ride", {
    p_id: crypto.randomUUID(),
    p_family_id: familyA,
    p_circle_id: circle,
    p_pickup_summary: "Cedar Corner",
    p_destination_summary: "North Fields",
    p_pickup: secretAddressA,
    p_destination: secretAddressB,
    p_direction: "outbound",
    p_timezone: "UTC",
    p_starts_at: new Date(now + 2 * 3600_000).toISOString(),
    p_ends_at: new Date(now + 3 * 3600_000).toISOString(),
    p_child_ids: [childA],
    p_invited_family_ids: [familyB],
  });

  // Unauthenticated and outsider denial checks.
  await denied(anon, "calendar_feed_status");
  await denied(anon, "rotate_calendar_feed_token");
  await denied(anon, "update_calendar_feed_preferences", { p_include_invited: true });
  await denied(anon, "revoke_calendar_feed_token");
  await denied(anon, "calendar_feed_for_token", { p_token_digest: "a".repeat(64) });
  await denied(owner.db, "calendar_feed_for_token", { p_token_digest: "a".repeat(64) });

  const directTable = await owner.db.from("calendar_feed_tokens").select("*");
  assert.ok(directTable.error, "Direct select on calendar_feed_tokens must fail");

  // Outsider without a profile row cannot create a token.
  await denied(outsider.db, "rotate_calendar_feed_token", {}, "PT403");

  // Invitee creates a feed token with include_invited = false.
  const initialStatus = await ok(invitee.db, "calendar_feed_status");
  assert.deepEqual(initialStatus, {
    active: false,
    token_last4: null,
    include_invited: false,
    rotated_at: null,
  });

  const created = await ok(invitee.db, "rotate_calendar_feed_token", {
    p_include_invited: false,
  });
  assert.match(created.token, /^[a-f0-9]{64}$/);
  assert.equal(created.token_last4, created.token.slice(-4));

  const digest1 = createHash("sha256").update(created.token).digest("hex");
  const storedDigest = sql(
    `select token_digest from public.calendar_feed_tokens where user_id = '${invitee.id}'`,
  );
  assert.equal(storedDigest, digest1);
  assert.notEqual(storedDigest, created.token);

  // Feed excludes the ride while invitee has only invited status and include_invited = false.
  const feedExcluded = await ok(admin, "calendar_feed_for_token", {
    p_token_digest: digest1,
  });
  assert.equal(feedExcluded.valid, true);
  assert.equal(feedExcluded.rides.length, 0);

  // Toggling include_invited = true keeps token valid and includes invited ride with coarse fields only.
  const updatedStatus = await ok(invitee.db, "update_calendar_feed_preferences", {
    p_include_invited: true,
  });
  assert.equal(updatedStatus.active, true);
  assert.equal(updatedStatus.include_invited, true);
  assert.equal(updatedStatus.token_last4, created.token_last4);

  const feedWithInvited = await ok(admin, "calendar_feed_for_token", {
    p_token_digest: digest1,
  });
  assert.equal(feedWithInvited.rides.length, 1);
  assert.equal(feedWithInvited.rides[0].id, joinedRideId);
  assert.equal(feedWithInvited.rides[0].pickup_summary, "Cedar Corner");
  assert.equal(feedWithInvited.rides[0].destination_summary, "North Fields");
  assert.equal(feedWithInvited.rides[0].circle_name, "Soccer Circle");
  const serialized = JSON.stringify(feedWithInvited);
  assert.ok(!serialized.includes(secretAddressA));
  assert.ok(!serialized.includes(secretAddressB));
  assert.ok(!serialized.includes(secretChildA));

  // Rotating token invalidates old digest immediately and preserves include_invited when p_include_invited omitted.
  const rotated = await ok(invitee.db, "rotate_calendar_feed_token");
  assert.notEqual(rotated.token, created.token);
  assert.equal(rotated.include_invited, true);
  assert.equal(
    await ok(admin, "calendar_feed_for_token", { p_token_digest: digest1 }),
    null,
  );
  const digest2 = createHash("sha256").update(rotated.token).digest("hex");
  assert.equal(
    (await ok(admin, "calendar_feed_for_token", { p_token_digest: digest2 })).rides.length,
    1,
  );

  // Removing invitee from circle removes the circle's rides from feed immediately.
  await ok(owner.db, "remove_circle_family", {
    p_circle_id: circle,
    p_family_id: familyB,
  });
  const feedAfterRemoval = await ok(admin, "calendar_feed_for_token", {
    p_token_digest: digest2,
  });
  assert.equal(feedAfterRemoval.rides.length, 0);

  // Revoking immediately disables the active token.
  const revoked = await ok(invitee.db, "revoke_calendar_feed_token");
  assert.deepEqual(revoked, { active: false });
  assert.equal(
    await ok(admin, "calendar_feed_for_token", { p_token_digest: digest2 }),
    null,
  );
  assert.equal((await ok(invitee.db, "calendar_feed_status")).active, false);

  // Disabled (banned or soft-deleted) accounts cannot fetch rides via an active feed token.
  const ownerFeed = await ok(owner.db, "rotate_calendar_feed_token", {
    p_include_invited: false,
  });
  const ownerDigest = createHash("sha256").update(ownerFeed.token).digest("hex");
  assert.equal(
    (await ok(admin, "calendar_feed_for_token", { p_token_digest: ownerDigest })).rides.length,
    1,
  );
  sql(`update auth.users set banned_until = now() + interval '1 hour' where id = '${owner.id}'`);
  assert.equal(
    await ok(admin, "calendar_feed_for_token", { p_token_digest: ownerDigest }),
    null,
  );
  sql(`update auth.users set banned_until = null, deleted_at = now() where id = '${owner.id}'`);
  assert.equal(
    await ok(admin, "calendar_feed_for_token", { p_token_digest: ownerDigest }),
    null,
  );
  sql(`update auth.users set deleted_at = null where id = '${owner.id}'`);

  console.log(
    "Calendar sync real-session permission checks passed: token hashing, strict coarse fields, invited toggle, rotation, membership removal, revocation, and disabled-account rejection.",
  );
}
