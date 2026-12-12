import assert from "node:assert/strict";
import { setup } from "./handoff-permissions.mjs";

const newId = () => crypto.randomUUID();
const rpc = (person, name, args = {}) => person.db.rpc(name, args);
async function ok(person, name, args = {}) {
  const result = await rpc(person, name, args);
  assert.equal(result.error, null, `${name}: ${JSON.stringify(result.error)}`);
  return result.data;
}
async function denies(person, name, args, code, message) {
  const { error } = await rpc(person, name, args);
  assert.equal(error?.code, code, `${name}: ${JSON.stringify(error)}`);
  if (message) assert.equal(error.message, message);
}
const time = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
const near = () => ({ startAt: time(35), endAt: time(65) });
const designation = (ride, child, adult, version = 0) => ({
  p_ride_id: ride.ride,
  p_child_id: child,
  p_revision: ride.revision,
  p_recipient_id: adult.id,
  p_version: version,
});
const event = (ride, child, version) => ({
  p_ride_id: ride.ride,
  p_child_id: child,
  p_revision: ride.revision,
  p_request_id: newId(),
  p_version: version,
});
const respond = (request, version, action) => ({
  p_request_id: request.p_request_id,
  p_version: version,
  p_action: action,
  p_command_id: newId(),
});

export async function practiceHandoffUpgrade(status) {
  const { a, b, d, children, confirmed } = await setup(status);
  const rides = [];
  const fixtures = [await confirmed(), await confirmed(), await confirmed()];
  for (const [index, progress] of [
    "scheduled",
    "completed",
    "picked_up",
  ].entries()) {
    const ride = fixtures[index];
    await ok(a, "designate_recipient", designation(ride, children[0], a));
    await ok(b, "designate_recipient", designation(ride, children[1], b));
    if (progress !== "scheduled") {
      for (let index = 0; index < children.length; index++) {
        await ok(d, "record_pickup", event(ride, children[index], 1));
        if (progress === "completed") {
          await ok(d, "report_arrival", event(ride, children[index], 2));
          await ok(
            [a, b][index],
            "confirm_handoff",
            event(ride, children[index], 3),
          );
        }
      }
    }
    const history = await a.db
      .from("ride_events")
      .select("*")
      .eq("ride_id", ride.ride)
      .order("occurred_at");
    assert.ifError(history.error);
    rides.push({ ride, progress, history: history.data });
  }
  return async () => {
    for (const { ride, progress, history } of rides) {
      const persisted = await a.db
        .from("ride_handoffs")
        .select("*")
        .eq("ride_id", ride.ride);
      assert.ifError(persisted.error);
      assert.equal(persisted.data.length, 2);
      assert.ok(
        persisted.data.every(
          (row) =>
            row.status === progress &&
            row.recipient_kind === "guardian" &&
            row.external_request_id === null,
        ),
      );
      const events = await a.db
        .from("ride_events")
        .select("*")
        .eq("ride_id", ride.ride)
        .order("occurred_at");
      assert.deepEqual(events.data, history);
      const projected = await ok(a, "handoff_statuses", {
        p_ride_ids: [ride.ride],
      });
      assert.equal(projected.length, 2);
      assert.equal(
        projected.find((row) => row.child_id === children[0]).progress,
        progress,
      );
    }
    console.log(
      "Practice upgrade preserved scheduled, started and completed guardian arrangements and event history.",
    );
  };
}

export async function practiceHandoffPermissionTests(status, sql) {
  const {
    a,
    b,
    d,
    out,
    bGuardian,
    children: [child, other],
    circle,
    car,
    anon,
    planned,
    confirmed,
  } = await setup(status);
  const availability = { p_family_id: b.family, p_circle_id: circle };
  const approval = {
    p_family_id: a.family,
    p_circle_id: circle,
    p_child_id: child,
    p_adult_id: b.id,
    p_adult_family_id: b.family,
  };
  const impact = async (person, args) =>
    (await ok(person, "handoff_change_impact", args))[0];
  const detail = async (person, request) =>
    (
      await ok(person, "handoff_request_detail", {
        p_request_id: request.p_request_id,
      })
    )[0];
  const statuses = (person, ride) =>
    ok(person, "handoff_statuses", { p_ride_ids: [ride.ride] });
  const candidates = (person, ride, childId = child) =>
    ok(person, "handoff_candidates", {
      p_ride_id: ride.ride,
      p_child_id: childId,
    });
  const prep = async (ride, version = 0, childId = child) => {
    const rider = await a.db
      .from("ride_riders")
      .select("enrollment_id")
      .eq("ride_id", ride.ride)
      .eq("child_id", childId)
      .single();
    assert.ifError(rider.error);
    return {
      p_ride_id: ride.ride,
      p_child_id: childId,
      p_revision: ride.revision,
      p_enrollment_id: rider.data.enrollment_id,
      p_version: version,
      p_adult_id: b.id,
      p_adult_family_id: b.family,
      p_request_id: newId(),
    };
  };
  async function confirmDriver(ride, driver = d, vehicle = car) {
    const proposal = await ok(a, "propose_driver", {
      p_id: newId(),
      p_ride_id: ride.ride,
      p_family_id: a.family,
      p_revision: ride.revision,
      p_driver_id: driver.id,
      p_driver_family_id: driver.family,
      p_vehicle_id: vehicle,
      p_vehicle_version: 1,
    });
    ride.revision++;
    await ok(driver, "accept_driver_proposal", {
      p_id: proposal,
      p_revision: ride.revision,
      p_available_seats: 3,
      p_restraints: true,
    });
    return proposal;
  }

  assert.equal(
    (await ok(b, "handoff_settings", { p_family_id: b.family }))[0].available,
    false,
  );
  assert.deepEqual(
    await ok(out, "handoff_settings", { p_family_id: out.family }),
    [],
  );
  await denies(out, "handoff_settings", { p_family_id: a.family }, "PT404");
  await denies(
    { db: anon },
    "handoff_settings",
    { p_family_id: a.family },
    "42501",
  );
  for (const table of [
    "circle_handoff_preferences",
    "child_handoff_adults",
    "ride_handoff_requests",
  ]) {
    assert.equal((await a.db.from(table).select("*")).error?.code, "42501");
    assert.equal((await b.db.from(table).insert({})).error?.code, "42501");
  }
  await denies(
    a,
    "set_child_handoff_adult",
    { ...approval, p_approved: true, p_version: 0 },
    "PT422",
    "invalid_recipient",
  );
  assert.equal(
    (
      await ok(b, "set_handoff_availability", {
        ...availability,
        p_available: true,
        p_version: 0,
      })
    )[0].version,
    1,
  );
  assert.equal(
    (
      await ok(a, "set_child_handoff_adult", {
        ...approval,
        p_approved: true,
        p_version: 0,
      })
    )[0].version,
    1,
  );
  assert.equal(
    (await ok(a, "handoff_settings", { p_family_id: a.family }))[0].adults[0]
      .approvals[0].child_id,
    child,
  );

  // The recipient has no family on this ride and must act through their own request.
  const ride = await planned({ two: false, ...near() });
  const request = await prep(ride);
  const emptyImpact = await impact(a, approval);
  assert.equal(emptyImpact.affected_count, 0);
  assert.deepEqual(
    (await candidates(a, ride)).map((adult) => adult.adult_id),
    [b.id],
  );
  assert.deepEqual(await candidates(out, ride), []);
  await denies(out, "request_handoff", request, "PT404");
  assert.equal(await ok(a, "request_handoff", request), 1);
  await denies(
    a,
    "set_child_handoff_adult",
    {
      ...approval,
      p_approved: false,
      p_version: 1,
      p_impact: emptyImpact.fingerprint,
    },
    "PT409",
    "impact_changed",
  );
  assert.equal((await impact(a, approval)).affected_count, 1);
  assert.equal((await detail(b, request)).destination, null);
  assert.equal((await detail(b, request)).destination_summary, "R6 drop-off");
  assert.equal(await detail(bGuardian, request), undefined);
  assert.equal(await detail(out, request), undefined);
  assert.equal(
    (await ok(b, "my_handoff_tasks", { p_limit: 1 }))[0].request_id,
    request.p_request_id,
  );
  for (const table of [
    "rides",
    "ride_locations",
    "ride_riders",
    "ride_handoffs",
    "ride_events",
  ]) {
    const res = await b.db
      .from(table)
      .select("*")
      .eq(table === "rides" ? "id" : "ride_id", ride.ride);
    assert.ifError(res.error);
    assert.deepEqual(res.data, [], table);
  }
  await denies(b, "ride_map_snapshot", { p_ride_id: ride.ride }, "PT404");
  const originalProposal = await confirmDriver(ride);
  const duties = async (person) =>
    (await ok(person, "notifications", { p_section: "actions" })).items
      .find((item) => item.ride_id === ride.ride)?.responsibilities
      .map((duty) => duty.kind) ?? [];
  assert.deepEqual(await duties(a), []);
  assert.deepEqual(await duties(d), []);
  assert.equal((await ok(b, "notification_summary")).home_reply_count, 1);
  assert.equal((await ok(bGuardian, "notification_summary")).home_reply_count, 0);
  assert.equal(
    await ok(a, "request_handoff", request),
    1,
    "Retry survives unrelated driver revision",
  );
  assert.equal((await statuses(d, ride))[0].handoff_version, null);
  assert.equal((await statuses(d, ride))[0].pickup_blocked, true);
  await denies(
    d,
    "record_pickup",
    event(ride, child, 1),
    "PT422",
    "recipient_required",
  );
  const accept = respond(request, 1, "accept");
  await denies(bGuardian, "respond_handoff", accept, "PT404");
  await denies(out, "respond_handoff", accept, "PT404");
  const confirmedAt = sql(
    `select email_confirmed_at from auth.users where id = '${b.id}'`,
  );
  for (const [invalid, restore] of [
    ["email_confirmed_at = null", `email_confirmed_at = '${confirmedAt}'`],
    ["is_anonymous = true", "is_anonymous = false"],
    ["deleted_at = clock_timestamp()", "deleted_at = null"],
  ]) {
    sql(`update auth.users set ${invalid} where id = '${b.id}'`);
    await denies(b, "respond_handoff", accept, "PT401");
    assert.deepEqual(await candidates(a, ride), []);
    sql(`update auth.users set ${restore} where id = '${b.id}'`);
  }
  sql(
    `update auth.users set banned_until = clock_timestamp() + interval '1 hour' where id = '${b.id}'`,
  );
  await denies(b, "respond_handoff", accept, "PT401");
  sql(`update auth.users set banned_until = null where id = '${b.id}'`);
  assert.equal(await ok(b, "respond_handoff", accept), "accepted");
  assert.equal(await ok(b, "respond_handoff", accept), "accepted");
  assert.deepEqual(await duties(a), []);
  assert.deepEqual(await duties(d), ["confirm_pickup"]);
  assert.equal((await ok(b, "notification_summary")).home_reply_count, 0);
  await denies(
    b,
    "respond_handoff",
    { ...accept, p_action: "decline" },
    "PT409",
    "request_reused",
  );
  assert.equal((await detail(b, request)).destination, "R6 private end");
  assert.equal((await detail(b, request)).driver_name, "R6 driver");
  assert.equal((await statuses(d, ride))[0].handoff_version, 2);
  assert.equal((await statuses(d, ride))[0].recipient_name, "R6 guardian-b");
  assert.deepEqual(
    (await d.db.from("ride_handoffs").select("*").eq("ride_id", ride.ride))
      .data,
    [],
  );
  const alternateCar = await ok(d, "save_vehicle", {
    p_id: newId(),
    p_label: "Practice alternate",
    p_passenger_seats: 3,
    p_version: 0,
    p_retire: false,
  });
  // Expire the reply window without changing the accepted terms.
  sql(
    `update public.ride_handoff_requests set reply_deadline = clock_timestamp() where id = '${request.p_request_id}'`,
  );
  const swappedProposal = await ok(d, "request_ride_vehicle_change", {
    p_id: newId(),
    p_proposal_id: originalProposal,
    p_revision: ride.revision,
    p_vehicle_id: alternateCar,
    p_vehicle_version: 1,
  });
  const offeredSwap = (await ok(d, "driver_status", { p_ride_id: ride.ride }))[0];
  await ok(d, "accept_driver_proposal", {
    p_id: swappedProposal,
    p_revision: offeredSwap.ride_revision,
    p_available_seats: 3,
    p_restraints: true,
  });
  const swapped = (await ok(d, "driver_status", { p_ride_id: ride.ride }))[0];
  ride.revision = swapped.ride_revision;
  assert.equal(swapped.proposal_status, "confirmed");
  assert.equal(swapped.vehicle_id, alternateCar);
  assert.equal((await detail(b, request)).handoff_version, 2);
  await ok(d, "withdraw_driver", {
    p_id: swappedProposal,
    p_revision: ride.revision,
  });
  const uncovered = (await ok(a, "ride_offer", { p_id: ride.ride }))[0];
  ride.revision = uncovered.revision;
  assert.equal((await detail(b, request)).driver_name, null);
  await confirmDriver(ride);
  assert.equal((await detail(b, request)).handoff_version, 2);
  await denies(b, "confirm_handoff", event(ride, child, 2), "PT404");

  sql(`create function pool_private.fail_practice_event() returns trigger language plpgsql as $$
    begin raise exception 'practice event failed'; end $$;
    create trigger test_practice_event before insert on public.ride_events for each row execute function pool_private.fail_practice_event();`);
  await denies(d, "record_pickup", event(ride, child, 2), "P0001");
  assert.equal(
    sql(
      `select count(*) from public.ride_trips where ride_id = '${ride.ride}'`,
    ),
    "0",
  );
  sql(
    "drop trigger test_practice_event on public.ride_events; drop function pool_private.fail_practice_event();",
  );

  const pickups = await Promise.all([
    rpc(d, "record_pickup", event(ride, child, 2)),
    rpc(d, "record_pickup", event(ride, child, 2)),
  ]);
  assert.ok(
    pickups.every((result) => !result.error && result.data === "picked_up"),
  );
  assert.equal(
    sql(
      `select count(*) from public.ride_events where ride_id = '${ride.ride}'`,
    ),
    "1",
  );
  await denies(
    b,
    "respond_handoff",
    respond(request, 3, "withdraw"),
    "PT423",
    "trip_frozen",
  );
  await denies(
    a,
    "remove_circle_family",
    { p_circle_id: circle, p_family_id: b.family },
    "PT423",
    "active_trip_responsibility",
  );
  const ownImpact = await impact(b, {
    ...availability,
    p_adult_family_id: b.family,
    p_adult_id: b.id,
  });
  assert.equal(ownImpact.affected_count, 0);
  await ok(b, "set_handoff_availability", {
    ...availability,
    p_available: false,
    p_version: 1,
    p_impact: ownImpact.fingerprint,
  });
  // Move the fixture past its window to prove that the trip's frozen assignment controls receipt.
  sql(`set session_replication_role = replica;
    update public.rides set starts_at = clock_timestamp() - interval '2 hours', ends_at = clock_timestamp() - interval '1 hour'
      where id = '${ride.ride}';`);
  assert.equal((await detail(b, request)).state, "picked_up");
  await denies(
    b,
    "confirm_handoff",
    event(ride, child, 3),
    "PT409",
    "invalid_transition",
  );
  await ok(d, "report_arrival", event(ride, child, 3));
  await denies(a, "confirm_handoff", event(ride, child, 4), "PT404");
  const receipt = event(ride, child, 4);
  await ok(b, "confirm_handoff", receipt);
  await ok(b, "confirm_handoff", receipt);
  const completed = await detail(b, request);
  assert.equal(completed.state, "completed");
  assert.equal(completed.destination, null);
  assert.ok(completed.completed_at);
  assert.equal(
    (await b.db.from("ride_events").select("kind").eq("ride_id", ride.ride))
      .data[0].kind,
    "completed",
  );
  assert.equal(
    (await d.db.from("ride_events").select("*").eq("ride_id", ride.ride)).data
      .length,
    3,
  );
  assert.equal(
    sql(
      `select count(*) from public.ride_events where ride_id = '${ride.ride}' and kind = 'completed'`,
    ),
    "1",
  );

  // Pause keeps approval, re-enable restores the choice, and removal revokes it permanently.
  assert.equal(
    (await ok(a, "handoff_settings", { p_family_id: a.family }))[0].adults[0]
      .available,
    false,
  );
  const future = await planned({ two: false });
  assert.deepEqual(await candidates(a, future), []);
  await ok(b, "set_handoff_availability", {
    ...availability,
    p_available: true,
    p_version: 2,
  });
  assert.equal((await candidates(a, future)).length, 1);
  const futureRequest = await prep(future);
  await ok(a, "request_handoff", futureRequest);
  await ok(b, "respond_handoff", respond(futureRequest, 1, "accept"));
  await confirmDriver(future);
  await denies(
    d,
    "record_pickup",
    event(future, child, 2),
    "PT422",
    "pickup_too_early",
  );
  assert.ok((await statuses(d, future))[0].pickup_opens_at);
  const pauseScope = {
    ...availability,
    p_adult_family_id: b.family,
    p_adult_id: b.id,
  };
  const livePause = await impact(b, pauseScope);
  assert.equal(livePause.affected_count, 1);
  assert.equal(livePause.summaries[0].child_name, "Child A");
  assert.equal(livePause.summaries[0].ride_id, undefined);
  await ok(b, "set_handoff_availability", {
    ...availability,
    p_available: false,
    p_version: 3,
    p_impact: livePause.fingerprint,
  });
  assert.equal(await detail(b, futureRequest), undefined);
  assert.ok(
    (await ok(a, "my_handoff_replans")).some(
      (item) => item.ride_id === future.ride,
    ),
  );
  assert.deepEqual(await ok(d, "my_handoff_replans"), []);
  await ok(b, "set_handoff_availability", {
    ...availability,
    p_available: true,
    p_version: 4,
  });
  assert.equal(await detail(b, futureRequest), undefined);
  await ok(a, "designate_recipient", designation(future, child, a, 3));
  assert.equal(
    await ok(a, "request_handoff", futureRequest),
    4,
    "The original UUID returns the current version after replacement.",
  );
  await ok(d, "record_pickup", event(future, child, 4));
  await ok(d, "report_arrival", event(future, child, 5));
  await ok(a, "confirm_handoff", event(future, child, 6));

  const end = await confirmed({ two: false, consent: false, ...near() });
  const expired = await prep(end);
  await ok(a, "request_handoff", expired);
  sql(
    `update public.ride_handoff_requests set reply_deadline = clock_timestamp() where id = '${expired.p_request_id}'`,
  );
  await denies(
    b,
    "respond_handoff",
    respond(expired, 1, "decline"),
    "PT410",
    "expired",
  );
  assert.equal(await detail(b, expired), undefined);
  assert.ok(
    (await ok(a, "my_handoff_replans")).some(
      (item) => item.ride_id === end.ride,
    ),
  );
  sql(`set session_replication_role = replica;
    update public.rides set starts_at = clock_timestamp() - interval '1 hour', ends_at = clock_timestamp()
    where id = '${end.ride}'`);
  assert.equal((await statuses(d, end))[0].pickup_blocked, true);
  assert.ok(
    !(await ok(d, "trip_attention")).some((item) => item.ride_id === end.ride),
  );
  assert.ok(
    !(await ok(a, "my_handoff_replans")).some(
      (item) => item.ride_id === end.ride,
    ),
  );
  await denies(
    d,
    "record_pickup",
    event(end, child, 1),
    "PT410",
    "handoff_expired",
  );

  const cancelled = await planned({ two: false });
  const cancelledRequest = await prep(cancelled);
  await ok(a, "request_handoff", cancelledRequest);
  await ok(a, "cancel_ride", {
    p_ride_id: cancelled.ride,
    p_family_id: a.family,
    p_revision: cancelled.revision,
  });
  assert.equal(
    sql(
      `select closed_reason from public.ride_handoff_requests where id = '${cancelledRequest.p_request_id}'`,
    ),
    "cancelled",
  );

  const revokedRide = await planned({ two: false });
  const revokedRequest = await prep(revokedRide);
  await ok(a, "request_handoff", revokedRequest);
  const pendingImpact = await impact(a, approval);
  assert.equal(pendingImpact.affected_count, 1);
  await ok(b, "respond_handoff", respond(revokedRequest, 1, "accept"));
  const removeApproval = {
    ...approval,
    p_approved: false,
    p_version: 1,
    p_impact: pendingImpact.fingerprint,
  };
  await denies(
    a,
    "set_child_handoff_adult",
    removeApproval,
    "PT409",
    "impact_changed",
  );
  const acceptedImpact = await impact(a, approval);
  assert.equal(acceptedImpact.affected_count, 1);
  assert.notEqual(acceptedImpact.fingerprint, pendingImpact.fingerprint);
  const confirmedRemoval = {
    ...removeApproval,
    p_impact: acceptedImpact.fingerprint,
  };
  assert.deepEqual(
    (await ok(a, "set_child_handoff_adult", confirmedRemoval))[0]
      .invalidated_rides,
    [revokedRide.ride],
  );
  assert.deepEqual(
    (await ok(a, "set_child_handoff_adult", confirmedRemoval))[0]
      .invalidated_rides,
    [revokedRide.ride],
  );
  assert.deepEqual(await candidates(a, revokedRide), []);
  await ok(a, "set_child_handoff_adult", {
    ...approval,
    p_approved: true,
    p_version: 2,
  });
  assert.equal(await detail(b, revokedRequest), undefined);

  const sibling = await ok(a, "save_own_child", {
    p_id: newId(),
    p_family_id: a.family,
    p_display_name: "Sibling",
    p_seat_requirement: "standard",
    p_revision: 0,
  });
  const scoped = await planned({ two: false });
  scoped.revision = await ok(a, "set_own_ride_riders", {
    p_ride_id: scoped.ride,
    p_family_id: a.family,
    p_revision: scoped.revision,
    p_child_ids: [child, sibling],
  });
  assert.deepEqual(await candidates(a, scoped, sibling), []);
  await denies(
    a,
    "request_handoff",
    await prep(scoped, 0, sibling),
    "PT422",
    "invalid_recipient",
  );
  const crossCircle = await ok(a, "create_circle", {
    p_family_id: a.family,
    p_name: "Isolated practice circle",
  });
  await denies(
    a,
    "set_child_handoff_adult",
    { ...approval, p_circle_id: crossCircle, p_approved: true, p_version: 0 },
    "PT422",
  );
  await denies(
    b,
    "set_handoff_availability",
    {
      ...availability,
      p_circle_id: crossCircle,
      p_available: true,
      p_version: 0,
    },
    "PT404",
  );

  const bound = await prep(scoped);
  await ok(a, "request_handoff", bound);
  scoped.revision = await ok(a, "set_own_ride_riders", {
    p_ride_id: scoped.ride,
    p_family_id: a.family,
    p_revision: scoped.revision,
    p_child_ids: [child, sibling],
  });
  assert.equal((await prep(scoped, 1)).p_enrollment_id, bound.p_enrollment_id);
  sql(
    `update public.ride_locations set destination = 'Different practice field' where ride_id = '${scoped.ride}'`,
  );
  await denies(
    b,
    "respond_handoff",
    respond(bound, 1, "accept"),
    "PT409",
    "stale_terms",
  );
  scoped.revision = await ok(a, "set_own_ride_riders", {
    p_ride_id: scoped.ride,
    p_family_id: a.family,
    p_revision: scoped.revision,
    p_child_ids: [sibling],
  });
  scoped.revision = await ok(a, "set_own_ride_riders", {
    p_ride_id: scoped.ride,
    p_family_id: a.family,
    p_revision: scoped.revision,
    p_child_ids: [child, sibling],
  });
  assert.notEqual((await prep(scoped)).p_enrollment_id, bound.p_enrollment_id);
  await denies(
    a,
    "request_handoff",
    { ...bound, p_request_id: newId(), p_revision: scoped.revision },
    "PT409",
    "stale_enrollment",
  );
  assert.equal(
    sql(
      `select closed_reason from public.ride_handoff_requests where id = '${bound.p_request_id}'`,
    ),
    "rider_removed",
  );

  const concurrent = await prep(scoped);
  await ok(a, "request_handoff", concurrent);
  const substitute = await prep(scoped, 1);
  const replies = await Promise.all([
    rpc(b, "respond_handoff", respond(concurrent, 1, "accept")),
    rpc(a, "request_handoff", substitute),
  ]);
  assert.equal(replies.filter((result) => !result.error).length, 1);
  assert.ok(
    replies.every((result) => !result.error || result.error.code === "PT409"),
  );
  const liveRequest = replies[0].error ? substitute : concurrent;
  const live = await detail(b, liveRequest);
  assert.ok(live);
  if (live.can_answer)
    await ok(
      b,
      "respond_handoff",
      respond(liveRequest, live.handoff_version, "accept"),
    );
  const bCar = await ok(b, "save_vehicle", {
    p_id: newId(),
    p_label: "Volunteer car",
    p_passenger_seats: 3,
    p_version: 0,
    p_retire: false,
  });
  await confirmDriver(scoped, b, bCar);
  assert.equal(await detail(b, liveRequest), undefined);
  assert.equal(
    (await statuses(a, scoped)).find((row) => row.child_id === child)
      .arrangement,
    "confirmed_driver",
  );
  assert.deepEqual(await candidates(a, scoped), []);

  // One account can receive its own child and an externally assigned child.
  const dual = await planned({ startAt: time(22), endAt: time(32) });
  const dualRequest = await prep(dual);
  await ok(a, "request_handoff", dualRequest);
  await ok(b, "respond_handoff", respond(dualRequest, 1, "accept"));
  await ok(b, "designate_recipient", designation(dual, other, b));
  await confirmDriver(dual);
  assert.equal(
    (await statuses(b, dual)).find((row) => row.child_id === child).request_id,
    dualRequest.p_request_id,
  );
  assert.equal(
    (await b.db.from("ride_handoffs").select("*").eq("ride_id", dual.ride)).data
      .length,
    1,
  );
  await ok(d, "record_pickup", event(dual, child, 2));
  await ok(d, "record_pickup", event(dual, other, 1));
  await ok(d, "report_arrival", event(dual, child, 3));
  await ok(d, "report_arrival", event(dual, other, 2));
  await ok(b, "confirm_handoff", event(dual, other, 3));
  assert.equal((await detail(b, dualRequest)).state, "awaiting_handoff");
  assert.equal(
    sql(
      `select completed_at is null from public.ride_trips where ride_id = '${dual.ride}'`,
    ),
    "t",
  );
  await ok(b, "confirm_handoff", event(dual, child, 4));
  assert.equal(
    sql(
      `select completed_at is not null from public.ride_trips where ride_id = '${dual.ride}'`,
    ),
    "t",
  );
  const history = await b.db
    .from("ride_events")
    .select("kind,child_id")
    .eq("ride_id", dual.ride);
  assert.equal(history.data.filter((row) => row.child_id === child).length, 1);
  assert.equal(history.data.filter((row) => row.child_id === other).length, 3);

  const pauseAgain = await impact(b, pauseScope);
  const activePreference = (
    await ok(b, "handoff_settings", { p_family_id: b.family })
  )[0];
  const approvalRace = await Promise.all([
    rpc(a, "set_child_handoff_adult", {
      ...approval,
      p_child_id: sibling,
      p_approved: true,
      p_version: 0,
    }),
    rpc(b, "set_handoff_availability", {
      ...availability,
      p_available: false,
      p_version: activePreference.availability_version,
      p_impact: pauseAgain.fingerprint,
    }),
  ]);
  assert.ifError(approvalRace[1].error);
  assert.ok(
    !approvalRace[0].error ||
      approvalRace[0].error.message === "invalid_recipient",
  );
  assert.deepEqual(await candidates(a, scoped, sibling), []);
  await ok(b, "set_handoff_availability", {
    ...availability,
    p_available: true,
    p_version: activePreference.availability_version + 1,
  });

  const withdrawalRide = await confirmed({
    two: false,
    consent: false,
    startAt: time(22),
    endAt: time(32),
  });
  const withdrawal = await prep(withdrawalRide);
  await ok(a, "request_handoff", withdrawal);
  await ok(b, "respond_handoff", respond(withdrawal, 1, "accept"));
  const withdrawOrPickup = await Promise.all([
    rpc(b, "respond_handoff", respond(withdrawal, 2, "withdraw")),
    rpc(d, "record_pickup", event(withdrawalRide, child, 2)),
  ]);
  assert.equal(withdrawOrPickup.filter((result) => !result.error).length, 1);
  if (!withdrawOrPickup[1].error) {
    await ok(d, "report_arrival", event(withdrawalRide, child, 3));
    await ok(b, "confirm_handoff", event(withdrawalRide, child, 4));
  } else {
    assert.equal(
      sql(
        `select count(*) from public.ride_trips where ride_id = '${withdrawalRide.ride}'`,
      ),
      "0",
    );
    await ok(d, "withdraw_driver", withdrawalRide.reply);
  }

  const removed = await planned();
  await ok(a, "request_handoff", await prep(removed));
  const membershipRide = await confirmed({
    two: false,
    consent: false,
    startAt: time(22),
    endAt: time(32),
  });
  const membershipRequest = await prep(membershipRide);
  await ok(a, "request_handoff", membershipRequest);
  await ok(b, "respond_handoff", respond(membershipRequest, 1, "accept"));
  const removal = { p_circle_id: circle, p_family_id: b.family };
  const membershipRace = await Promise.all([
    rpc(a, "remove_circle_family", removal),
    rpc(d, "record_pickup", event(membershipRide, child, 2)),
  ]);
  assert.equal(membershipRace.filter((result) => !result.error).length, 1);
  if (membershipRace[0].error) {
    assert.equal(membershipRace[0].error.message, "active_trip_responsibility");
    await ok(d, "report_arrival", event(membershipRide, child, 3));
    await ok(b, "confirm_handoff", event(membershipRide, child, 4));
    await ok(a, "remove_circle_family", removal);
  } else {
    assert.equal(
      sql(
        `select count(*) from public.ride_trips where ride_id = '${membershipRide.ride}'`,
      ),
      "0",
    );
  }
  assert.equal(
    await detail(b, request),
    undefined,
    "Completion acknowledgement requires continuing membership",
  );
  assert.equal(
    sql(
      `select revoked_at is not null from public.child_handoff_adults where circle_id = '${circle}' and child_id = '${child}'`,
    ),
    "t",
  );
  assert.equal(
    sql(
      `select available from public.circle_handoff_preferences where circle_id = '${circle}'`,
    ),
    "f",
  );
  assert.equal(
    sql(
      `select closed_reason from public.ride_handoff_requests where ride_id = '${removed.ride}'`,
    ),
    "membership",
  );
  const rejoin = (
    await ok(a, "create_invitation", {
      p_kind: "circle",
      p_scope_id: circle,
      p_email: b.email,
    })
  )[0];
  await ok(b, "accept_invitation", {
    p_kind: "circle",
    p_token: rejoin.token,
    p_family_id: b.family,
    p_display_name: "R6 guardian-b",
  });
  const rejoined = (
    await ok(b, "handoff_settings", { p_family_id: b.family })
  )[0];
  assert.equal(rejoined.available, false);
  await ok(b, "set_handoff_availability", {
    ...availability,
    p_available: true,
    p_version: rejoined.availability_version,
  });
  assert.deepEqual(await candidates(a, await planned({ two: false })), []);
  console.log(
    "Practice handoff permissions passed: setup, recipient privacy, explicit decisions, first-pickup locks, frozen receipt, expiry, replans and membership.",
  );
}
