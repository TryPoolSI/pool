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

function lease(rideId) {
  return { p_ride_id: rideId, p_share_id: crypto.randomUUID() };
}

function location(args, time = Date.now()) {
  return {
    ...args,
    p_latitude: 39.12346,
    p_longitude: -104.98766,
    p_accuracy: 13.5,
    p_observed_at: new Date(time).toISOString(),
  };
}

function snapshot(actor, rideId, render = false) {
  return rpc(actor, "ride_map_snapshot", { p_ride_id: rideId, p_render: render });
}

export async function rideMapPermissionTests(status, sql) {
  const { a, b, d, out, bGuardian, driverGuardian, children, circle, car, anon } =
    await setup(status);
  const [childA, childB] = children;
  const address = "42 Test Street, Denver, CO";
  const minute = 60_000;

  async function plan({ minutes = 15, invite = false, join = false } = {}) {
    const start = Date.now() + minutes * minute;
    const rideId = await rpc(a, "create_ride", {
      p_id: crypto.randomUUID(),
      p_family_id: a.family,
      p_circle_id: circle,
      p_pickup_summary: "Map test pickup",
      p_destination_summary: "Map test drop-off",
      p_pickup: "10 Test Street, Denver, CO",
      p_destination: address,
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

  async function confirm({ rideId, revision }) {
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

  const future = await plan({ minutes: 60 });
  await confirm(future);
  assert.equal((await snapshot(a, future.rideId)).status, "closed");
  await denied(d, "ride_map_start", lease(future.rideId), "PT409");

  const current = await plan({ join: true });
  const { rideId } = current;
  assert.equal((await snapshot(a, rideId)).status, "closed");
  await denied(a, "ride_map_start", lease(rideId), "PT409");
  const reply = await confirm(current);
  const snapshotArgs = { p_ride_id: rideId };

  await denied({ db: anon }, "ride_map_snapshot", snapshotArgs);
  for (const actor of [out, driverGuardian]) {
    await denied(actor, "ride_map_snapshot", snapshotArgs, "PT404");
    const session = lease(rideId);
    await denied(actor, "ride_map_start", session, "PT404");
    await denied(actor, "ride_map_update", location(session), "PT404");
  }
  assert.equal(
    sql("select has_table_privilege('authenticated', 'pool_private.ride_map_shares', 'SELECT');"),
    "f",
  );
  assert.equal(
    sql("select has_function_privilege('authenticated', 'pool_private.ride_map_access(uuid,uuid)', 'EXECUTE');"),
    "f",
  );
  const noPins = {
    status: "available", pins: [], destination: null, enRoute: false, retryAfterSeconds: 0,
  };
  assert.deepEqual(await snapshot(b, rideId, true), noPins);

  const driverSession = lease(rideId);
  await rpc(d, "ride_map_start", driverSession);
  assert.deepEqual(await snapshot(a, rideId), noPins, "Opt in alone creates no point");
  const fix = location(driverSession, Date.now() - 3000);
  for (const invalid of [
    { ...fix, p_latitude: 91 },
    { ...fix, p_longitude: -181 },
    { ...fix, p_accuracy: -1 },
    location(driverSession, Date.now() - 31_000),
    location(driverSession, Date.now() + 10_000),
  ]) await denied(d, "ride_map_update", invalid, "PT400");
  await rpc(d, "ride_map_update", fix);
  await denied(d, "ride_map_update", location(driverSession, Date.now() - 10_000), "PT409");
  await rpc(d, "ride_map_start", driverSession);
  await rpc(b, "ride_map_stop", driverSession);
  const [driver] = (await snapshot(a, rideId)).pins;
  assert.equal(driver.id, d.id);
  assert.equal(driver.latitude, 39.1235);
  assert.equal(driver.longitude, -104.9877);
  assert.equal(driver.accuracy, 14);
  assert.equal(driver.isDriver, true);
  assert.equal(driver.isYou, false);
  assert.equal(Date.parse(driver.expiresAt) - Date.parse(driver.updatedAt), 90_000);
  assert.equal((await snapshot(d, rideId)).pins[0].isYou, true);

  const rendered = await Promise.all([snapshot(a, rideId, true), snapshot(a, rideId, true)]);
  const ready = rendered.find((value) => value.destination === address);
  const limited = rendered.find((value) => value.retryAfterSeconds > 0);
  assert.ok(ready, "Exactly one concurrent render uses the authorized destination");
  assert.ok(
    limited && limited.retryAfterSeconds <= 60,
    `A concurrent render must report a retry within 60 seconds (received ${rendered.map((value) => value.retryAfterSeconds)})`,
  );
  assert.equal(limited.destination, null);
  assert.equal((await snapshot(b, rideId, true)).destination, address, "Separate viewer quota");
  assert.equal((await snapshot(a, rideId)).destination, null, "Presence does not read the address");

  const familySession = lease(rideId);
  await rpc(b, "ride_map_start", familySession);
  await rpc(b, "ride_map_update", location(familySession));
  const enrolledRide = {
    p_ride_id: rideId,
    p_family_id: b.family,
    p_revision: reply.p_revision,
  };
  assert.equal(
    await rpc(b, "set_own_ride_riders", { ...enrolledRide, p_child_ids: [] }),
    reply.p_revision,
    "Another family remains enrolled and keeps the confirmed driver",
  );
  assert.equal(sql(
    `select count(*) from pool_private.ride_map_shares where share_id = '${familySession.p_share_id}';`,
  ), "0", "Withdrawal removes the lease, even when the assignment stays in place");
  assert.equal(
    await rpc(b, "respond_to_ride_invitation", {
      ...enrolledRide,
      p_accept: true,
      p_child_ids: [childB],
    }),
    reply.p_revision,
  );
  await denied(b, "ride_map_update", location(familySession), "PT409");
  assert.deepEqual((await snapshot(a, rideId)).pins.map(({ id }) => id), [d.id]);
  const rejoinedSession = lease(rideId);
  await rpc(b, "ride_map_start", rejoinedSession);
  await rpc(b, "ride_map_update", location(rejoinedSession));
  assert.deepEqual((await snapshot(a, rideId)).pins.map(({ id }) => id), [d.id, b.id]);
  await rpc(b, "ride_map_stop", rejoinedSession);

  const guardianSession = lease(rideId);
  await rpc(bGuardian, "ride_map_start", guardianSession);
  await rpc(bGuardian, "ride_map_update", location(guardianSession));
  assert.equal((await snapshot(a, rideId)).pins.length, 2);
  await rpc(b, "remove_family_member", { p_family_id: b.family, p_user_id: bGuardian.id });
  assert.equal(sql(
    `select count(*) from pool_private.ride_map_shares where share_id = '${guardianSession.p_share_id}';`,
  ), "0", "Removing a guardian clears their lease");
  await denied(bGuardian, "ride_map_snapshot", snapshotArgs, "PT404");
  await denied(bGuardian, "ride_map_update", location(guardianSession), "PT404");
  assert.deepEqual((await snapshot(a, rideId)).pins.map(({ id }) => id), [d.id]);
  await rpc(bGuardian, "ride_map_stop", guardianSession);

  const laterSession = lease(rideId);
  await rpc(d, "ride_map_start", laterSession);
  await denied(d, "ride_map_update", location(driverSession), "PT409");
  await rpc(d, "ride_map_stop", driverSession);
  await rpc(d, "ride_map_update", location(laterSession));
  await rpc(d, "ride_map_stop", laterSession);
  await rpc(d, "ride_map_stop", laterSession);
  await denied(d, "ride_map_update", location(laterSession), "PT409");
  assert.deepEqual((await snapshot(a, rideId)).pins, []);

  const expired = lease(rideId);
  await rpc(d, "ride_map_start", expired);
  await rpc(d, "ride_map_update", location(expired));
  sql(`update pool_private.ride_map_shares set expires_at = now() - interval '1 second' where ride_id = '${rideId}';`);
  assert.deepEqual((await snapshot(a, rideId)).pins, []);
  await denied(d, "ride_map_update", location(expired), "PT409");
  assert.equal(sql("select count(*) from cron.job where jobname = 'pool-prune-ride-map-shares';"), "1");
  sql("select pool_private.prune_ride_map_shares();");
  assert.equal(sql(`select count(*) from pool_private.ride_map_shares where ride_id = '${rideId}';`), "0");

  const finalSession = lease(rideId);
  await rpc(d, "ride_map_start", finalSession);
  await rpc(d, "ride_map_update", location(finalSession));
  const handoff = (childId, version) => ({
    p_ride_id: rideId,
    p_child_id: childId,
    p_revision: reply.p_revision,
    p_version: version,
  });
  for (const [owner, child] of [[a, childA], [b, childB]]) {
    await rpc(owner, "designate_recipient", { ...handoff(child, 0), p_recipient_id: owner.id });
  }
  const transition = (actor, name, child, version) =>
    rpc(actor, name, { ...handoff(child, version), p_request_id: crypto.randomUUID() });
  assert.equal((await snapshot(a, rideId)).enRoute, false);
  await transition(d, "record_pickup", childA, 1);
  await transition(d, "record_pickup", childB, 1);
  assert.equal((await snapshot(a, rideId)).enRoute, true);
  await transition(d, "report_arrival", childA, 2);
  await transition(d, "report_arrival", childB, 2);
  assert.equal((await snapshot(a, rideId)).enRoute, false);
  await transition(a, "confirm_handoff", childA, 3);
  await transition(b, "confirm_handoff", childB, 3);
  for (const actor of [a, d]) {
    const result = await snapshot(actor, rideId, true);
    assert.equal(result.status, "closed");
    assert.deepEqual(result.pins, []);
  }
  assert.equal(sql(`select count(*) from pool_private.ride_map_shares where ride_id = '${rideId}';`), "0");

  const cancelled = await plan({ invite: true });
  const cancelReply = await confirm(cancelled);
  await denied(b, "ride_map_snapshot", { p_ride_id: cancelled.rideId }, "PT404");
  const cancelledSession = lease(cancelled.rideId);
  await rpc(d, "ride_map_start", cancelledSession);
  await rpc(d, "ride_map_update", location(cancelledSession));
  await rpc(a, "cancel_ride", {
    p_ride_id: cancelled.rideId,
    p_family_id: a.family,
    p_revision: cancelReply.p_revision,
  });
  assert.equal((await snapshot(a, cancelled.rideId)).status, "closed");
  await denied(d, "ride_map_snapshot", { p_ride_id: cancelled.rideId }, "PT404");
  await rpc(d, "ride_map_stop", cancelledSession);

  const withdrawn = await plan();
  const withdrawReply = await confirm(withdrawn);
  const withdrawnSession = lease(withdrawn.rideId);
  await rpc(d, "ride_map_start", withdrawnSession);
  await rpc(d, "ride_map_update", location(withdrawnSession));
  await rpc(d, "withdraw_driver", withdrawReply);
  await denied(d, "ride_map_snapshot", { p_ride_id: withdrawn.rideId }, "PT404");
  await denied(d, "ride_map_update", location(withdrawnSession), "PT404");
  assert.equal((await snapshot(a, withdrawn.rideId)).status, "closed");

  console.log("Ride map permissions passed: opt in, family and driver scope, cooldown, expiry, stop, cancel and completed handoff.");
}
