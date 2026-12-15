import assert from "node:assert/strict";
import { hoursFrom, upcomingRideStart } from "./auth-test-dates.mjs";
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

export async function rideSeriesPermissionTests(status) {
  const {
    a,
    b,
    d,
    out,
    children: [ca, cb],
    circle,
    car,
    anon,
  } = await setup(status);

  const base = upcomingRideStart();
  const makeOccurrences = (count, startOffsetHours = 0) =>
    Array.from({ length: count }, (_, idx) => {
      const s = hoursFrom(base, startOffsetHours + idx * 24);
      const e = hoursFrom(base, startOffsetHours + idx * 24 + 1);
      return {
        id: crypto.randomUUID(),
        direction: idx % 2 === 0 ? "outbound" : "return",
        pickup_summary: "Oak Park",
        destination_summary: "North Fields",
        pickup: "100 Oak Street",
        destination: "500 Field Lane",
        starts_at: s,
        ends_at: e,
      };
    });

  // 1. Anonymous callers are rejected on all series RPCs.
  const seriesId = crypto.randomUUID();
  for (const [name, args] of [
    [
      "create_ride_series",
      {
        p_series_id: seriesId,
        p_family_id: a.family,
        p_circle_id: circle,
        p_title: "Soccer",
        p_source_kind: "weekly",
        p_timezone: "UTC",
        p_child_ids: [ca],
        p_invited_family_ids: [b.family],
        p_occurrences: makeOccurrences(1),
      },
    ],
    ["ride_series_detail", { p_series_id: seriesId }],
    ["ride_series_for_ride", { p_ride_id: crypto.randomUUID() }],
    [
      "respond_to_series_invitations",
      {
        p_series_id: seriesId,
        p_family_id: b.family,
        p_accept: true,
        p_child_ids: [cb],
      },
    ],
    [
      "cancel_series_rides",
      { p_series_id: seriesId, p_family_id: a.family },
    ],
  ]) {
    await denied(anon, name, args);
  }

  // 2. Validation rejects >60 occurrences, foreign children, and invalid timezone.
  await denied(
    a.db,
    "create_ride_series",
    {
      p_series_id: crypto.randomUUID(),
      p_family_id: a.family,
      p_circle_id: circle,
      p_title: "Too big",
      p_source_kind: "weekly",
      p_timezone: "UTC",
      p_child_ids: [ca],
      p_invited_family_ids: [b.family],
      p_occurrences: makeOccurrences(61),
    },
    "PT400",
  );
  await denied(
    a.db,
    "create_ride_series",
    {
      p_series_id: crypto.randomUUID(),
      p_family_id: a.family,
      p_circle_id: circle,
      p_title: "Foreign child",
      p_source_kind: "weekly",
      p_timezone: "UTC",
      p_child_ids: [cb],
      p_invited_family_ids: [b.family],
      p_occurrences: makeOccurrences(1),
    },
    "PT400",
  );
  await denied(
    a.db,
    "create_ride_series",
    {
      p_series_id: crypto.randomUUID(),
      p_family_id: a.family,
      p_circle_id: circle,
      p_title: "Bad zone",
      p_source_kind: "weekly",
      p_timezone: "MST",
      p_child_ids: [ca],
      p_invited_family_ids: [b.family],
      p_occurrences: makeOccurrences(1),
    },
    "PT400",
  );

  // 3. Create 3-ride series atomically, verify idempotency and conflict on payload mismatch.
  const occurrences = makeOccurrences(3);
  const created = await rpc(a.db, "create_ride_series", {
    p_series_id: seriesId,
    p_family_id: a.family,
    p_circle_id: circle,
    p_title: "Fall Soccer",
    p_source_kind: "weekly",
    p_timezone: "America/Denver",
    p_child_ids: [ca],
    p_invited_family_ids: [b.family],
    p_occurrences: occurrences,
  });
  assert.equal(created.series_id, seriesId);
  assert.equal(created.count, 3);
  assert.equal(created.ride_ids.length, 3);

  // Exact retry returns same series and ride IDs.
  const retried = await rpc(a.db, "create_ride_series", {
    p_series_id: seriesId,
    p_family_id: a.family,
    p_circle_id: circle,
    p_title: "Fall Soccer",
    p_source_kind: "weekly",
    p_timezone: "America/Denver",
    p_child_ids: [ca],
    p_invited_family_ids: [b.family],
    p_occurrences: occurrences,
  });
  assert.deepEqual(retried, created);

  // Reusing same series_id with different payload conflicts (PT409).
  await denied(
    a.db,
    "create_ride_series",
    {
      p_series_id: seriesId,
      p_family_id: a.family,
      p_circle_id: circle,
      p_title: "Different Title",
      p_source_kind: "weekly",
      p_timezone: "America/Denver",
      p_child_ids: [ca],
      p_invited_family_ids: [b.family],
      p_occurrences: occurrences,
    },
    "PT409",
  );

  // 4. Privacy: outsider and uninvited circle member d cannot open series detail or ride_series_for_ride.
  await denied(out.db, "ride_series_detail", { p_series_id: seriesId }, "PT404");
  await denied(d.db, "ride_series_detail", { p_series_id: seriesId }, "PT404");
  assert.deepEqual(
    await rpc(d.db, "ride_series_for_ride", { p_ride_id: created.ride_ids[0] }),
    [],
  );

  // Invited family B sees coarse series detail without exact addresses or child names.
  const bDetail = await rpc(b.db, "ride_series_detail", { p_series_id: seriesId });
  assert.equal(bDetail.is_creator, false);
  assert.equal(bDetail.rides.length, 3);
  assert.ok(bDetail.rides.every((r) => r.offer_status === "invited"));
  const detailText = JSON.stringify(bDetail);
  assert.ok(!detailText.includes("100 Oak Street"));
  assert.ok(!detailText.includes("Child A"));

  // ride_series_for_ride works for invited family B.
  const refB = await rpc(b.db, "ride_series_for_ride", {
    p_ride_id: created.ride_ids[0],
  });
  assert.equal(refB.length, 1);
  assert.equal(refB[0].series_id, seriesId);

  // 5. Batch response: Family B cannot use Family A's child or batch-join without children.
  await denied(
    b.db,
    "respond_to_series_invitations",
    {
      p_series_id: seriesId,
      p_family_id: b.family,
      p_accept: true,
      p_child_ids: [ca],
    },
    "PT400",
  );
  await denied(
    b.db,
    "respond_to_series_invitations",
    {
      p_series_id: seriesId,
      p_family_id: b.family,
      p_accept: true,
      p_child_ids: [],
    },
    "PT400",
  );

  // Batch-join the first two rides, leaving the third invited, then decline the third.
  const batchJoin = await rpc(b.db, "respond_to_series_invitations", {
    p_series_id: seriesId,
    p_family_id: b.family,
    p_accept: true,
    p_child_ids: [cb],
    p_ride_ids: [created.ride_ids[0], created.ride_ids[1]],
  });
  assert.equal(batchJoin.updated_count, 2);
  assert.equal(batchJoin.skipped_count, 0);

  const batchDecline = await rpc(b.db, "respond_to_series_invitations", {
    p_series_id: seriesId,
    p_family_id: b.family,
    p_accept: false,
    p_child_ids: [],
  });
  assert.equal(batchDecline.updated_count, 1);

  // Confirm driver on declined ride 2: creator A sees driver details, while B (who declined ride 2) gets them redacted.
  const offer2 = (await rpc(a.db, "ride_offer", { p_id: created.ride_ids[2] }))[0];
  const prop2 = await rpc(a.db, "propose_driver", {
    p_id: crypto.randomUUID(),
    p_ride_id: created.ride_ids[2],
    p_family_id: a.family,
    p_revision: offer2.revision,
    p_driver_id: d.id,
    p_driver_family_id: d.family,
    p_vehicle_id: car,
    p_vehicle_version: 1,
  });
  await rpc(d.db, "accept_driver_proposal", {
    p_id: prop2,
    p_revision: offer2.revision + 1,
    p_available_seats: 3,
    p_restraints: true,
  });
  const aDetailBeforeCancel = await rpc(a.db, "ride_series_detail", {
    p_series_id: seriesId,
  });
  const bDetailBeforeCancel = await rpc(b.db, "ride_series_detail", {
    p_series_id: seriesId,
  });
  assert.ok(aDetailBeforeCancel.rides[2].driver_name);
  assert.equal(bDetailBeforeCancel.rides[2].offer_status, "declined");
  assert.equal(bDetailBeforeCancel.rides[2].driver_name, null);
  assert.equal(bDetailBeforeCancel.rides[2].started, false);
  assert.equal(bDetailBeforeCancel.rides[2].completed, false);

  // 6. Start ride 0 so it becomes frozen; confirm non-creator B cannot cancel series; creator A cancels remaining unstarted rides.
  const offer0 = (await rpc(a.db, "ride_offer", { p_id: created.ride_ids[0] }))[0];
  const prop0 = await rpc(a.db, "propose_driver", {
    p_id: crypto.randomUUID(),
    p_ride_id: created.ride_ids[0],
    p_family_id: a.family,
    p_revision: offer0.revision,
    p_driver_id: d.id,
    p_driver_family_id: d.family,
    p_vehicle_id: car,
    p_vehicle_version: 1,
  });
  const reply0 = { p_id: prop0, p_revision: offer0.revision + 1 };
  await rpc(d.db, "accept_driver_proposal", {
    ...reply0,
    p_available_seats: 3,
    p_restraints: true,
  });
  await rpc(a.db, "consent_for_own_children", {
    ...reply0,
    p_family_id: a.family,
    p_child_ids: [ca],
  });
  await rpc(b.db, "consent_for_own_children", {
    ...reply0,
    p_family_id: b.family,
    p_child_ids: [cb],
  });
  await rpc(a.db, "designate_recipient", {
    p_ride_id: created.ride_ids[0],
    p_child_id: ca,
    p_recipient_id: a.id,
    p_revision: reply0.p_revision,
    p_version: 0,
  });
  await rpc(b.db, "designate_recipient", {
    p_ride_id: created.ride_ids[0],
    p_child_id: cb,
    p_recipient_id: b.id,
    p_revision: reply0.p_revision,
    p_version: 0,
  });
  await rpc(d.db, "record_pickup", {
    p_request_id: crypto.randomUUID(),
    p_ride_id: created.ride_ids[0],
    p_child_id: ca,
    p_revision: reply0.p_revision,
    p_version: 1,
  });

  await denied(
    b.db,
    "cancel_series_rides",
    { p_series_id: seriesId, p_family_id: b.family },
    "PT404",
  );
  const cancelResult = await rpc(a.db, "cancel_series_rides", {
    p_series_id: seriesId,
    p_family_id: a.family,
  });
  assert.equal(cancelResult.cancelled_count, 2);
  assert.equal(cancelResult.skipped_count, 1);

  const finalDetail = await rpc(a.db, "ride_series_detail", { p_series_id: seriesId });
  assert.equal(finalDetail.rides[0].started, true);
  assert.equal(finalDetail.rides[0].cancelled_at, null);
  assert.ok(finalDetail.rides[1].cancelled_at);
  assert.ok(finalDetail.rides[2].cancelled_at);

  // 7. Complete the active trip, then verify removing B from the circle revokes B's access to the series detail.
  await rpc(d.db, "record_pickup", {
    p_request_id: crypto.randomUUID(),
    p_ride_id: created.ride_ids[0],
    p_child_id: cb,
    p_revision: reply0.p_revision,
    p_version: 1,
  });
  for (const childId of [ca, cb]) {
    await rpc(d.db, "report_arrival", {
      p_request_id: crypto.randomUUID(),
      p_ride_id: created.ride_ids[0],
      p_child_id: childId,
      p_revision: reply0.p_revision,
      p_version: 2,
    });
  }
  await rpc(a.db, "confirm_handoff", {
    p_request_id: crypto.randomUUID(),
    p_ride_id: created.ride_ids[0],
    p_child_id: ca,
    p_revision: reply0.p_revision,
    p_version: 3,
  });
  await rpc(b.db, "confirm_handoff", {
    p_request_id: crypto.randomUUID(),
    p_ride_id: created.ride_ids[0],
    p_child_id: cb,
    p_revision: reply0.p_revision,
    p_version: 3,
  });

  await rpc(a.db, "remove_circle_family", {
    p_circle_id: circle,
    p_family_id: b.family,
  });
  await denied(b.db, "ride_series_detail", { p_series_id: seriesId }, "PT404");

  console.log(
    "Ride series real sessions passed: atomic creation, idempotency, privacy, batch join/decline, started-trip preservation on cancel, and membership removal.",
  );
}
