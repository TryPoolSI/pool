import { Fields } from "../src/services/fields.ts";
import { familyChildrenKey } from "../src/services/family-children.ts";
import assert from "node:assert/strict";
import test, { after, beforeEach, mock } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import { registerAuthTestLoader } from "./auth-test-loader.mjs";
const loader = registerAuthTestLoader();
let authenticated = true;
const rpc = mock.fn(async () => ({ data: "saved-id", error: null }));
const queryClient = new QueryClient();
// Children on the ride who already have someone named to meet them.
let named = [];
const reads = [];
function from(table) {
  const read = { table, filters: {} };
  reads.push(read);
  const query = {
    select: () => query,
    eq: (column, value) => ((read.filters[column] = value), query),
    in: (column, value) => ((read.filters[column] = value), query),
    then: (resolve, reject) =>
      Promise.resolve({
        data: named.map((child_id) => ({ child_id })),
        error: null,
      }).then(resolve, reject),
  };
  return query;
}
mock.module(new URL("../src/lib/supabase/client.ts", import.meta.url).href, {
  exports: {
    createClient: async () => ({
      auth: {
        getSession: async () => ({ data: { session: { user: { id: "actor" }, access_token: "actor-token" } } }),
        getUser: async () => ({
          data: {
            user: authenticated
              ? {
                  id: "actor",
                  email: "adult@example.test",
                  email_confirmed_at: "yes",
                }
              : null,
          },
          error: null,
        }),
      },
      rpc: (...args) => Object.assign(rpc(...args), { setHeader: (...header) => headers.push(header) }),
      from,
    }),
  },
});
mock.module(new URL("../src/services/cache.ts", import.meta.url).href, {
  exports: { queryClient, revalidatePath: mock.fn() },
});
const { rideAction } = await import("../src/services/ride-actions.ts");
loader.deregister();
after(() => mock.restoreAll());
const family = crypto.randomUUID(),
  child = crypto.randomUUID(),
  ride = crypto.randomUUID();
const headers = [];
const rideFields = {
  command: "createRide",
  family_id: family,
  circle_id: crypto.randomUUID(),
  ride_id: ride,
  pickup_summary: "Area A",
  destination_summary: "Area B",
  timezone: "America/Denver",
  direction: "outbound",
  child_ids: [child],
};
const fields = {
  ...rideFields,
  pickup: "101 Private",
  destination: "202 Private",
  starts_local: "2027-11-07T01:30",
  ends_local: "2027-11-07T02:30",
  start_occurrence: "earlier",
  end_occurrence: "reject",
};
function form(values) {
  const data = new Fields();
  for (const [key, value] of Object.entries(values))
    for (const item of Array.isArray(value) ? value : [value])
      data.append(key, item);
  return data;
}
beforeEach(() => {
  authenticated = true;
  named = [];
  reads.length = 0;
  queryClient.clear();
  rpc.mock.resetCalls();
  headers.length = 0;
  rpc.mock.mockImplementation(async (name, args) => ({ data: name === "create_ride" ? args.p_id : "saved-id", error: null }));
});
test("every ride action authenticates and ignores supplied actor or previous success", async () => {
  authenticated = false;
  for (const command of [
    "saveOwnChild",
    "createRide",
    "respondToRideInvitation",
    "setOwnRideRiders",
    "cancelRide",
  ])
    assert.match(
      (await rideAction({ message: "Saved" }, form({ ...fields, command })))
        .error,
      /Sign in/,
    );
  assert.equal(rpc.mock.callCount(), 0);
});
test("create uses explicit zone, stable request ID, own context and public-session RPC", async () => {
  const result = await rideAction({}, form({ ...fields, created_by: "spoof" }));
  assert.equal(result.path, `/app/rides/${ride}`);
  const [name, args] = rpc.mock.calls[0].arguments;
  assert.equal(name, "create_ride");
  assert.equal(args.p_starts_at, "2027-11-07T07:30:00.000Z");
  assert.equal(args.p_ends_at, "2027-11-07T09:30:00.000Z");
  assert.equal(args.p_id, ride);
  assert.equal(args.p_family_id, family);
  assert.equal(Object.hasOwn(args, "p_created_by"), false);
});
test("create distinguishes a conflict from an uncertain response before naming recipients", async () => {
  for (const [response, message] of [
    [{ data: crypto.randomUUID(), error: null }, /may have been saved.*Schedule/],
    [{ data: null, error: { code: "", message: "Network error" }, status: 0 }, /may have been saved.*Schedule/],
    [{ data: null, error: { code: "PT409" } }, /already have been saved with different details/],
  ]) {
    rpc.mock.resetCalls();
    rpc.mock.mockImplementation(async () => response);
    const result = await rideAction({}, { ...fields, ride_id: ride.toUpperCase() });
    assert.match(result.error, message);
    assert.equal(result.path, undefined);
    assert.equal(rpc.mock.callCount(), 1);
    assert.equal(rpc.mock.calls[0].arguments[1].p_id, ride);
    assert.deepEqual(reads, []);
  }
});
test("reuse requires future pickup and the opening account while ordinary creation still accepts past times", async () => {
  const past = { ...fields, starts_local: "2000-01-01T12:00", ends_local: "2000-01-01T13:00" };
  assert.match((await rideAction({}, past, "actor")).error, /pickup time in the future/);
  assert.match((await rideAction({}, fields, "different account")).error, /Sign in/);
  assert.equal(rpc.mock.callCount(), 0);
  assert.equal((await rideAction({}, past)).path, `/app/rides/${ride}`);

  const future = { ...fields, starts_local: "2099-01-01T12:00", ends_local: "2099-01-01T13:00" };
  assert.equal((await rideAction({}, future, "actor")).path, `/app/rides/${ride}`);
  assert.deepEqual(headers, [["Authorization", "Bearer actor-token"]]);
});
test("closed daylight-saving controls default to rejecting repeated hours", async () => {
  const draft = {
    ...fields,
    start_occurrence: undefined,
    end_occurrence: undefined,
  };
  const repeated = await rideAction({}, draft);
  assert.match(repeated.error, /occurs twice/);
  assert.equal(rpc.mock.callCount(), 0);

  const result = await rideAction({}, { ...draft, starts_local: "2027-11-07T00:30" });
  assert.equal(result.path, `/app/rides/${ride}`);
  const [, args] = rpc.mock.calls[0].arguments;
  assert.equal(args.p_starts_at, "2027-11-07T06:30:00.000Z");
});
test("planner wall times require an explicit occurrence for each repeated endpoint", async () => {
  const draft = {
    ...rideFields,
    date: "2027-11-07",
    starts_time: "01:45",
    ends_time: "01:15",
  };
  for (const unset of [undefined, "", "  "]) {
    for (const occurrences of [
      { start_occurrence: unset, end_occurrence: "later" },
      { start_occurrence: "earlier", end_occurrence: unset },
      { starts_time: "00:30", end_occurrence: unset },
    ]) {
      const result = await rideAction({}, { ...draft, ...occurrences });
      assert.match(result.error, /occurs twice/);
    }
  }
  for (const [start, end] of [["earlier", "earlier"], ["later", "later"], ["later", "earlier"]]) {
    const result = await rideAction({}, { ...draft, start_occurrence: start, end_occurrence: end });
    assert.equal(result.error, "Drop-off has to be after pickup.");
  }
  assert.equal(rpc.mock.callCount(), 0);

  for (const [changes, startsAt, endsAt] of [
    [{ start_occurrence: "earlier", end_occurrence: "later" }, "2027-11-07T07:45:00.000Z", "2027-11-07T08:15:00.000Z"],
    [{ starts_time: "00:30", end_occurrence: "later" }, "2027-11-07T06:30:00.000Z", "2027-11-07T08:15:00.000Z"],
    [{ date: "2027-11-08", starts_time: "10:00", ends_time: "10:30" }, "2027-11-08T17:00:00.000Z", "2027-11-08T17:30:00.000Z"],
  ]) {
    rpc.mock.resetCalls();
    const result = await rideAction({}, { ...draft, ...changes });
    assert.equal(result.path, `/app/rides/${ride}`);
    const creates = rpc.mock.calls.filter((call) => call.arguments[0] === "create_ride");
    assert.equal(creates.length, 1);
    const [, args] = creates[0].arguments;
    assert.equal(args.p_starts_at, startsAt);
    assert.equal(args.p_ends_at, endsAt);
    assert.equal(args.p_pickup, rideFields.pickup_summary);
    assert.equal(args.p_destination, rideFields.destination_summary);
  }
});
test("a confirmed child save updates the scoped roster without replacing a newer revision", async () => {
  const roster = familyChildrenKey("actor", family);
  const otherRoster = familyChildrenKey("another adult", family);
  queryClient.setQueryData(roster, []);
  queryClient.setQueryData(otherRoster, []);
  rpc.mock.mockImplementation(async () => ({ data: child, error: null }));
  const draft = form({
    command: "saveOwnChild",
    child_id: child.toUpperCase(),
    family_id: family.toUpperCase(),
    display_name: "  Kid  ",
    seat_requirement: "booster",
    revision: "0",
  });
  const saved = {
    id: child,
    display_name: "Kid",
    seat_requirement: "booster",
    revision: 1,
  };
  assert.deepEqual(await rideAction({}, draft), { message: "Child added" });
  assert.deepEqual(queryClient.getQueryData(roster), [saved]);
  assert.deepEqual(queryClient.getQueryData(otherRoster), []);

  // A newer roster read can win the race with the original save response.
  const newer = { ...saved, display_name: "Edited Kid", revision: 2 };
  queryClient.setQueryData(roster, [newer]);
  assert.deepEqual(await rideAction({}, draft), { message: "Child added" });
  assert.deepEqual(queryClient.getQueryData(roster), [newer]);
});
test("malformed input, duplicate children, gaps and ambiguous or backwards times stop before RPC", async () => {
  for (const changes of [
    { family_id: "bad" },
    { child_ids: [child, child] },
    { child_ids: [] },
    { starts_local: "2027-03-14T02:30" },
    { start_occurrence: "reject" },
    { start_occurrence: "unknown" },
    { end_occurrence: "unknown" },
    { ends_local: "2027-11-06T20:30" },
  ])
    assert.ok((await rideAction({}, form({ ...fields, ...changes }))).error);
  assert.equal(rpc.mock.callCount(), 0);
});
test("all mutations preserve DB authority denials, stale conflicts, and backend failures", async () => {
  const actions = [
    {
      command: "saveOwnChild",
      child_id: child,
      display_name: "Kid",
      seat_requirement: "booster",
      revision: "0",
    },
    { command: "respondToRideInvitation", response: "join", revision: "1" },
    { command: "setOwnRideRiders", revision: "1" },
    { command: "cancelRide", revision: "1", confirm: "yes" },
  ];
  for (const extra of actions)
    for (const [code, pattern] of [
      ["PT404", /isn’t available/],
      [
        "PT409",
        extra.command === "saveOwnChild" ? /already be saved/ : /just changed/,
      ],
      ["XX000", /didn’t go through/],
    ]) {
      rpc.mock.mockImplementation(async () => ({
        error: { code, message: "private database detail" },
      }));
      const result = await rideAction({}, form({ ...fields, ...extra }));
      assert.match(result.error, pattern);
      assert.equal(result.path, undefined);
      assert.equal(result.message, undefined);
    }
  rpc.mock.mockImplementation(async () => {
    throw new Error("private network failure");
  });
  assert.match((await rideAction({}, form(fields))).error, /may have been saved.*Schedule/);
  rpc.mock.resetCalls();
  assert.ok(
    (
      await rideAction(
        {},
        form({ ...fields, command: "cancelRide", revision: "1" }),
      )
    ).error,
  );
  assert.equal(rpc.mock.callCount(), 0);
});
test("joining, creating or changing riders names the acting guardian to meet their own children, and only where nobody is named yet", async () => {
  const other = crypto.randomUUID();
  const offers = (name, args) =>
    name === "ride_offer"
      ? { data: [{ family_id: family, revision: 5 }], error: null }
      : { data: name === "create_ride" ? args.p_id : "saved-id", error: null };
  const met = () =>
    rpc.mock.calls
      .filter((call) => call.arguments[0] === "designate_recipient")
      .map((call) => call.arguments[1]);
  const meeting = (id) => ({
    p_ride_id: ride,
    p_child_id: id,
    p_recipient_id: "actor",
    p_revision: 5,
    p_version: 0,
  });
  rpc.mock.mockImplementation(async (name, args) => offers(name, args));
  for (const [extra, message] of [
    [{}, "Ride created"],
    [
      { command: "respondToRideInvitation", response: "join", revision: "1" },
      "You’re in",
    ],
    [{ command: "setOwnRideRiders", revision: "1" }, "Riders updated"],
  ]) {
    rpc.mock.resetCalls();
    reads.length = 0;
    const result = await rideAction(
      {},
      form({ ...fields, ...extra, child_ids: [child, other] }),
    );
    assert.equal(result.message, message);
    assert.deepEqual(reads, [
      {
        table: "ride_handoffs",
        filters: { ride_id: ride, child_id: [child, other] },
      },
    ]);
    assert.deepEqual(met(), [meeting(child), meeting(other)]);
  }
  // A child who already has someone named keeps them.
  named = [child];
  rpc.mock.resetCalls();
  await rideAction(
    {},
    form({
      ...fields,
      command: "setOwnRideRiders",
      revision: "1",
      child_ids: [child, other],
    }),
  );
  assert.deepEqual(met(), [meeting(other)]);
  // Declining, or a refused change, names nobody.
  for (const extra of [
    {
      command: "respondToRideInvitation",
      response: "decline",
      revision: "1",
      child_ids: [],
    },
  ]) {
    rpc.mock.resetCalls();
    assert.equal(
      (await rideAction({}, form({ ...fields, ...extra }))).message,
      "Ride declined",
    );
    assert.deepEqual(met(), []);
  }
  // A follow-up the database refuses never fails the reply itself.
  rpc.mock.mockImplementation(async (name) =>
    name === "designate_recipient" || name === "ride_offer"
      ? { data: null, error: { code: "PT404", message: "private detail" } }
      : { data: "saved-id", error: null },
  );
  const joined = await rideAction(
    {},
    form({
      ...fields,
      command: "respondToRideInvitation",
      response: "join",
      revision: "1",
    }),
  );
  assert.deepEqual(joined, { message: "You’re in", path: undefined });
});
test("a full car explains what to do and changes nothing else", async () => {
  for (const extra of [
    { command: "respondToRideInvitation", response: "join", revision: "1" },
    { command: "setOwnRideRiders", revision: "1" },
  ]) {
    rpc.mock.resetCalls();
    rpc.mock.mockImplementation(async () => ({
      data: null,
      error: { code: "PT422", message: "car_full" },
    }));
    const result = await rideAction({}, form({ ...fields, ...extra }));
    assert.equal(
      result.error,
      "The driver’s car doesn’t have a seat for everyone. Ask the driver to switch cars, or ask someone with a bigger car to take over.",
    );
    assert.equal(result.message, undefined);
    // No handoff is named for a change that did not happen.
    assert.equal(rpc.mock.callCount(), 1);
    assert.equal(reads.length, 0);
  }
  // After the first pickup the riders are fixed.
  rpc.mock.mockImplementation(async () => ({
    data: null,
    error: { code: "PT423", message: "trip_frozen" },
  }));
  const frozen = await rideAction(
    {},
    form({ ...fields, command: "setOwnRideRiders", revision: "1" }),
  );
  assert.match(frozen.error, /can’t change after the first pickup/);
});
test("createRide passes optional multi-stop flags and creator stops and validates stop inputs", async () => {
  const result = await rideAction(
    {},
    form({
      ...fields,
      multi_stop_pickup: "yes",
      pickup_stop_label: "Chen Home",
      pickup_stop_address: "101 Maple St, Denver, CO",
      multi_stop_dropoff: "yes",
      dropoff_stop_address: "202 Elm St, Denver, CO",
    }),
  );
  assert.equal(result.path, `/app/rides/${ride}`);
  const [name, args] = rpc.mock.calls[0].arguments;
  assert.equal(name, "create_ride");
  assert.equal(args.p_multi_stop_pickup, true);
  assert.equal(args.p_multi_stop_dropoff, true);
  assert.equal(args.p_pickup_stop_label, "Chen Home");
  assert.equal(args.p_pickup_stop_address, "101 Maple St, Denver, CO");
  assert.equal(args.p_dropoff_stop_label, undefined);
  assert.equal(args.p_dropoff_stop_address, "202 Elm St, Denver, CO");

  rpc.mock.resetCalls();
  const labelWithoutAddress = await rideAction(
    {},
    form({
      ...fields,
      multi_stop_pickup: "yes",
      pickup_stop_label: "Only label",
    }),
  );
  assert.match(labelWithoutAddress.error, /pickup stop address/);
  assert.equal(rpc.mock.callCount(), 0);
});
test("setOwnRideRiders saves multi-stop updates for joined families and skips stops on withdrawal", async () => {
  const updated = await rideAction(
    {},
    form({
      command: "setOwnRideRiders",
      ride_id: ride,
      family_id: family,
      revision: "1",
      child_ids: [child],
      stops_present: "yes",
      initial_multi_stop_pickup: "no",
      initial_multi_stop_dropoff: "no",
      multi_stop_pickup: "yes",
      pickup_stop_label: "Oak Home",
      pickup_stop_address: "305 Oak St, Denver, CO",
      default_stop_label: "Oak Family",
    }),
  );
  assert.equal(updated.message, "Riders and stops updated");
  assert.equal(rpc.mock.calls[0].arguments[0], "set_own_ride_riders");
  assert.equal(rpc.mock.calls[1].arguments[0], "save_ride_stop");
  assert.deepEqual(rpc.mock.calls[1].arguments[1], {
    p_ride_id: ride,
    p_family_id: family,
    p_kind: "pickup",
    p_label: "Oak Home",
    p_address: "305 Oak St, Denver, CO",
    p_enable_multi_stop: true,
  });

  rpc.mock.resetCalls();
  const withdrawn = await rideAction(
    {},
    form({
      command: "setOwnRideRiders",
      ride_id: ride,
      family_id: family,
      revision: "2",
      stops_present: "yes",
      multi_stop_pickup: "yes",
      pickup_stop_address: "305 Oak St, Denver, CO",
    }),
  );
  assert.equal(withdrawn.message, "Riders updated");
  assert.equal(rpc.mock.calls.filter((call) => call.arguments[0] === "save_ride_stop").length, 0);
});
test("setOwnRideRiders completes rider follow-up and reports partial success when stop writes fail", async () => {
  const met = () =>
    rpc.mock.calls
      .filter((call) => call.arguments[0] === "designate_recipient")
      .map((call) => call.arguments[1]);

  rpc.mock.mockImplementation(async (name, args) => {
    if (name === "ride_offer") {
      return { data: [{ family_id: family, revision: 2 }], error: null };
    }
    if (name === "save_ride_stop" && args.p_kind === "pickup") {
      return { data: null, error: { code: "PT422", message: "stop_limit_reached" } };
    }
    return { data: "saved-id", error: null };
  });
  const pickupFailed = await rideAction(
    {},
    form({
      command: "setOwnRideRiders",
      ride_id: ride,
      family_id: family,
      revision: "1",
      child_ids: [child],
      stops_present: "yes",
      initial_multi_stop_pickup: "yes",
      multi_stop_pickup: "yes",
      pickup_stop_address: "305 Oak St, Denver, CO",
    }),
  );
  assert.match(pickupFailed.error, /Riders were updated, but your pickup stop couldn’t be saved\./);
  assert.equal(pickupFailed.message, undefined);
  assert.deepEqual(met(), [
    {
      p_ride_id: ride,
      p_child_id: child,
      p_recipient_id: "actor",
      p_revision: 2,
      p_version: 0,
    },
  ]);

  rpc.mock.resetCalls();
  rpc.mock.mockImplementation(async (name, args) => {
    if (name === "ride_offer") {
      return { data: [{ family_id: family, revision: 3 }], error: null };
    }
    if (name === "save_ride_stop" && args.p_kind === "dropoff") {
      return { data: null, error: { code: "PT422", message: "stop_limit_reached" } };
    }
    return { data: "saved-id", error: null };
  });
  const dropoffFailed = await rideAction(
    {},
    form({
      command: "setOwnRideRiders",
      ride_id: ride,
      family_id: family,
      revision: "2",
      child_ids: [child],
      stops_present: "yes",
      initial_multi_stop_pickup: "yes",
      initial_multi_stop_dropoff: "yes",
      multi_stop_pickup: "yes",
      pickup_stop_address: "305 Oak St, Denver, CO",
      multi_stop_dropoff: "yes",
      dropoff_stop_address: "410 Pine St, Denver, CO",
    }),
  );
  assert.match(
    dropoffFailed.error,
    /Riders and pickup stop were updated, but your drop-off stop couldn’t be saved\./,
  );
  assert.deepEqual(met(), [
    {
      p_ride_id: ride,
      p_child_id: child,
      p_recipient_id: "actor",
      p_revision: 3,
      p_version: 0,
    },
  ]);

  rpc.mock.resetCalls();
  rpc.mock.mockImplementation(async (name) => {
    if (name === "ride_offer") {
      return { data: [{ family_id: family, revision: 4 }], error: null };
    }
    if (name === "save_ride_stop") {
      throw new Error("network dropped");
    }
    return { data: "saved-id", error: null };
  });
  const threw = await rideAction(
    {},
    form({
      command: "setOwnRideRiders",
      ride_id: ride,
      family_id: family,
      revision: "3",
      child_ids: [child],
      stops_present: "yes",
      initial_multi_stop_pickup: "yes",
      multi_stop_pickup: "yes",
      pickup_stop_address: "305 Oak St, Denver, CO",
    }),
  );
  assert.match(threw.error, /Riders were updated, but your stops couldn’t be saved\./);
  assert.deepEqual(met(), [
    {
      p_ride_id: ride,
      p_child_id: child,
      p_recipient_id: "actor",
      p_revision: 4,
      p_version: 0,
    },
  ]);
});
