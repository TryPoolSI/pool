import assert from "node:assert/strict";
import { setup } from "./handoff-permissions.mjs";

async function rpc(actor, name, args) {
  const { data, error } = await actor.db.rpc(name, args);
  assert.equal(error, null, `${name}: ${error?.message ?? ""}`);
  return data;
}

async function denied(actor, name, args, code) {
  const { error } = await actor.db.rpc(name, args);
  assert.ok(error, `${name} must deny`);
  if (code) assert.equal(error.code, code, `${name}: ${error.message}`);
}

export async function rideCheckinPermissionTests(status, sql) {
  const { a, b, d, out, bGuardian, driverGuardian, children, circle, car, anon } =
    await setup(status);
  const [childA, childB] = children;
  const minute = 60_000;

  // Table and private helper privileges must remain revoked.
  assert.equal(
    sql("select has_table_privilege('authenticated', 'public.ride_checkins', 'SELECT');"),
    "f",
  );
  assert.equal(
    sql("select has_table_privilege('authenticated', 'public.ride_checkins', 'INSERT');"),
    "f",
  );
  assert.equal(
    sql("select has_table_privilege('anon', 'public.ride_checkins', 'SELECT');"),
    "f",
  );
  assert.equal(
    sql("select has_function_privilege('authenticated', 'pool_private.ride_checkin_access(uuid,uuid)', 'EXECUTE');"),
    "f",
  );

  // Direct table access through PostgREST must fail for authenticated users.
  const directRead = await a.db.from("ride_checkins").select("*");
  assert.ok(directRead.error, "direct select on public.ride_checkins must deny");

  async function plan({ minutes = 20, invite = true, join = false } = {}) {
    const start = Date.now() + minutes * minute;
    const rideId = await rpc(a, "create_ride", {
      p_id: crypto.randomUUID(),
      p_family_id: a.family,
      p_circle_id: circle,
      p_pickup_summary: "Check-in pickup",
      p_destination_summary: "Check-in drop-off",
      p_pickup: "10 Check-in Way, Denver, CO",
      p_destination: "20 Check-in Way, Denver, CO",
      p_direction: "outbound",
      p_starts_at: new Date(start).toISOString(),
      p_ends_at: new Date(start + 30 * minute).toISOString(),
      p_timezone: "UTC",
      p_child_ids: [childA],
      p_invited_family_ids: invite || join ? [b.family] : [],
    });
    const revision = join
      ? await rpc(b, "respond_to_ride_invitation", {
          p_ride_id: rideId,
          p_family_id: b.family,
          p_revision: 1,
          p_accept: true,
          p_child_ids: [childB],
        })
      : 1;
    return { rideId, revision };
  }

  async function proposeAndConfirm({ rideId, revision }) {
    const proposal = await rpc(a, "propose_driver", {
      p_id: crypto.randomUUID(),
      p_ride_id: rideId,
      p_family_id: a.family,
      p_revision: revision,
      p_driver_id: d.id,
      p_driver_family_id: d.family,
      p_vehicle_id: car,
      p_vehicle_version: 1,
    });
    // Pending (unconfirmed) driver must still be denied before accepting.
    await denied(d, "ride_checkins", { p_ride_id: rideId }, "PT404");
    await denied(
      d,
      "post_ride_checkin",
      { p_ride_id: rideId, p_preset: "running_5_late" },
      "PT404",
    );

    const reply = { p_id: proposal, p_revision: revision + 1 };
    assert.equal(
      await rpc(d, "accept_driver_proposal", {
        ...reply,
        p_available_seats: 3,
        p_restraints: true,
      }),
      "confirmed",
    );
    return reply;
  }

  // 1. Access control: anon, outsider, unjoined invited family, non-driver family adult, pending driver.
  const active = await plan({ invite: true, join: false });
  const { rideId } = active;

  await denied({ db: anon }, "ride_checkins", { p_ride_id: rideId });
  await denied({ db: anon }, "post_ride_checkin", {
    p_ride_id: rideId,
    p_preset: "running_5_late",
  });

  for (const unauthorized of [out, b, bGuardian, driverGuardian]) {
    await denied(unauthorized, "ride_checkins", { p_ride_id: rideId }, "PT404");
    await denied(
      unauthorized,
      "post_ride_checkin",
      { p_ride_id: rideId, p_preset: "running_5_late" },
      "PT404",
    );
  }

  // Confirm driver (pending driver was verified denied inside proposeAndConfirm).
  await proposeAndConfirm(active);
  // Non-driver adult in driver's family remains denied even after driver confirms.
  await denied(driverGuardian, "ride_checkins", { p_ride_id: rideId }, "PT404");
  await denied(
    driverGuardian,
    "post_ride_checkin",
    { p_ride_id: rideId, p_preset: "running_5_late" },
    "PT404",
  );

  // Join family B so both b and bGuardian become joined parents.
  const joinedRev = await rpc(b, "respond_to_ride_invitation", {
    p_ride_id: rideId,
    p_family_id: b.family,
    p_revision: 2,
    p_accept: true,
    p_child_ids: [childB],
  });
  assert.ok(joinedRev >= 2);

  // 2. Validation denials.
  await denied(
    d,
    "post_ride_checkin",
    { p_ride_id: rideId, p_preset: "not_a_preset" },
    "PT400",
  );
  await denied(
    d,
    "post_ride_checkin",
    { p_ride_id: rideId, p_preset: "custom_note", p_note: "   " },
    "PT400",
  );
  await denied(
    d,
    "post_ride_checkin",
    { p_ride_id: rideId, p_preset: "custom_note", p_note: "x".repeat(161) },
    "PT400",
  );

  // 3. Confirmed driver and joined parents can post presets + optional short notes and read chronologically.
  const privateNote = "Private gate code 9876 at north entrance";
  const first = await rpc(d, "post_ride_checkin", {
    p_ride_id: rideId,
    p_preset: "running_5_late",
    p_note: privateNote,
  });
  assert.equal(first.author_role, "driver");
  assert.equal(first.preset, "running_5_late");
  assert.equal(first.note, privateNote);
  assert.equal(first.is_you, true);

  const second = await rpc(bGuardian, "post_ride_checkin", {
    p_ride_id: rideId,
    p_preset: "custom_note",
    p_note: "Waiting by the gym doors",
  });
  assert.equal(second.author_role, "guardian");
  assert.equal(second.preset, "custom_note");
  assert.equal(second.note, "Waiting by the gym doors");

  const snapForA = await rpc(a, "ride_checkins", { p_ride_id: rideId });
  assert.equal(snapForA.locked, false);
  assert.equal(snapForA.can_post, true);
  assert.equal(snapForA.items.length, 2);
  assert.equal(snapForA.items[0].id, first.id);
  assert.equal(snapForA.items[1].id, second.id);
  assert.equal(snapForA.latest.id, second.id);

  // 4. Notification pipeline: coarse, privacy-safe summary delivered to joined parents and driver (never leaking note text).
  const aUpdates = await rpc(a, "notifications", { p_section: "updates" });
  const aCheckinCard = aUpdates.items.find(
    (item) => item.kind === "ride_checkin" && item.ride_id === rideId,
  );
  assert.ok(aCheckinCard, "joined parent must receive ride_checkin notification");
  assert.equal(aCheckinCard.checkin_preset, "custom_note");
  assert.equal(JSON.stringify(aCheckinCard).includes(privateNote), false);
  assert.equal(
    JSON.stringify(aCheckinCard).includes("Waiting by the gym doors"),
    false,
  );

  const dUpdates = await rpc(d, "notifications", { p_section: "updates" });
  const dCheckinCard = dUpdates.items.find(
    (item) => item.kind === "ride_checkin" && item.ride_id === rideId,
  );
  assert.ok(dCheckinCard, "confirmed driver must receive parent ride_checkin notification");
  assert.equal(dCheckinCard.checkin_preset, "custom_note");

  const outUpdates = await rpc(out, "notifications", { p_section: "updates" });
  assert.equal(
    outUpdates.items.some((item) => item.ride_id === rideId),
    false,
    "outsider must not receive ride_checkin notification",
  );

  // 5. Rate limiting: 5 posts in 60s allowed per actor per ride, 6th denied with PT429.
  await rpc(d, "post_ride_checkin", { p_ride_id: rideId, p_preset: "running_10_late" });
  await rpc(d, "post_ride_checkin", { p_ride_id: rideId, p_preset: "arrived_pickup" });
  await rpc(d, "post_ride_checkin", { p_ride_id: rideId, p_preset: "arrived_dropoff" });
  await rpc(d, "post_ride_checkin", {
    p_ride_id: rideId,
    p_preset: "custom_note",
    p_note: "Fifth rapid check-in",
  });
  await denied(
    d,
    "post_ride_checkin",
    { p_ride_id: rideId, p_preset: "running_5_late" },
    "PT429",
  );
  // Another participant on the same ride is not blocked by driver's rate limit.
  const aPost = await rpc(a, "post_ride_checkin", {
    p_ride_id: rideId,
    p_preset: "arrived_pickup",
  });
  assert.equal(aPost.author_role, "guardian");

  // 6. Post-completion lock: complete the ride and verify reads succeed (locked) while writes are denied (PT409).
  const handoff = (childId, version) => ({
    p_ride_id: rideId,
    p_child_id: childId,
    p_revision: joinedRev,
    p_version: version,
  });
  for (const [owner, child] of [
    [a, childA],
    [b, childB],
  ]) {
    await rpc(owner, "designate_recipient", {
      ...handoff(child, 0),
      p_recipient_id: owner.id,
    });
  }
  const transition = (actor, name, child, version) =>
    rpc(actor, name, {
      ...handoff(child, version),
      p_request_id: crypto.randomUUID(),
    });
  await transition(d, "record_pickup", childA, 1);
  await transition(d, "record_pickup", childB, 1);
  await transition(d, "report_arrival", childA, 2);
  await transition(d, "report_arrival", childB, 2);
  await transition(a, "confirm_handoff", childA, 3);
  await transition(b, "confirm_handoff", childB, 3);

  const completedSnapA = await rpc(a, "ride_checkins", { p_ride_id: rideId });
  assert.equal(completedSnapA.locked, true);
  assert.equal(completedSnapA.lock_reason, "completed");
  assert.equal(completedSnapA.can_post, false);
  assert.equal(completedSnapA.items.length, 7);

  const completedSnapD = await rpc(d, "ride_checkins", { p_ride_id: rideId });
  assert.equal(completedSnapD.locked, true);
  assert.equal(completedSnapD.lock_reason, "completed");

  await denied(
    a,
    "post_ride_checkin",
    { p_ride_id: rideId, p_preset: "arrived_dropoff" },
    "PT409",
  );
  await denied(
    d,
    "post_ride_checkin",
    { p_ride_id: rideId, p_preset: "arrived_dropoff" },
    "PT409",
  );

  // 7. Post-cancellation lock: cancel a fresh ride and verify writes are denied (PT409).
  const cancelledRide = await plan({ invite: true, join: true });
  await proposeAndConfirm(cancelledRide);
  await rpc(a, "post_ride_checkin", {
    p_ride_id: cancelledRide.rideId,
    p_preset: "running_5_late",
  });
  await rpc(a, "cancel_ride", {
    p_ride_id: cancelledRide.rideId,
    p_family_id: a.family,
    p_revision: cancelledRide.revision + 1,
  });

  const cancelledSnap = await rpc(a, "ride_checkins", {
    p_ride_id: cancelledRide.rideId,
  });
  assert.equal(cancelledSnap.locked, true);
  assert.equal(cancelledSnap.lock_reason, "cancelled");
  assert.equal(cancelledSnap.can_post, false);

  await denied(
    a,
    "post_ride_checkin",
    { p_ride_id: cancelledRide.rideId, p_preset: "running_10_late" },
    "PT409",
  );
  await denied(
    d,
    "post_ride_checkin",
    { p_ride_id: cancelledRide.rideId, p_preset: "running_10_late" },
    "PT409",
  );

  console.log("Ride check-in permission, rate-limit, notification, and lock tests passed.");
}
