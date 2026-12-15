import assert from "node:assert/strict";
import test from "node:test";
import { registerAuthTestLoader } from "./auth-test-loader.mjs";

const loader = registerAuthTestLoader();
const {
  RIDE_CHECKIN_MAX_NOTE_LENGTH,
  canDriverUseRideCheckins,
  checkinAuthorRoleLabel,
  checkinLockMessage,
  checkinPresetLabel,
  checkinPresetNotificationSummary,
  formatCheckinTime,
  normalizeCheckinNote,
  parseRideCheckinItem,
  parseRideCheckinsSnapshot,
  validateCheckinDraft,
} = await import("../src/lib/ride-checkins.ts");
const { notificationUpdateWords, parseUpdate } = await import(
  "../src/lib/notifications.ts"
);

test("preset labels, role labels, and lock messages cover all states", () => {
  assert.equal(checkinPresetLabel("running_5_late"), "Running 5 min late");
  assert.equal(checkinPresetLabel("running_10_late"), "Running 10 min late");
  assert.equal(checkinPresetLabel("arrived_pickup"), "Arrived at pickup");
  assert.equal(checkinPresetLabel("arrived_dropoff"), "Arrived at drop-off");
  assert.equal(checkinPresetLabel("custom_note"), "Status note");

  assert.equal(checkinAuthorRoleLabel("driver"), "Driver");
  assert.equal(checkinAuthorRoleLabel("guardian"), "Parent");

  assert.match(checkinLockMessage("completed"), /complete/i);
  assert.match(checkinLockMessage("cancelled"), /cancelled/i);
  assert.equal(checkinLockMessage(null), "");
});

test("validateCheckinDraft normalizes whitespace and enforces 160-char and custom note rules", () => {
  assert.equal(RIDE_CHECKIN_MAX_NOTE_LENGTH, 160);
  assert.equal(normalizeCheckinNote("  hello\n\tworld  "), "hello world");
  assert.equal(normalizeCheckinNote("   \n  "), null);

  assert.deepEqual(validateCheckinDraft("running_5_late", ""), {
    ok: true,
    preset: "running_5_late",
    note: null,
  });
  assert.deepEqual(validateCheckinDraft("arrived_pickup", "  By the curb\n"), {
    ok: true,
    preset: "arrived_pickup",
    note: "By the curb",
  });

  const missingCustom = validateCheckinDraft("custom_note", "   ");
  assert.equal(missingCustom.ok, false);

  const tooLong = validateCheckinDraft("running_10_late", "a".repeat(161));
  assert.equal(tooLong.ok, false);

  const exactMax = validateCheckinDraft("custom_note", "a".repeat(160));
  assert.equal(exactMax.ok, true);
});

test("notification summary for ride_checkin is coarse and privacy-safe", () => {
  assert.equal(
    checkinPresetNotificationSummary("running_5_late", "Alex"),
    "Alex is running 5 min late",
  );
  assert.equal(
    checkinPresetNotificationSummary("custom_note", "Jordan"),
    "Jordan posted a ride status note",
  );

  const card = parseUpdate({
    key: "checkin/11111111-1111-1111-1111-111111111111",
    version: "v1",
    kind: "ride_checkin",
    topic: "child_progress",
    occurred_at: "2026-12-14T15:00:00Z",
    unread: true,
    quantity: 1,
    who: "Alex",
    checkin_preset: "running_10_late",
    ride_id: "11111111-1111-1111-1111-111111111111",
    starts_at: "2026-12-14T15:30:00Z",
    ends_at: "2026-12-14T16:00:00Z",
    timezone: "UTC",
    pickup_summary: "Oak Park",
    destination_summary: "Swim Center",
    can_open_ride: true,
  });
  const words = notificationUpdateWords(card);
  assert.equal(words.text, "Alex is running 10 min late");
  assert.equal(words.icon, "clock");
  assert.equal(words.open, true);
});

test("parseRideCheckinsSnapshot parses valid responses and rejects malformed payloads", () => {
  const item = {
    id: "22222222-2222-2222-2222-222222222222",
    ride_id: "11111111-1111-1111-1111-111111111111",
    author_id: "33333333-3333-3333-3333-333333333333",
    author_name: "Alex Driver",
    author_role: "driver",
    preset: "arrived_pickup",
    note: "Parked by the flagpole",
    created_at: "2026-12-14T15:10:00Z",
    is_you: false,
  };
  assert.equal(parseRideCheckinItem(item).preset, "arrived_pickup");

  const snap = parseRideCheckinsSnapshot({
    ride_id: item.ride_id,
    locked: false,
    lock_reason: null,
    can_post: true,
    latest: item,
    items: [item],
  });
  assert.equal(snap.items.length, 1);
  assert.equal(snap.latest?.id, item.id);
  assert.ok(formatCheckinTime(item.created_at, "UTC").length > 0);
  assert.ok(formatCheckinTime(item.created_at, "Invalid/Zone").length > 0);

  assert.throws(() =>
    parseRideCheckinItem({ ...item, preset: "unknown_preset" }),
  );
  assert.throws(() =>
    parseRideCheckinsSnapshot({ ride_id: item.ride_id, items: "bad" }),
  );
});

test("canDriverUseRideCheckins preserves access for cancelled confirmed drivers only", () => {
  assert.equal(canDriverUseRideCheckins(null), false);
  assert.equal(
    canDriverUseRideCheckins({
      is_current_driver: true,
      is_completed_driver: false,
    }),
    true,
  );
  assert.equal(
    canDriverUseRideCheckins({
      is_current_driver: false,
      is_completed_driver: true,
    }),
    true,
  );
  assert.equal(
    canDriverUseRideCheckins({
      is_current_driver: false,
      is_completed_driver: false,
      is_driver: true,
      cancelled_at: "2026-12-14T16:00:00Z",
      current_assignment_release_reason: "cancelled",
      proposal_id: "11111111-1111-1111-1111-111111111111",
      current_proposal_id: "11111111-1111-1111-1111-111111111111",
    }),
    true,
  );
  // Pending replacement driver on a cancelled ride was never confirmed.
  assert.equal(
    canDriverUseRideCheckins({
      is_current_driver: false,
      is_completed_driver: false,
      is_driver: true,
      cancelled_at: "2026-12-14T16:00:00Z",
      current_assignment_release_reason: "cancelled",
      proposal_id: "22222222-2222-2222-2222-222222222222",
      current_proposal_id: "11111111-1111-1111-1111-111111111111",
    }),
    false,
  );
  // Driver who withdrew before cancellation does not regain access.
  assert.equal(
    canDriverUseRideCheckins({
      is_current_driver: false,
      is_completed_driver: false,
      is_driver: true,
      cancelled_at: "2026-12-14T16:00:00Z",
      current_assignment_release_reason: "withdrawn",
      proposal_id: "11111111-1111-1111-1111-111111111111",
      current_proposal_id: "11111111-1111-1111-1111-111111111111",
    }),
    false,
  );
});

test.after(() => loader?.unregister?.());
