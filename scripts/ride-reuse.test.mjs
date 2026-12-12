import assert from "node:assert/strict";
import test from "node:test";
import { zonedInstant } from "../src/lib/rides.ts";
import { registerAuthTestLoader } from "./auth-test-loader.mjs";

const loader = registerAuthTestLoader();
const {
  canReuseRide,
  isReuseDateEligible,
  reuseChildren,
  reuseInvitations,
  reuseLocations,
  reuseTimes,
  returnBuffers,
} = await import("../src/lib/ride-reuse.ts");
loader.deregister();

const timezone = "America/Denver";
function ride(day, pickup, dropoff, direction = "outbound") {
  return {
    timezone,
    direction,
    starts_at: zonedInstant(`${day}T${pickup}`, timezone, "earlier"),
    ends_at: zonedInstant(`${day}T${dropoff}`, timezone, "earlier"),
  };
}
const parts = ({ pickup, dropoff }) =>
  [pickup, dropoff].map(({ date, time }) => `${date}T${time}`);

test("return swaps public labels and exact addresses and leaves same-label overrides empty", () => {
  const route = {
    pickup_summary: "Home",
    destination_summary: "School",
    pickup: "Home",
    destination: "100 Main Street",
  };
  assert.deepEqual(reuseLocations("return", route), {
    pickup_summary: "School",
    destination_summary: "Home",
    pickup: "100 Main Street",
    destination: "",
  });
  assert.deepEqual(reuseLocations("next-week", route), {
    ...route,
    pickup: "",
  });
});

test("return uses each activity buffer, elapsed duration, and the original timezone across midnight", () => {
  const source = ride("2027-05-01", "22:10", "22:55");
  for (const [index, buffer] of returnBuffers.entries()) {
    const expected = [
      ["2027-05-01T23:25", "2027-05-02T00:10"],
      ["2027-05-01T23:55", "2027-05-02T00:40"],
      ["2027-05-02T00:25", "2027-05-02T01:10"],
      ["2027-05-02T00:55", "2027-05-02T01:40"],
    ][index];
    assert.deepEqual(parts(reuseTimes("return", source, buffer)), expected);
  }
  const fold = reuseTimes("return", ride("2027-11-07", "00:45", "01:15"), 30);
  assert.deepEqual(fold.pickup, {
    date: "2027-11-07",
    time: "01:45",
    occurrence: "earlier",
  });
  assert.deepEqual(fold.dropoff, {
    date: "2027-11-07",
    time: "01:15",
    occurrence: "later",
  });
  const short = {
    timezone,
    starts_at: "2027-05-01T19:00:10Z",
    ends_at: "2027-05-01T19:00:20Z",
  };
  assert.deepEqual(parts(reuseTimes("return", short, 60)), [
    "2027-05-01T14:00",
    "2027-05-01T14:01",
  ]);
});

test("the next week preserves each endpoint’s clock and calendar day through 167 and 169 hour weeks", () => {
  for (const [day, next, elapsedHours] of [
    ["2027-03-07", "2027-03-14", 167],
    ["2027-10-31", "2027-11-07", 169],
  ]) {
    const source = ride(day, "08:15", "09:30", "return");
    const proposed = reuseTimes("next-week", source, 120);
    assert.deepEqual(parts(proposed), [`${next}T08:15`, `${next}T09:30`]);
    const instant = zonedInstant(parts(proposed)[0], timezone);
    assert.equal(
      Date.parse(instant) - Date.parse(source.starts_at),
      elapsedHours * 3_600_000,
    );
  }
  const overnight = {
    ...ride("2027-10-30", "23:30", "23:45"),
    ends_at: zonedInstant("2027-10-31T01:30", timezone),
  };
  const repeated = reuseTimes("next-week", overnight, 60);
  assert.deepEqual(parts(repeated), ["2027-11-06T23:30", "2027-11-07T01:30"]);
  assert.equal(repeated.dropoff.occurrence, undefined);
});

test("eligibility uses the source zone, the last occurrence of a fold, and the wall time of a gap", () => {
  const eligible = (mode, source, now) =>
    isReuseDateEligible(mode, source, Date.parse(now));
  const late = ride("2027-05-01", "21:00", "22:00");
  assert.equal(eligible("return", late, "2027-05-02T05:59:59Z"), true);
  assert.equal(eligible("return", late, "2027-05-02T06:00:00Z"), false);
  assert.equal(
    eligible("return", { ...late, direction: "return" }, "2027-05-01T00:00Z"),
    false,
  );

  const fold = ride("2027-10-31", "01:15", "02:30", "return");
  assert.equal(eligible("next-week", fold, "2027-11-07T07:45Z"), true);
  assert.equal(eligible("next-week", fold, "2027-11-07T08:15Z"), false);
  const gap = ride("2027-03-07", "02:15", "03:15");
  const proposedGap = reuseTimes("next-week", gap, 60);
  assert.deepEqual(parts(proposedGap), [
    "2027-03-14T02:15",
    "2027-03-14T03:15",
  ]);
  assert.throws(() => zonedInstant(parts(proposedGap)[0], timezone), /skipped/);
  assert.equal(eligible("next-week", gap, "2027-03-14T08:59Z"), true);
  assert.equal(eligible("next-week", gap, "2027-03-14T09:00Z"), false);
});

test("only current joined families can reuse and preselection intersects current riders and invitees", () => {
  const offer = {
    family_id: "my-family",
    status: "joined",
    can_cancel: false,
    cancelled_at: null,
  };
  assert.equal(canReuseRide(offer, "my-family"), true);
  for (const status of ["invited", "declined", "withdrawn", "removed"])
    assert.equal(canReuseRide({ ...offer, status }, "my-family"), false);
  assert.equal(canReuseRide(offer, "another-family"), false);
  assert.equal(
    canReuseRide({ ...offer, cancelled_at: "2027-03-14T01:00Z" }, "my-family"),
    false,
  );
  assert.deepEqual(reuseChildren(["current", "removed"], ["current", "new"]), [
    "current",
  ]);
  assert.deepEqual(reuseChildren(["removed"], ["only"]), ["only"]);
  assert.deepEqual(reuseChildren(["removed"], ["several", "new"]), []);
  const participation = [
    "joined",
    "invited",
    "declined",
    "withdrawn",
    "removed",
  ].map((status) => ({ status, family_id: status }));
  participation.push(
    { status: "invited", family_id: "left-circle" },
    { status: "joined", family_id: "my-family" },
  );
  const roster = [
    "new",
    "joined",
    "invited",
    "declined",
    "withdrawn",
    "removed",
  ];
  assert.deepEqual(reuseInvitations(participation, roster, true), [
    "joined",
    "invited",
  ]);
  assert.deepEqual(reuseInvitations(participation, roster, false), []);
});
