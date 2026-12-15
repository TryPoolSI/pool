import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { calendarFeedHandler } from "../backend/calendar-feed/handler.ts";
import {
  escapeIcsText,
  foldIcsLine,
  renderCalendarFeedIcs,
} from "../backend/calendar-feed/ics.ts";
import { registerAuthTestLoader } from "./auth-test-loader.mjs";

const loader = registerAuthTestLoader();
const {
  buildSingleRideIcs,
  calendarFeedUrl,
  calendarWebcalUrl,
  googleCalendarSubscribeUrl,
  parseCalendarFeedStatus,
  parseRotatedCalendarFeed,
  rideIcsFilename,
} = await import("../src/lib/calendar-sync.ts");
loader.deregister();

const validToken = "a".repeat(64);
const validDigest = createHash("sha256").update(validToken).digest("hex");

test("URL helpers format feed, webcal, and Google Calendar links", () => {
  const httpsUrl = calendarFeedUrl("https://xyz.supabase.co/", validToken);
  assert.equal(
    httpsUrl,
    `https://xyz.supabase.co/functions/v1/calendar-feed?token=${validToken}`,
  );
  assert.equal(
    calendarWebcalUrl(httpsUrl),
    `webcal://xyz.supabase.co/functions/v1/calendar-feed?token=${validToken}`,
  );
  assert.equal(
    googleCalendarSubscribeUrl(httpsUrl),
    `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(
      `webcal://xyz.supabase.co/functions/v1/calendar-feed?token=${validToken}`,
    )}`,
  );
  assert.equal(
    rideIcsFilename("2026-10-03T15:00:00Z", "America/Los_Angeles"),
    "pool-ride-2026-10-03.ics",
  );
});

test("ICS escaping and line folding follow RFC 5545", () => {
  assert.equal(
    escapeIcsText("Oak\\Park, Gate; 1\nLine 2"),
    "Oak\\\\Park\\, Gate\\; 1\\nLine 2",
  );
  const longLine = `SUMMARY:${"A".repeat(120)}`;
  const folded = foldIcsLine(longLine);
  const segments = folded.split("\r\n");
  assert.ok(segments.length >= 2);
  assert.ok(new TextEncoder().encode(segments[0]).length <= 75);
  assert.ok(segments[1].startsWith(" "));
  assert.equal(folded.replaceAll("\r\n ", ""), longLine);
});

test("ICS generator emits CRLF lines, coarse summaries, and zero sensitive details", () => {
  const ride = {
    id: "11111111-1111-1111-1111-111111111111",
    revision: 2,
    starts_at: "2027-02-01T15:00:00Z",
    ends_at: "2027-02-01T15:45:00Z",
    timezone: "America/Denver",
    direction: "outbound",
    pickup_summary: "Cedar Corner",
    destination_summary: "North Fields",
    cancelled_at: null,
    circle_name: "U10 Soccer",
    family_status: "joined",
    is_driver: true,
    has_driver: true,
  };

  const feedIcs = renderCalendarFeedIcs(
    [
      ride,
      {
        ...ride,
        id: "22222222-2222-2222-2222-222222222222",
        revision: 3,
        cancelled_at: "2027-01-31T10:00:00Z",
        is_driver: false,
        family_status: "invited",
      },
    ],
    {
      appOrigin: "https://pool.example.com/",
      now: new Date("2027-01-30T12:00:00Z"),
    },
  );

  assert.ok(feedIcs.includes("\r\n"));
  assert.ok(feedIcs.includes("SUMMARY:Driving carpool: Cedar Corner → North Fields"));
  assert.ok(feedIcs.includes("STATUS:CONFIRMED"));
  assert.ok(feedIcs.includes("SUMMARY:Cancelled: Cedar Corner → North Fields"));
  assert.ok(feedIcs.includes("STATUS:CANCELLED"));
  assert.ok(feedIcs.includes("SEQUENCE:4"));
  assert.ok(feedIcs.includes("URL:https://pool.example.com/app/rides/11111111-1111-1111-1111-111111111111"));

  const singleIcs = buildSingleRideIcs(
    {
      ...ride,
      is_driver: false,
      has_driver: false,
    },
    { now: new Date("2027-01-30T12:00:00Z") },
  );
  assert.ok(singleIcs.includes("SUMMARY:Carpool: Cedar Corner → North Fields"));
  assert.ok(singleIcs.includes("STATUS:TENTATIVE"));
  assert.ok(singleIcs.includes("LOCATION:North Fields"));
  assert.ok(!singleIcs.includes("742 Evergreen Terrace"));
});

test("calendarFeedHandler validates methods, token format, RPC status, and caching headers", async () => {
  const seen = [];
  const handler = calendarFeedHandler({
    supabaseUrl: "https://pool-db.example",
    serviceRoleKey: "service-role-key",
    appOrigin: "https://app.pool.example",
    now: () => new Date("2027-01-30T12:00:00Z"),
    fetcher: async (url, init) => {
      seen.push({ url, init });
      const body = JSON.parse(init.body);
      if (body.p_token_digest !== validDigest) {
        return new Response("null", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(
        JSON.stringify({
          valid: true,
          rides: [
            {
              id: "11111111-1111-1111-1111-111111111111",
              revision: 1,
              starts_at: "2027-02-01T15:00:00Z",
              ends_at: "2027-02-01T15:45:00Z",
              timezone: "UTC",
              direction: "outbound",
              pickup_summary: "Library",
              destination_summary: "Rink",
              cancelled_at: null,
              circle_name: "Hockey",
              family_status: "joined",
              is_driver: false,
              has_driver: true,
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    },
  });

  const methodDenied = await handler(
    new Request(`https://edge.example/calendar-feed?token=${validToken}`, {
      method: "POST",
    }),
  );
  assert.equal(methodDenied.status, 405);

  const malformed = await handler(
    new Request("https://edge.example/calendar-feed?token=not-hex"),
  );
  assert.equal(malformed.status, 404);
  assert.equal(seen.length, 0);

  const unknown = await handler(
    new Request(`https://edge.example/calendar-feed?token=${"b".repeat(64)}`),
  );
  assert.equal(unknown.status, 404);

  const ok = await handler(
    new Request(`https://edge.example/calendar-feed?token=${validToken}`),
  );
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("Content-Type"), "text/calendar; charset=utf-8");
  assert.equal(
    ok.headers.get("Cache-Control"),
    "private, max-age=300, no-transform",
  );
  const icsText = await ok.text();
  assert.ok(icsText.includes("SUMMARY:Carpool: Library → Rink"));

  const head = await handler(
    new Request(`https://edge.example/calendar-feed?token=${validToken}`, {
      method: "HEAD",
    }),
  );
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

test("RPC parsers validate status and rotated token payloads", () => {
  assert.deepEqual(
    parseCalendarFeedStatus({
      active: true,
      token_last4: "abcd",
      include_invited: true,
      rotated_at: "2027-01-30T12:00:00Z",
    }),
    {
      active: true,
      tokenLast4: "abcd",
      includeInvited: true,
      rotatedAt: "2027-01-30T12:00:00Z",
    },
  );
  assert.equal(parseRotatedCalendarFeed({ token: validToken, token_last4: "aaaa", include_invited: false, rotated_at: "2027-01-30T12:00:00Z" }).token, validToken);
  assert.throws(() => parseCalendarFeedStatus(null));
  assert.throws(() => parseRotatedCalendarFeed({ token: "short", token_last4: "hort", rotated_at: "2027-01-30T12:00:00Z" }));
});
