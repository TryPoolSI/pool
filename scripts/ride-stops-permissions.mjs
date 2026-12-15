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

export async function rideStopsPermissionTests(status, sql) {
  const { a, b, d, out, bGuardian, children, circle, car, anon } = await setup(status);
  const [childA, childB] = children;
  const start = Date.now() + 30 * 60_000;

  // Verify internal helpers and rate-limit tables are inaccessible to authenticated users.
  assert.equal(
    sql("select has_table_privilege('authenticated', 'pool_private.ride_stop_optimize_limits', 'SELECT');"),
    "f",
  );
  assert.equal(
    sql("select has_function_privilege('authenticated', 'pool_private.compact_ride_stops(uuid,text)', 'EXECUTE');"),
    "f",
  );
  assert.equal(
    sql("select has_function_privilege('authenticated', 'pool_private.can_reorder_ride_stops(public.rides,uuid)', 'EXECUTE');"),
    "f",
  );

  // Create a ride with multi-stop pickup enabled and creator's initial pickup stop.
  const creatorStopAddress = "101 Creator Oak Ln, Denver, CO";
  const rideId = await rpc(a, "create_ride", {
    p_id: crypto.randomUUID(),
    p_family_id: a.family,
    p_circle_id: circle,
    p_pickup_summary: "West Neighborhood",
    p_destination_summary: "Lincoln Elementary",
    p_pickup: "100 West Ave, Denver, CO",
    p_destination: "1437 Bannock St, Denver, CO",
    p_direction: "outbound",
    p_starts_at: new Date(start).toISOString(),
    p_ends_at: new Date(start + 40 * 60_000).toISOString(),
    p_timezone: "UTC",
    p_child_ids: [childA],
    p_invited_family_ids: [b.family],
    p_multi_stop_pickup: true,
    p_multi_stop_dropoff: false,
    p_pickup_stop_label: "Creator Home",
    p_pickup_stop_address: creatorStopAddress,
  });

  // Direct client writes to ride_stops are denied for everyone (42501); anon cannot read.
  assert.ok((await anon.from("ride_stops").select("*")).error);
  for (const actor of [a, b, d, out]) {
    assert.equal((await actor.db.from("ride_stops").insert({})).error?.code, "42501");
    assert.equal((await actor.db.from("ride_stops").update({ label: "x" }).eq("ride_id", rideId)).error?.code, "42501");
    assert.equal((await actor.db.from("ride_stops").delete().eq("ride_id", rideId)).error?.code, "42501");
  }

  // Coarse ride_offer/ride_offers summaries never expose private stop addresses.
  const offerForB = (await rpc(b, "ride_offer", { p_id: rideId }))[0];
  assert.equal(offerForB.status, "invited");
  assert.doesNotMatch(JSON.stringify(offerForB), /Creator Oak|Creator Home/);

  // Unjoined invitee, outsider, and non-driver see zero ride_stops rows (same RLS as ride_locations).
  for (const actor of [b, out, d]) {
    const rows = await actor.db.from("ride_stops").select("*").eq("ride_id", rideId);
    assert.ifError(rows.error);
    assert.deepEqual(rows.data, [], "ride_stops must stay hidden before joining or driver confirmation");
    await denied(actor, "save_ride_stop", {
      p_ride_id: rideId,
      p_family_id: actor.family,
      p_kind: "pickup",
      p_label: "Unauthorized",
      p_address: "999 Blocked Rd",
    }, "PT404");
    await denied(actor, "ride_stops_optimization_context", {
      p_ride_id: rideId,
      p_kind: "pickup",
    }, "PT404");
  }

  // Creator sees their initial pickup stop.
  const creatorInitial = await a.db
    .from("ride_stops")
    .select("id,stop_order,kind,family_id,child_id,label,address")
    .eq("ride_id", rideId)
    .order("stop_order");
  assert.ifError(creatorInitial.error);
  assert.equal(creatorInitial.data.length, 1);
  assert.equal(creatorInitial.data[0].stop_order, 1);
  assert.equal(creatorInitial.data[0].label, "Creator Home");
  assert.equal(creatorInitial.data[0].address, creatorStopAddress);
  const stopAId = creatorInitial.data[0].id;

  // Proposed-only driver still cannot read ride_stops or reorder/optimize.
  const proposal = await rpc(a, "propose_driver", {
    p_id: crypto.randomUUID(),
    p_ride_id: rideId,
    p_family_id: a.family,
    p_revision: 1,
    p_driver_id: d.id,
    p_driver_family_id: d.family,
    p_vehicle_id: car,
    p_vehicle_version: 1,
  });
  assert.deepEqual((await d.db.from("ride_stops").select("*").eq("ride_id", rideId)).data, []);
  await denied(d, "reorder_ride_stops", { p_ride_id: rideId, p_kind: "pickup", p_stop_ids: [stopAId] }, "PT404");
  await denied(d, "ride_stops_optimization_context", { p_ride_id: rideId, p_kind: "pickup" }, "PT404");

  // Family B joins the ride -> now can read stops and add their own pickup + child-specific drop-off stop.
  const revAfterJoin = await rpc(b, "respond_to_ride_invitation", {
    p_ride_id: rideId,
    p_family_id: b.family,
    p_revision: 2,
    p_accept: true,
    p_child_ids: [childB],
  });
  assert.equal((await b.db.from("ride_stops").select("id").eq("ride_id", rideId)).data.length, 1);

  // Cannot attach another family's child to own stop.
  await denied(b, "save_ride_stop", {
    p_ride_id: rideId,
    p_family_id: b.family,
    p_kind: "pickup",
    p_label: "Bad child",
    p_address: "202 Pine St, Denver, CO",
    p_child_id: childA,
  }, "PT400");

  // Family B saves their pickup stop (appended as stop_order 2).
  const stopBId = await rpc(b, "save_ride_stop", {
    p_ride_id: rideId,
    p_family_id: b.family,
    p_kind: "pickup",
    p_label: "Family B Home",
    p_address: "202 Pine St, Denver, CO",
  });
  // Family B enables multi-stop drop-off by saving a child-specific drop-off stop.
  const dropoffBId = await rpc(b, "save_ride_stop", {
    p_ride_id: rideId,
    p_family_id: b.family,
    p_kind: "dropoff",
    p_label: "Soccer Field",
    p_address: "500 Field Way, Denver, CO",
    p_child_id: childB,
    p_enable_multi_stop: true,
  });
  assert.ok(stopBId && dropoffBId);

  // Non-creator joined family (b and bGuardian) cannot reorder stops, optimize, or remove creator's stop.
  await denied(b, "reorder_ride_stops", {
    p_ride_id: rideId,
    p_kind: "pickup",
    p_stop_ids: [stopBId, stopAId],
  }, "PT404");
  await denied(b, "ride_stops_optimization_context", {
    p_ride_id: rideId,
    p_kind: "pickup",
  }, "PT404");
  await denied(b, "remove_ride_stop", { p_ride_id: rideId, p_stop_id: stopAId }, "PT404");
  await denied(b, "set_ride_multi_stop", {
    p_ride_id: rideId,
    p_family_id: b.family,
    p_multi_stop_pickup: false,
    p_multi_stop_dropoff: false,
  }, "PT404");

  // Creator cannot disable multi-stop pickup while Family B has a pickup stop.
  await denied(a, "set_ride_multi_stop", {
    p_ride_id: rideId,
    p_family_id: a.family,
    p_multi_stop_pickup: false,
    p_multi_stop_dropoff: true,
  }, "PT409");

  // Creator CAN reorder stops and request optimization context.
  await denied(a, "reorder_ride_stops", {
    p_ride_id: rideId,
    p_kind: "pickup",
    p_stop_ids: [stopAId],
  }, "PT409");
  await rpc(a, "reorder_ride_stops", {
    p_ride_id: rideId,
    p_kind: "pickup",
    p_stop_ids: [stopBId, stopAId],
  });
  const afterCreatorReorder = await a.db
    .from("ride_stops")
    .select("id,stop_order")
    .eq("ride_id", rideId)
    .eq("kind", "pickup")
    .order("stop_order");
  assert.deepEqual(afterCreatorReorder.data, [
    { id: stopBId, stop_order: 1 },
    { id: stopAId, stop_order: 2 },
  ]);

  // Optimization context contains ONLY stop IDs, stopOrder, addresses, and anchor — never child/family/user names or IDs.
  const optContext = await rpc(a, "ride_stops_optimization_context", {
    p_ride_id: rideId,
    p_kind: "pickup",
    p_reserve: true,
  });
  assert.equal(optContext.kind, "pickup");
  assert.equal(optContext.anchor, "1437 Bannock St, Denver, CO");
  assert.equal(optContext.retryAfterSeconds, 0);
  assert.deepEqual(
    optContext.stops.map(({ id, stopOrder, address }) => ({ id, stopOrder, address })),
    [
      { id: stopBId, stopOrder: 1, address: "202 Pine St, Denver, CO" },
      { id: stopAId, stopOrder: 2, address: creatorStopAddress },
    ],
  );
  for (const stop of optContext.stops) {
    assert.deepEqual(Object.keys(stop).sort(), ["address", "id", "stopOrder"]);
  }
  // Immediate second reserved call hits per-viewer cooldown without leaking addresses.
  const limited = await rpc(a, "ride_stops_optimization_context", {
    p_ride_id: rideId,
    p_kind: "pickup",
    p_reserve: true,
  });
  assert.ok(limited.retryAfterSeconds > 0 && limited.retryAfterSeconds <= 15);
  assert.deepEqual(limited.stops, []);
  assert.equal(limited.anchor, null);

  // Driver confirms -> now confirmed driver CAN read stops, reorder stops, and read optimization context.
  assert.equal(
    await rpc(d, "accept_driver_proposal", {
      p_id: proposal,
      p_revision: 2,
      p_available_seats: 3,
      p_restraints: true,
    }),
    "confirmed",
  );
  const driverView = await d.db
    .from("ride_stops")
    .select("id,stop_order,kind")
    .eq("ride_id", rideId)
    .eq("kind", "pickup")
    .order("stop_order");
  assert.equal(driverView.data.length, 2);
  await rpc(d, "reorder_ride_stops", {
    p_ride_id: rideId,
    p_kind: "pickup",
    p_stop_ids: [stopAId, stopBId],
  });
  const driverOpt = await rpc(d, "ride_stops_optimization_context", {
    p_ride_id: rideId,
    p_kind: "pickup",
    p_reserve: false,
  });
  assert.deepEqual(driverOpt.stops.map((s) => s.id), [stopAId, stopBId]);

  // Confirmed driver from another family cannot delete Family B's stop.
  await denied(d, "remove_ride_stop", { p_ride_id: rideId, p_stop_id: stopBId }, "PT404");

  // Co-guardian in Family B CAN update/remove Family B's stop.
  await rpc(bGuardian, "remove_ride_stop", { p_ride_id: rideId, p_stop_id: dropoffBId });
  assert.equal(
    (await a.db.from("ride_stops").select("id").eq("ride_id", rideId).eq("kind", "dropoff")).data.length,
    0,
  );

  // Family B withdraws -> their stops are automatically removed and remaining stops stay compacted (1..N);
  // withdrawn Family B immediately loses SELECT visibility on ride_stops.
  await rpc(b, "set_own_ride_riders", {
    p_ride_id: rideId,
    p_family_id: b.family,
    p_revision: revAfterJoin,
    p_child_ids: [],
  });
  assert.deepEqual((await b.db.from("ride_stops").select("*").eq("ride_id", rideId)).data, []);
  const afterWithdraw = await a.db
    .from("ride_stops")
    .select("id,stop_order")
    .eq("ride_id", rideId)
    .eq("kind", "pickup")
    .order("stop_order");
  assert.deepEqual(afterWithdraw.data, [{ id: stopAId, stop_order: 1 }]);

  // Rejoin Family B and add a stop before starting the trip.
  await rpc(b, "respond_to_ride_invitation", {
    p_ride_id: rideId,
    p_family_id: b.family,
    p_revision: revAfterJoin,
    p_accept: true,
    p_child_ids: [childB],
  });
  const stopB2Id = await rpc(b, "save_ride_stop", {
    p_ride_id: rideId,
    p_family_id: b.family,
    p_kind: "pickup",
    p_label: "Family B Rejoined",
    p_address: "204 Pine St, Denver, CO",
  });

  // Start the trip (first pickup) -> stops freeze (PT423) while remaining readable to driver & joined families.
  await rpc(a, "designate_recipient", {
    p_ride_id: rideId,
    p_child_id: childA,
    p_revision: revAfterJoin,
    p_version: 0,
    p_recipient_id: a.id,
  });
  await rpc(b, "designate_recipient", {
    p_ride_id: rideId,
    p_child_id: childB,
    p_revision: revAfterJoin,
    p_version: 0,
    p_recipient_id: b.id,
  });
  await rpc(d, "record_pickup", {
    p_ride_id: rideId,
    p_child_id: childA,
    p_revision: revAfterJoin,
    p_version: 1,
    p_request_id: crypto.randomUUID(),
  });
  await denied(a, "reorder_ride_stops", {
    p_ride_id: rideId,
    p_kind: "pickup",
    p_stop_ids: [stopB2Id, stopAId],
  }, "PT423");
  await denied(b, "save_ride_stop", {
    p_ride_id: rideId,
    p_family_id: b.family,
    p_kind: "pickup",
    p_label: "Too late",
    p_address: "999 Late St",
  }, "PT423");
  await denied(b, "remove_ride_stop", { p_ride_id: rideId, p_stop_id: stopB2Id }, "PT423");
  await denied(d, "ride_stops_optimization_context", { p_ride_id: rideId, p_kind: "pickup" }, "PT423");
  assert.equal((await d.db.from("ride_stops").select("id").eq("ride_id", rideId)).data.length, 2);

  // Complete the first trip so driver d can accept a subsequent ride (and verify completed-driver read access).
  await rpc(d, "record_pickup", {
    p_ride_id: rideId,
    p_child_id: childB,
    p_revision: revAfterJoin,
    p_version: 1,
    p_request_id: crypto.randomUUID(),
  });
  await rpc(d, "report_arrival", {
    p_ride_id: rideId,
    p_child_id: childA,
    p_revision: revAfterJoin,
    p_version: 2,
    p_request_id: crypto.randomUUID(),
  });
  await rpc(d, "report_arrival", {
    p_ride_id: rideId,
    p_child_id: childB,
    p_revision: revAfterJoin,
    p_version: 2,
    p_request_id: crypto.randomUUID(),
  });
  await rpc(a, "confirm_handoff", {
    p_ride_id: rideId,
    p_child_id: childA,
    p_revision: revAfterJoin,
    p_version: 3,
    p_request_id: crypto.randomUUID(),
  });
  await rpc(b, "confirm_handoff", {
    p_ride_id: rideId,
    p_child_id: childB,
    p_revision: revAfterJoin,
    p_version: 3,
    p_request_id: crypto.randomUUID(),
  });
  assert.equal((await d.db.from("ride_stops").select("id").eq("ride_id", rideId)).data.length, 2);

  // Cancelled ride denies stop mutations (PT409) and hides stops from non-riding driver (same as ride_locations).
  const cancelRideId = await rpc(a, "create_ride", {
    p_id: crypto.randomUUID(),
    p_family_id: a.family,
    p_circle_id: circle,
    p_pickup_summary: "North",
    p_destination_summary: "South",
    p_pickup: "10 North St, Denver, CO",
    p_destination: "20 South St, Denver, CO",
    p_direction: "outbound",
    p_starts_at: new Date(start + 120 * 60_000).toISOString(),
    p_ends_at: new Date(start + 160 * 60_000).toISOString(),
    p_timezone: "UTC",
    p_child_ids: [childA],
    p_invited_family_ids: [],
    p_multi_stop_pickup: true,
    p_pickup_stop_label: "North Stop",
    p_pickup_stop_address: "10 North St, Denver, CO",
  });
  const cancelProposal = await rpc(a, "propose_driver", {
    p_id: crypto.randomUUID(),
    p_ride_id: cancelRideId,
    p_family_id: a.family,
    p_revision: 1,
    p_driver_id: d.id,
    p_driver_family_id: d.family,
    p_vehicle_id: car,
    p_vehicle_version: 1,
  });
  await rpc(d, "accept_driver_proposal", {
    p_id: cancelProposal,
    p_revision: 2,
    p_available_seats: 3,
    p_restraints: true,
  });
  assert.equal((await d.db.from("ride_stops").select("id").eq("ride_id", cancelRideId)).data.length, 1);
  await rpc(a, "cancel_ride", { p_ride_id: cancelRideId, p_family_id: a.family, p_revision: 2 });
  assert.deepEqual((await d.db.from("ride_stops").select("*").eq("ride_id", cancelRideId)).data, []);
  await denied(a, "save_ride_stop", {
    p_ride_id: cancelRideId,
    p_family_id: a.family,
    p_kind: "pickup",
    p_label: "After cancel",
    p_address: "11 North St, Denver, CO",
  }, "PT409");

  console.log("Ride stops permissions passed: RLS parity with ride_locations, creator/driver reorder scope, optimization privacy, withdrawal cleanup, trip freeze, and cancel guards.");
}
