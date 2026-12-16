import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { hoursFrom, upcomingRideStart } from "./auth-test-dates.mjs";

function fixtures(status) {
  assert.equal(status.API_URL, "http://127.0.0.1:55321");
  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const client = () =>
    createClient(
      status.API_URL,
      status.PUBLISHABLE_KEY || status.ANON_KEY,
      options,
    );
  const admin = createClient(status.API_URL, status.SERVICE_ROLE_KEY, options);
  async function user(label) {
    const email = `balance-${label}-${crypto.randomUUID()}@example.test`;
    const password = `Pool-${crypto.randomUUID()}!`;
    const created = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    assert.ifError(created.error);
    const db = client();
    assert.ifError((await db.auth.signInWithPassword({ email, password })).error);
    return { db, id: created.data.user.id, email };
  }
  return { client, user };
}

async function ok(db, name, args) {
  const result = await db.rpc(name, args);
  assert.ifError(result.error);
  return result.data;
}

async function denied(db, name, args, code) {
  const result = await db.rpc(name, args);
  assert.ok(result.error, `${name} must deny`);
  if (code) assert.equal(result.error.code, code, `${name}: ${result.error.message}`);
}

const childArgs = (family, name, seat = "standard") => ({
  p_id: crypto.randomUUID(),
  p_family_id: family,
  p_display_name: name,
  p_seat_requirement: seat,
  p_revision: 0,
});

const vehicleArgs = (label, seats = 4) => ({
  p_id: crypto.randomUUID(),
  p_label: label,
  p_passenger_seats: seats,
  p_version: 0,
  p_retire: false,
});

const rideArgs = (family, circle, children, invited, start, end) => ({
  p_id: crypto.randomUUID(),
  p_family_id: family,
  p_circle_id: circle,
  p_pickup_summary: "Neighborhood",
  p_destination_summary: "Field",
  p_pickup: "101 Oak St",
  p_destination: "202 Park Ave",
  p_direction: "outbound",
  p_starts_at: start,
  p_ends_at: end,
  p_timezone: "America/Denver",
  p_child_ids: children,
  p_invited_family_ids: invited,
});

export async function drivingBalancePermissionTests(status, sql) {
  const { client, user } = fixtures(status);
  const [a, b, c, outsider] = await Promise.all(
    ["a", "b", "c", "outsider"].map(user),
  );

  // Names deliberately out of creation order to verify neutral alphabetical sort.
  const fa = await ok(a.db, "create_family", {
    p_name: "Zebra Family",
    p_display_name: "Alice A",
  });
  const fb = await ok(b.db, "create_family", {
    p_name: "Alpha Family",
    p_display_name: "Ben B",
  });
  const fc = await ok(c.db, "create_family", {
    p_name: "Middle Family",
    p_display_name: "Cara C",
  });
  await ok(outsider.db, "create_family", {
    p_name: "Outside Family",
    p_display_name: "Owen O",
  });

  const circle = await ok(a.db, "create_circle", {
    p_family_id: fa,
    p_name: "Soccer Circle",
  });

  for (const [person, family] of [
    [b, fb],
    [c, fc],
  ]) {
    const inv = (
      await ok(a.db, "create_invitation", {
        p_kind: "circle",
        p_scope_id: circle,
        p_email: person.email,
      })
    )[0];
    await ok(person.db, "accept_invitation", {
      p_kind: "circle",
      p_token: inv.token,
      p_family_id: family,
      p_display_name: "Adult",
    });
  }

  const ca = await ok(a.db, "save_own_child", childArgs(fa, "Child A", "booster"));
  const cb1 = await ok(b.db, "save_own_child", childArgs(fb, "Child B1", "standard"));
  const cb2 = await ok(b.db, "save_own_child", childArgs(fb, "Child B2", "child-seat"));
  const cc = await ok(c.db, "save_own_child", childArgs(fc, "Child C", "standard"));

  const carA = await ok(a.db, "save_vehicle", vehicleArgs("A Van", 4));
  const smallCarA = await ok(a.db, "save_vehicle", vehicleArgs("A Coupe", 2));
  const carB = await ok(b.db, "save_vehicle", vehicleArgs("B Wagon", 5));
  const carC = await ok(c.db, "save_vehicle", vehicleArgs("C Sedan", 4));

  // Unauthenticated access is denied.
  const anon = client();
  await denied(anon, "circle_driving_balance", { p_circle_id: circle, p_days: 30 });
  await denied(anon, "claim_open_drives", {
    p_ride_ids: [crypto.randomUUID()],
    p_ride_revisions: [1],
    p_vehicle_id: carA,
    p_vehicle_version: 1,
    p_restraints: true,
  });

  // Validation and outsider denial on circle_driving_balance.
  for (const badDays of [0, -30, 7, 60, 365]) {
    await denied(
      a.db,
      "circle_driving_balance",
      { p_circle_id: circle, p_days: badDays },
      "PT400",
    );
  }
  await denied(
    outsider.db,
    "circle_driving_balance",
    { p_circle_id: circle, p_days: 30 },
    "PT404",
  );

  // Create rides at distinct non-overlapping upcoming times.
  const baseStart = upcomingRideStart();
  async function makeRide(hourOffset, childrenA = [ca], joinB = [cb1]) {
    const ride = await ok(
      a.db,
      "create_ride",
      rideArgs(
        fa,
        circle,
        childrenA,
        [fb, fc],
        hoursFrom(baseStart, hourOffset),
        hoursFrom(baseStart, hourOffset + 1),
      ),
    );
    if (joinB.length) {
      await ok(b.db, "respond_to_ride_invitation", {
        p_ride_id: ride,
        p_family_id: fb,
        p_revision: 1,
        p_accept: true,
        p_child_ids: joinB,
      });
    }
    return ride;
  }

  // Completed ride within 30 days (driven by Alpha Family / B)
  // and completed ride 45 days ago (driven by Zebra Family / A).
  const completedRecent = await makeRide(2, [ca], [cb1]);
  const completedOlder = await makeRide(5, [ca], [cb1]);

  // Claim completedRecent as B, then complete handoffs.
  const recentClaim = await ok(b.db, "claim_open_drives", {
    p_ride_ids: [completedRecent],
    p_ride_revisions: [2],
    p_vehicle_id: carB,
    p_vehicle_version: 1,
    p_restraints: true,
  });
  assert.equal(recentClaim.length, 1);
  assert.equal(recentClaim[0].status, "claimed");
  assert.equal(recentClaim[0].reason, null);
  assert.ok(recentClaim[0].proposal_id);

  // Claim completedOlder as A.
  const olderClaim = await ok(a.db, "claim_open_drives", {
    p_ride_ids: [completedOlder],
    p_ride_revisions: [2],
    p_vehicle_id: carA,
    p_vehicle_version: 1,
    p_restraints: true,
  });
  assert.equal(olderClaim[0].status, "claimed");

  // Complete both trips via handoff commands.
  async function completeRide(rideId, driverDb) {
    const offer = (await ok(a.db, "ride_offer", { p_id: rideId }))[0];
    await ok(a.db, "designate_recipient", {
      p_ride_id: rideId,
      p_child_id: ca,
      p_recipient_id: a.id,
      p_revision: offer.revision,
      p_version: 0,
    });
    await ok(b.db, "designate_recipient", {
      p_ride_id: rideId,
      p_child_id: cb1,
      p_recipient_id: b.id,
      p_revision: offer.revision,
      p_version: 0,
    });
    await ok(driverDb, "record_pickup", {
      p_request_id: crypto.randomUUID(),
      p_ride_id: rideId,
      p_child_id: ca,
      p_revision: offer.revision,
      p_version: 1,
    });
    await ok(driverDb, "record_pickup", {
      p_request_id: crypto.randomUUID(),
      p_ride_id: rideId,
      p_child_id: cb1,
      p_revision: offer.revision,
      p_version: 1,
    });
    await ok(driverDb, "report_arrival", {
      p_request_id: crypto.randomUUID(),
      p_ride_id: rideId,
      p_child_id: ca,
      p_revision: offer.revision,
      p_version: 2,
    });
    await ok(driverDb, "report_arrival", {
      p_request_id: crypto.randomUUID(),
      p_ride_id: rideId,
      p_child_id: cb1,
      p_revision: offer.revision,
      p_version: 2,
    });
    await ok(a.db, "confirm_handoff", {
      p_request_id: crypto.randomUUID(),
      p_ride_id: rideId,
      p_child_id: ca,
      p_revision: offer.revision,
      p_version: 3,
    });
    await ok(b.db, "confirm_handoff", {
      p_request_id: crypto.randomUUID(),
      p_ride_id: rideId,
      p_child_id: cb1,
      p_revision: offer.revision,
      p_version: 3,
    });
  }
  await completeRide(completedRecent, b.db);
  await completeRide(completedOlder, a.db);

  // Backdate completedOlder's trip to 45 days ago so it appears in 90d only.
  sql(
    `update public.ride_trips set started_at = now() - interval '46 days', completed_at = now() - interval '45 days' where ride_id = '${completedOlder}';`,
  );

  // Create upcoming uncovered rides for capacity, overlap, and batch tests.
  const openSmall = await makeRide(10, [ca], [cb1]); // 2 riders
  const openLarge = await makeRide(13, [ca], [cb1, cb2]); // 3 riders
  const openOverlap = await makeRide(10, [ca], [cb1]); // overlaps openSmall

  // Check 30-day and 90-day balance views: alphabetical order, neutral keys, accurate counts.
  const balance30 = await ok(a.db, "circle_driving_balance", {
    p_circle_id: circle,
    p_days: 30,
  });
  assert.deepEqual(
    balance30.map((row) => ({
      family_name: row.family_name,
      completed_drives: row.completed_drives,
      upcoming_uncovered_rides: row.upcoming_uncovered_rides,
      window_days: row.window_days,
    })),
    [
      { family_name: "Alpha Family", completed_drives: 1, upcoming_uncovered_rides: 3, window_days: 30 },
      { family_name: "Middle Family", completed_drives: 0, upcoming_uncovered_rides: 3, window_days: 30 },
      { family_name: "Zebra Family", completed_drives: 0, upcoming_uncovered_rides: 3, window_days: 30 },
    ],
  );
  // Neutral payload check: no rank, score, percentage, or badge columns.
  for (const key of Object.keys(balance30[0])) {
    assert.ok(
      ["family_id", "family_name", "completed_drives", "upcoming_uncovered_rides", "window_days"].includes(key),
      `Unexpected non-neutral key ${key}`,
    );
  }

  const balance90 = await ok(b.db, "circle_driving_balance", {
    p_circle_id: circle,
    p_days: 90,
  });
  assert.deepEqual(
    balance90.map((row) => [row.family_name, row.completed_drives]),
    [
      ["Alpha Family", 1],
      ["Middle Family", 0],
      ["Zebra Family", 1],
    ],
  );

  // Batch claim validation & error checks.
  await denied(
    a.db,
    "claim_open_drives",
    {
      p_ride_ids: [],
      p_ride_revisions: [],
      p_vehicle_id: carA,
      p_vehicle_version: 1,
      p_restraints: true,
    },
    "PT400",
  );
  await denied(
    a.db,
    "claim_open_drives",
    {
      p_ride_ids: [openSmall, openSmall],
      p_ride_revisions: [2, 2],
      p_vehicle_id: carA,
      p_vehicle_version: 1,
      p_restraints: true,
    },
    "PT400",
  );
  await denied(
    a.db,
    "claim_open_drives",
    {
      p_ride_ids: [openSmall, openLarge],
      p_ride_revisions: [2],
      p_vehicle_id: carA,
      p_vehicle_version: 1,
      p_restraints: true,
    },
    "PT400",
  );
  await denied(
    a.db,
    "claim_open_drives",
    {
      p_ride_ids: [openSmall],
      p_ride_revisions: [2],
      p_vehicle_id: carA,
      p_vehicle_version: 1,
      p_restraints: false,
    },
    "PT422",
  );
  // Unowned vehicle denied.
  await denied(
    a.db,
    "claim_open_drives",
    {
      p_ride_ids: [openSmall],
      p_ride_revisions: [2],
      p_vehicle_id: carB,
      p_vehicle_version: 1,
      p_restraints: true,
    },
    "PT404",
  );
  // Stale vehicle version denied.
  await denied(
    a.db,
    "claim_open_drives",
    {
      p_ride_ids: [openSmall],
      p_ride_revisions: [2],
      p_vehicle_id: carA,
      p_vehicle_version: 2,
      p_restraints: true,
    },
    "PT409",
  );

  // Stale ride revision is skipped rather than claiming changed riders/restraints.
  const staleRevisionBatch = await ok(a.db, "claim_open_drives", {
    p_ride_ids: [openSmall],
    p_ride_revisions: [1],
    p_vehicle_id: smallCarA,
    p_vehicle_version: 1,
    p_restraints: true,
  });
  assert.deepEqual(
    staleRevisionBatch.map((row) => ({
      ride_id: row.ride_id,
      status: row.status,
      reason: row.reason,
    })),
    [{ ride_id: openSmall, status: "skipped", reason: "ride_changed" }],
  );

  // Per-ride capacity & time-overlap skipping without failing the batch:
  // smallCarA has 2 seats -> openLarge (3 riders) is skipped (insufficient_seats),
  // and because rides are processed in deterministic UUID order, exactly one of
  // the two overlapping rides (openSmall, openOverlap) is claimed while the
  // other is skipped (driver_unavailable).
  const batchCapacity = await ok(a.db, "claim_open_drives", {
    p_ride_ids: [openSmall, openLarge, openOverlap],
    p_ride_revisions: [2, 2, 2],
    p_vehicle_id: smallCarA,
    p_vehicle_version: 1,
    p_restraints: true,
  });
  assert.deepEqual(
    batchCapacity.map((row) => row.ride_id),
    [openSmall, openLarge, openOverlap],
  );
  assert.deepEqual(
    {
      ride_id: batchCapacity[1].ride_id,
      status: batchCapacity[1].status,
      reason: batchCapacity[1].reason,
    },
    { ride_id: openLarge, status: "skipped", reason: "insufficient_seats" },
  );
  const overlapRows = [batchCapacity[0], batchCapacity[2]];
  const claimedOverlapRows = overlapRows.filter(
    (row) => row.status === "claimed" && row.reason === null,
  );
  const skippedOverlapRows = overlapRows.filter(
    (row) => row.status === "skipped" && row.reason === "driver_unavailable",
  );
  assert.equal(claimedOverlapRows.length, 1);
  assert.equal(skippedOverlapRows.length, 1);
  const claimedOverlapRide = claimedOverlapRows[0].ride_id;

  // Already-covered ride is skipped while remaining open ride succeeds.
  const batchAlreadyCovered = await ok(b.db, "claim_open_drives", {
    p_ride_ids: [claimedOverlapRide, openLarge],
    p_ride_revisions: [2, 2],
    p_vehicle_id: carB,
    p_vehicle_version: 1,
    p_restraints: true,
  });
  assert.deepEqual(
    batchAlreadyCovered.map((row) => ({
      ride_id: row.ride_id,
      status: row.status,
      reason: row.reason,
    })),
    [
      { ride_id: claimedOverlapRide, status: "skipped", reason: "already_covered" },
      { ride_id: openLarge, status: "claimed", reason: null },
    ],
  );

  // Concurrent claim race across two rides in opposite orders: no deadlock,
  // each ride is claimed once and the loser sees skipped/already_covered.
  const race1 = await makeRide(20, [ca], [cb1]);
  const race2 = await makeRide(24, [ca], [cb1]);
  const [raceA, raceB] = await Promise.all([
    a.db.rpc("claim_open_drives", {
      p_ride_ids: [race1, race2],
      p_ride_revisions: [2, 2],
      p_vehicle_id: carA,
      p_vehicle_version: 1,
      p_restraints: true,
    }),
    b.db.rpc("claim_open_drives", {
      p_ride_ids: [race2, race1],
      p_ride_revisions: [2, 2],
      p_vehicle_id: carB,
      p_vehicle_version: 1,
      p_restraints: true,
    }),
  ]);
  assert.ifError(raceA.error);
  assert.ifError(raceB.error);
  const allRaceRows = [...raceA.data, ...raceB.data];
  for (const rideId of [race1, race2]) {
    const rows = allRaceRows.filter((r) => r.ride_id === rideId);
    assert.equal(rows.filter((r) => r.status === "claimed").length, 1, `ride ${rideId} claimed once`);
    assert.equal(
      rows.filter((r) => r.status === "skipped" && r.reason === "already_covered").length,
      1,
      `ride ${rideId} skipped for loser`,
    );
  }

  // Removed-member denial: C joins a ride, then is removed from the circle.
  const memberTestRide = await makeRide(30, [ca], [cb1]);
  await ok(c.db, "respond_to_ride_invitation", {
    p_ride_id: memberTestRide,
    p_family_id: fc,
    p_revision: 2,
    p_accept: true,
    p_child_ids: [cc],
  });
  await ok(a.db, "remove_circle_family", {
    p_circle_id: circle,
    p_family_id: fc,
  });
  await denied(
    c.db,
    "circle_driving_balance",
    { p_circle_id: circle, p_days: 30 },
    "PT404",
  );
  await denied(
    c.db,
    "claim_open_drives",
    {
      p_ride_ids: [memberTestRide],
      p_ride_revisions: [3],
      p_vehicle_id: carC,
      p_vehicle_version: 1,
      p_restraints: true,
    },
    "PT404",
  );
  // Active members no longer see the removed family in circle_driving_balance.
  const afterRemoval = await ok(a.db, "circle_driving_balance", {
    p_circle_id: circle,
    p_days: 30,
  });
  assert.deepEqual(
    afterRemoval.map((row) => row.family_name),
    ["Alpha Family", "Zebra Family"],
  );

  console.log("Driving balance and batch claim permission checks passed.");
}
