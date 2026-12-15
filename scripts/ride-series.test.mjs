import assert from "node:assert/strict";
import test from "node:test";
import { registerAuthTestLoader } from "./auth-test-loader.mjs";

const loader = registerAuthTestLoader();
const {
  generateWeeklyOccurrences,
  MAX_SERIES_OCCURRENCES,
  normalizeSkipDates,
  parseTeamSchedule,
} = await import("../src/lib/ride-series.ts");
loader.deregister();

test("generateWeeklyOccurrences produces weekly dates, skips dates, pairs returns, and caps at 60", () => {
  const result = generateWeeklyOccurrences({
    startDate: "2026-10-05", // Monday
    endDate: "2026-10-26", // Monday (4 Mondays)
    weekdays: [1, 3], // Mon, Wed
    pickupTime: "16:00",
    dropoffTime: "16:30",
    direction: "outbound",
    timezone: "America/Denver",
    skipDates: ["2026-10-14"], // Skip middle Wednesday
    pickupSummary: "Oak Park",
    destinationSummary: "Fields",
    pickup: "100 Oak St",
    destination: "200 Field Way",
    includeReturn: true,
    returnPickupTime: "17:45",
    returnDropoffTime: "18:15",
  });

  // Dates: Oct 5 (Mon), Oct 7 (Wed), Oct 12 (Mon), [skip Oct 14], Oct 19 (Mon), Oct 21 (Wed), Oct 26 (Mon) -> 6 days * 2 legs = 12 rides
  assert.equal(result.truncated, false);
  assert.equal(result.warnings.length, 0);
  assert.equal(result.occurrences.length, 12);
  assert.equal(result.occurrences[0].direction, "outbound");
  assert.equal(result.occurrences[0].pickupSummary, "Oak Park");
  assert.equal(result.occurrences[0].pickup, "100 Oak St");
  assert.equal(result.occurrences[1].direction, "return");
  assert.equal(result.occurrences[1].pickupSummary, "Fields");
  assert.equal(result.occurrences[1].destinationSummary, "Oak Park");
  assert.equal(result.occurrences[1].pickup, "200 Field Way");
  assert.equal(result.occurrences[1].destination, "100 Oak St");

  // Cap at MAX_SERIES_OCCURRENCES (60)
  const capped = generateWeeklyOccurrences({
    startDate: "2026-01-01",
    endDate: "2026-12-31",
    weekdays: [1, 2, 3, 4, 5],
    pickupTime: "08:00",
    dropoffTime: "08:30",
    direction: "outbound",
    timezone: "UTC",
    pickupSummary: "Home",
    destinationSummary: "School",
    pickup: "Home",
    destination: "School",
  });
  assert.equal(capped.occurrences.length, MAX_SERIES_OCCURRENCES);
  assert.equal(capped.truncated, true);
});

test("generateWeeklyOccurrences warns and skips spring-forward gap times cleanly", () => {
  const result = generateWeeklyOccurrences({
    startDate: "2027-03-14",
    endDate: "2027-03-21",
    weekdays: [7], // Sunday
    pickupTime: "02:30", // Skipped on 2027-03-14 in America/Denver
    dropoffTime: "03:00",
    direction: "outbound",
    timezone: "America/Denver",
    pickupSummary: "A",
    destinationSummary: "B",
    pickup: "A",
    destination: "B",
  });
  assert.equal(result.occurrences.length, 1);
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /2027-03-14/);
});

test("normalizeSkipDates separates valid and invalid dates", () => {
  assert.deepEqual(normalizeSkipDates("2026-11-26, bad-date; 2026-11-26 2026-12-24"), {
    dates: ["2026-11-26", "2026-12-24"],
    invalid: ["bad-date"],
  });
});

test("parseTeamSchedule parses RFC 5545 ICS feeds with folded lines, TZID, UTC, and cancelled events", () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "SUMMARY:U9 Soccer vs",
    "  Tigers\\, Field 2",
    "LOCATION:Oak Park\\, West",
    "DTSTART;TZID=America/Denver:20261010T090000",
    "DTEND;TZID=America/Denver:20261010T100000",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "SUMMARY:Rainout Game",
    "STATUS:CANCELLED",
    "DTSTART:20261017T150000Z",
    "DTEND:20261017T160000Z",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "SUMMARY:All Day Tournament",
    "DTSTART;VALUE=DATE:20261024",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "SUMMARY:Away Match",
    "DTSTART:20261031T160000Z",
    "DTEND:20261031T170000Z",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const parsed = parseTeamSchedule(ics, {
    timezone: "America/Denver",
    pickupOffsetMinutes: 20,
    driveDurationMinutes: 30,
    direction: "outbound",
    pickupSummary: "Neighborhood",
    destinationSummary: "Soccer Fields",
    pickup: "10 Elm St",
    destination: "500 Park Rd",
    includeReturn: true,
  });

  assert.equal(parsed.occurrences.length, 4);
  assert.equal(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0], /All Day Tournament/);
  assert.equal(parsed.occurrences[0].eventTitle, "U9 Soccer vs Tigers, Field 2");
  assert.equal(parsed.occurrences[0].locationHint, "Oak Park, West");
  // 2026-10-10 09:00 America/Denver (MDT = UTC-6 -> 15:00Z) minus 20 min = 14:40Z
  assert.equal(parsed.occurrences[0].startsAt, "2026-10-10T14:40:00.000Z");
  assert.equal(parsed.occurrences[0].endsAt, "2026-10-10T15:10:00.000Z");
  // Return starts at 10:00 MDT = 16:00Z
  assert.equal(parsed.occurrences[1].direction, "return");
  assert.equal(parsed.occurrences[1].startsAt, "2026-10-10T16:00:00.000Z");
});

test("parseTeamSchedule parses CSV schedules with headers and flexible times", () => {
  const csv = [
    "date,start,end,location,title",
    '2026-10-03, 9:00 AM, 10:15 AM, "Oak Park, Field 1", Opening Day',
    "2026-10-10, 14:30, 15:30, North Turf, Practice",
    "bad-line",
  ].join("\n");

  const parsed = parseTeamSchedule(csv, {
    timezone: "UTC",
    pickupOffsetMinutes: 30,
    driveDurationMinutes: 25,
    direction: "outbound",
    pickupSummary: "Home",
    destinationSummary: "Field",
    pickup: "Home",
    destination: "Field",
  });

  assert.equal(parsed.occurrences.length, 2);
  assert.equal(parsed.warnings.length, 1);
  assert.equal(parsed.occurrences[0].startsAt, "2026-10-03T08:30:00.000Z");
  assert.equal(parsed.occurrences[0].endsAt, "2026-10-03T08:55:00.000Z");
  assert.equal(parsed.occurrences[0].locationHint, "Oak Park, Field 1");
  assert.equal(parsed.occurrences[0].eventTitle, "Opening Day");
});

test("parseTeamSchedule expands ICS RRULE/RDATE, excludes EXDATE, and warns on unsupported rules", () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "SUMMARY:Weekly Practice",
    "DTSTART;TZID=America/Denver:20261010T090000",
    "DTEND;TZID=America/Denver:20261010T103000",
    "RRULE:FREQ=WEEKLY;COUNT=4",
    "EXDATE;TZID=America/Denver:20261010T090000",
    "RDATE;TZID=America/Denver:20261014T090000",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "SUMMARY:Monthly Meeting",
    "DTSTART:20261015T150000Z",
    "DTEND:20261015T160000Z",
    "RRULE:FREQ=MONTHLY;COUNT=2",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const parsed = parseTeamSchedule(ics, {
    timezone: "America/Denver",
    pickupOffsetMinutes: 15,
    driveDurationMinutes: 30,
    direction: "outbound",
    pickupSummary: "Home",
    destinationSummary: "Field",
    pickup: "Home",
    destination: "Field",
  });

  // 4 weekly dates (Oct 10, 17, 24, 31) - Oct 10 (EXDATE) + Oct 14 (RDATE) = 4 occurrences
  assert.equal(parsed.occurrences.length, 4);
  assert.deepEqual(
    parsed.occurrences.map((o) => o.startsAt),
    [
      "2026-10-14T14:45:00.000Z",
      "2026-10-17T14:45:00.000Z",
      "2026-10-24T14:45:00.000Z",
      "2026-10-31T14:45:00.000Z",
    ],
  );
  assert.equal(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0], /Monthly Meeting/);
  assert.match(parsed.warnings[0], /MONTHLY/i);
});

test("parseTeamSchedule reads ICS DURATION for return pickups and warns when event end is missing", () => {
  const ics = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "SUMMARY:Long Practice",
    "DTSTART;TZID=America/Denver:20261010T090000",
    "DURATION:PT2H",
    "END:VEVENT",
    "BEGIN:VEVENT",
    "SUMMARY:Open-Ended Scrimmage",
    "DTSTART;TZID=America/Denver:20261017T090000",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");

  const parsed = parseTeamSchedule(ics, {
    timezone: "America/Denver",
    pickupOffsetMinutes: 20,
    driveDurationMinutes: 30,
    direction: "outbound",
    pickupSummary: "Home",
    destinationSummary: "Fields",
    pickup: "Home",
    destination: "Fields",
    includeReturn: true,
  });

  // Event 1: outbound + return (at 11:00 MDT = 17:00Z); Event 2: outbound only (no DTEND/DURATION)
  assert.equal(parsed.occurrences.length, 3);
  assert.equal(parsed.occurrences[0].direction, "outbound");
  assert.equal(parsed.occurrences[0].startsAt, "2026-10-10T14:40:00.000Z");
  assert.equal(parsed.occurrences[1].direction, "return");
  assert.equal(parsed.occurrences[1].startsAt, "2026-10-10T17:00:00.000Z");
  assert.equal(parsed.occurrences[1].endsAt, "2026-10-10T17:30:00.000Z");
  assert.equal(parsed.occurrences[2].direction, "outbound");
  assert.equal(parsed.occurrences[2].eventTitle, "Open-Ended Scrimmage");
  assert.equal(parsed.warnings.length, 1);
  assert.match(parsed.warnings[0], /Open-Ended Scrimmage/);
});
