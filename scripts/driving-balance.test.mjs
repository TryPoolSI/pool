import assert from "node:assert/strict";
import test, { after, beforeEach, mock } from "node:test";
import { registerAuthTestLoader } from "./auth-test-loader.mjs";

const loader = registerAuthTestLoader();
let authenticated = true;
const rpc = mock.fn(async () => ({ data: [], error: null }));
const revalidatePath = mock.fn();

mock.module(new URL("../src/lib/supabase/client.ts", import.meta.url).href, {
  exports: {
    createClient: async () => ({
      auth: {
        getUser: async () => ({
          data: {
            user: authenticated
              ? {
                  id: "adult-1",
                  email: "adult@example.test",
                  email_confirmed_at: "yes",
                }
              : null,
          },
          error: null,
        }),
      },
      rpc,
    }),
  },
});

mock.module(new URL("../src/services/cache.ts", import.meta.url).href, {
  exports: { revalidatePath },
});

const {
  batchSeatNeeds,
  buildOpenDriveCandidates,
  carFitsRide,
  formatDriveCount,
  formatUncoveredCount,
  skipReasonLabel,
  summarizeBatchClaim,
  validBalanceWindow,
} = await import("../src/lib/driving-balance.ts");
const { claimOpenDrivesAction } = await import(
  "../src/services/driving-balance.ts"
);
loader.deregister();

after(() => mock.restoreAll());

beforeEach(() => {
  authenticated = true;
  rpc.mock.resetCalls();
  revalidatePath.mock.resetCalls();
  rpc.mock.mockImplementation(async () => ({ data: [], error: null }));
});

test("neutral driving balance formatting helpers", () => {
  assert.equal(validBalanceWindow(30), 30);
  assert.equal(validBalanceWindow(90), 90);
  assert.equal(validBalanceWindow(7), 30);
  assert.equal(formatDriveCount(0), "0 drives");
  assert.equal(formatDriveCount(1), "1 drive");
  assert.equal(formatDriveCount(4), "4 drives");
  assert.equal(formatUncoveredCount(0), "All upcoming rides have a driver");
  assert.equal(formatUncoveredCount(1), "1 upcoming ride needs a driver");
  assert.equal(formatUncoveredCount(3), "3 upcoming rides need a driver");
});

test("batchSeatNeeds and carFitsRide compute max seat requirements", () => {
  const needs = batchSeatNeeds([
    { booster_count: 1, child_seat_count: 0 },
    { booster_count: 2, child_seat_count: 1 },
  ]);
  assert.deepEqual(needs, {
    maxBoosters: 2,
    maxChildSeats: 1,
    labels: ["2 boosters", "1 child seat"],
  });
  assert.deepEqual(batchSeatNeeds([{ booster_count: 0, child_seat_count: 0 }]), {
    maxBoosters: 0,
    maxChildSeats: 0,
    labels: [],
  });
  assert.equal(carFitsRide({ passenger_seats: 4 }, { rider_count: 4 }), true);
  assert.equal(carFitsRide({ passenger_seats: 2 }, { rider_count: 3 }), false);
});

test("buildOpenDriveCandidates filters by circle, series rideIds, and sorts chronologically", () => {
  const offers = [
    {
      id: "r2",
      circle_id: "c1",
      pickup_summary: "Home",
      destination_summary: "Field",
      direction: "outbound",
      starts_at: "2028-09-02T15:00:00Z",
      ends_at: "2028-09-02T16:00:00Z",
      timezone: "UTC",
      cancelled_at: null,
      status: "joined",
    },
    {
      id: "r1",
      circle_id: "c1",
      pickup_summary: "School",
      destination_summary: "Pool",
      direction: "outbound",
      starts_at: "2028-09-01T15:00:00Z",
      ends_at: "2028-09-01T16:00:00Z",
      timezone: "UTC",
      cancelled_at: null,
      status: "joined",
    },
    {
      id: "r3",
      circle_id: "c2",
      pickup_summary: "Other",
      destination_summary: "Gym",
      direction: "outbound",
      starts_at: "2028-09-01T17:00:00Z",
      ends_at: "2028-09-01T18:00:00Z",
      timezone: "UTC",
      cancelled_at: null,
      status: "joined",
    },
  ];
  const details = [
    { ride_id: "r1", ride_revision: 1, rider_count: 2, booster_count: 1, child_seat_count: 0 },
    { ride_id: "r2", ride_revision: 1, rider_count: 3, booster_count: 0, child_seat_count: 0 },
    { ride_id: "r3", ride_revision: 1, rider_count: 1, booster_count: 0, child_seat_count: 0 },
  ];

  const circleScoped = buildOpenDriveCandidates(offers, details, { circleId: "c1" });
  assert.deepEqual(
    circleScoped.map((item) => [item.ride_id, item.ride_revision]),
    [
      ["r1", 1],
      ["r2", 1],
    ],
  );

  const seriesScoped = buildOpenDriveCandidates(offers, details, {
    rideIds: new Set(["r2"]),
  });
  assert.deepEqual(
    seriesScoped.map((item) => item.ride_id),
    ["r2"],
  );
});

test("summarizeBatchClaim and skipReasonLabel produce calm outcomes", () => {
  assert.equal(skipReasonLabel("already_covered"), "Someone else is already driving");
  assert.equal(skipReasonLabel("insufficient_seats"), "More riders than this car seats");
  assert.equal(skipReasonLabel("driver_unavailable"), "Overlaps another ride you’re driving");
  assert.equal(
    skipReasonLabel("ride_changed"),
    "Ride details changed — review and try again",
  );
  assert.equal(
    summarizeBatchClaim([
      { ride_id: "1", status: "claimed", reason: null, proposal_id: "p1" },
      { ride_id: "2", status: "claimed", reason: null, proposal_id: "p2" },
    ]).headline,
    "You’re driving 2 rides",
  );
  assert.equal(
    summarizeBatchClaim([
      { ride_id: "1", status: "claimed", reason: null, proposal_id: "p1" },
      { ride_id: "2", status: "skipped", reason: "already_covered", proposal_id: null },
    ]).headline,
    "You’re driving 1 ride. 1 was skipped.",
  );
});

test("claimOpenDrivesAction validates inputs and maps RPC results and errors", async () => {
  const r1 = crypto.randomUUID();
  const r2 = crypto.randomUUID();
  const car = crypto.randomUUID();

  // Invalid inputs never reach RPC.
  const empty = await claimOpenDrivesAction({
    rideIds: [],
    rideRevisions: [],
    vehicleId: car,
    vehicleVersion: 1,
    restraints: true,
  });
  assert.ok(empty.error);
  assert.equal(rpc.mock.callCount(), 0);

  const dup = await claimOpenDrivesAction({
    rideIds: [r1, r1],
    rideRevisions: [1, 1],
    vehicleId: car,
    vehicleVersion: 1,
    restraints: true,
  });
  assert.ok(dup.error);
  assert.equal(rpc.mock.callCount(), 0);

  const mismatchedRevisions = await claimOpenDrivesAction({
    rideIds: [r1, r2],
    rideRevisions: [1],
    vehicleId: car,
    vehicleVersion: 1,
    restraints: true,
  });
  assert.ok(mismatchedRevisions.error);
  assert.equal(rpc.mock.callCount(), 0);

  // Successful partial batch.
  rpc.mock.mockImplementation(async () => ({
    data: [
      { ride_id: r1, status: "claimed", reason: null, proposal_id: crypto.randomUUID() },
      { ride_id: r2, status: "skipped", reason: "already_covered", proposal_id: null },
    ],
    error: null,
  }));
  const ok = await claimOpenDrivesAction({
    rideIds: [r1, r2],
    rideRevisions: [2, 3],
    vehicleId: car,
    vehicleVersion: 2,
    restraints: true,
  });
  assert.equal(ok.error, undefined);
  assert.equal(ok.results?.length, 2);
  assert.equal(ok.results?.[0].status, "claimed");
  assert.equal(ok.results?.[1].reason, "already_covered");
  assert.equal(revalidatePath.mock.callCount(), 1);

  // Stale vehicle conflict triggers refresh and clear error message.
  rpc.mock.mockImplementation(async () => ({
    data: null,
    error: { code: "PT409", message: "stale_vehicle" },
  }));
  const stale = await claimOpenDrivesAction({
    rideIds: [r1],
    rideRevisions: [2],
    vehicleId: car,
    vehicleVersion: 1,
    restraints: true,
  });
  assert.match(stale.error ?? "", /car details changed/i);
  assert.equal(revalidatePath.mock.callCount(), 2);
});
