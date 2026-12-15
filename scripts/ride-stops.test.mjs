import assert from "node:assert/strict";
import { test } from "node:test";
import { rideStopsHandler } from "../backend/ride-stops/handler.ts";
import {
  applySuggestedOrder,
  formatDriveMinutes,
  moveStop,
  stopError,
  stopsForKind,
} from "../src/lib/ride-stops.ts";

const rideId = "5b32961a-5cd3-4c17-83eb-f44e017f4e7a";
const stop1 = "11111111-1111-4111-8111-111111111111";
const stop2 = "22222222-2222-4222-8222-222222222222";
const stop3 = "33333333-3333-4333-8333-333333333333";

const pickupContext = {
  kind: "pickup",
  anchor: "1437 Bannock St, Denver, CO",
  stops: [
    { id: stop1, stopOrder: 1, address: "100 Elm St, Denver, CO" },
    { id: stop2, stopOrder: 2, address: "200 Oak St, Denver, CO" },
  ],
  retryAfterSeconds: 0,
};

const dropoffContext = {
  kind: "dropoff",
  anchor: "1437 Bannock St, Denver, CO",
  stops: [
    { id: stop1, stopOrder: 1, address: "100 Elm St, Denver, CO" },
    { id: stop2, stopOrder: 2, address: "200 Oak St, Denver, CO" },
    { id: stop3, stopOrder: 3, address: "300 Pine St, Denver, CO" },
  ],
  retryAfterSeconds: 0,
};

const coordsByAddress = {
  "100 Elm St, Denver, CO": [-104.99, 39.75],
  "200 Oak St, Denver, CO": [-104.95, 39.74],
  "300 Pine St, Denver, CO": [-104.91, 39.73],
  "1437 Bannock St, Denver, CO": [-104.9903, 39.7392],
};

function request({
  method = "POST",
  authorization = "Bearer creator-session-token",
  body = { rideId, kind: "pickup" },
} = {}) {
  return new Request("https://pool-edge.example/ride-stops", {
    method,
    headers: {
      ...(authorization ? { authorization } : {}),
      "content-type": "application/json",
    },
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
}

function fixture(options = {}) {
  const calls = [];
  const handler = rideStopsHandler({
    supabaseUrl: "https://pool-db.example",
    publishableKey: "test-publishable",
    mapboxPublicToken: options.keyless ? undefined : "pk.test-mapbox-public-key",
    mapboxRoutingToken: options.keyless ? undefined : "test-mapbox-routing-key",
    async fetcher(input, init) {
      const url = new URL(input);
      calls.push({ url, init });
      if (url.hostname === "pool-db.example") {
        if (options.accessStatus) {
          return new Response(null, { status: options.accessStatus });
        }
        return Response.json(options.context ?? pickupContext);
      }
      assert.equal(url.hostname, "api.mapbox.com");
      assert.equal(url.searchParams.get("access_token"), "test-mapbox-routing-key");
      assert.equal(new Headers(init.headers).has("Authorization"), false);
      assert.doesNotMatch(
        url.href,
        new RegExp(`${rideId}|${stop1}|${stop2}|${stop3}|creator-session-token`),
      );
      if (url.pathname.includes("/search/geocode/v6/forward")) {
        const query = url.searchParams.get("q");
        assert.equal(url.searchParams.get("permanent"), "false");
        if (options.unresolvedAddresses?.includes(query)) {
          return Response.json({
            features: [{
              geometry: { coordinates: [-104.99, 39.75] },
              properties: { match_code: { confidence: "low" } },
            }],
          });
        }
        const coordinates = coordsByAddress[query];
        return Response.json({
          features: coordinates
            ? [{
              geometry: { coordinates },
              properties: { match_code: { confidence: "exact" } },
            }]
            : [],
        });
      }
      if (url.pathname.includes("/optimized-trips/v1/mapbox/driving/")) {
        const roundtrip = url.searchParams.get("roundtrip");
        const source = url.searchParams.get("source");
        const destination = url.searchParams.get("destination");
        assert.equal(url.searchParams.get("overview"), "false");
        assert.equal(url.searchParams.get("steps"), "false");
        // Mapbox Optimization v1 only supports source=first&destination=last when roundtrip=false.
        if (roundtrip === "false" && (source !== "first" || destination !== "last")) {
          return Response.json(
            {
              code: "InvalidInput",
              message: "Unsupported source/destination combination for roundtrip=false",
            },
            { status: 422 },
          );
        }
        if (options.optimizationError) {
          return new Response(null, { status: 503 });
        }
        const coords = url.pathname.split("/").at(-1).split(";");
        if (options.optimizationResponder) {
          return Response.json(options.optimizationResponder(coords, url));
        }
        if (options.optimizationResponse) {
          return Response.json(options.optimizationResponse);
        }
        // Default 2-stop pickup: starting at Oak (-104.95,39.74) is faster than Elm (-104.99,39.75).
        const startsAtOak = coords[0] === "-104.95,39.74";
        return Response.json({
          code: "Ok",
          trips: [{ duration: startsAtOak ? 742.4 : 890.2 }],
          waypoints: coords.map((_, index) => ({ waypoint_index: index })),
        });
      }
      if (url.pathname.includes("/directions/v5/mapbox/driving-traffic/")) {
        const coords = url.pathname.split("/").at(-1);
        const swappedFirst = coords.startsWith("-104.95,39.74;");
        return Response.json({
          code: "Ok",
          routes: [{ duration: swappedFirst ? 610 : 890 }],
        });
      }
      assert.fail(`Unexpected URL: ${url.href}`);
    },
  });
  return { handler, calls };
}

test("ride stops handler rejects missing auth, invalid payloads, and unauthorized callers before Mapbox", async () => {
  const { handler, calls } = fixture({ accessStatus: 404 });
  assert.equal((await handler(request({ authorization: null }))).status, 401);
  assert.equal((await handler(request({ body: { rideId: "bad", kind: "pickup" } }))).status, 400);
  assert.equal((await handler(request({ body: { rideId, kind: "both" } }))).status, 400);
  assert.equal((await handler(request({ method: "GET" }))).status, 405);
  assert.equal((await handler(request({ method: "OPTIONS" }))).status, 204);
  assert.equal((await handler(request())).status, 404);
  assert.deepEqual(calls.map(({ url }) => url.pathname), [
    "/rest/v1/rpc/ride_stops_optimization_context",
  ]);
  assert.equal(calls[0].init.headers.authorization, "Bearer creator-session-token");

  const locked = fixture({ accessStatus: 423 });
  assert.equal((await locked.handler(request())).status, 409);
  assert.equal(locked.calls.length, 1);
});

test("ride stops handler falls back gracefully when Mapbox tokens are not configured", async () => {
  const { handler, calls } = fixture({ keyless: true });
  const response = await handler(request());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  assert.deepEqual(await response.json(), {
    status: "not-configured",
    kind: "pickup",
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    p_ride_id: rideId,
    p_kind: "pickup",
    p_reserve: false,
  });
});

test("ride stops handler suggests fastest pickup order ending at destination without leaking coordinates or tokens", async () => {
  const { handler, calls } = fixture();
  const response = await handler(request());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  const data = await response.json();
  assert.deepEqual(data, {
    status: "ready",
    kind: "pickup",
    suggestedStopIds: [stop2, stop1],
    alreadyOptimal: false,
    durationSeconds: 742,
  });
  const optCalls = calls.filter(({ url }) => url.pathname.includes("/optimized-trips/"));
  assert.equal(optCalls.length, 2);
  for (const optCall of optCalls) {
    assert.equal(optCall.url.searchParams.get("roundtrip"), "false");
    assert.equal(optCall.url.searchParams.get("source"), "first");
    assert.equal(optCall.url.searchParams.get("destination"), "last");
  }
  assert.doesNotMatch(
    JSON.stringify(data),
    /test-mapbox-routing-key|100 Elm|200 Oak|1437 Bannock|-104\.99/,
  );
});

test("ride stops handler suggests fastest 3-stop pickup order with supported Mapbox parameters", async () => {
  const pickup3Context = {
    kind: "pickup",
    anchor: "1437 Bannock St, Denver, CO",
    stops: [
      { id: stop1, stopOrder: 1, address: "100 Elm St, Denver, CO" },
      { id: stop2, stopOrder: 2, address: "200 Oak St, Denver, CO" },
      { id: stop3, stopOrder: 3, address: "300 Pine St, Denver, CO" },
    ],
    retryAfterSeconds: 0,
  };
  const { handler, calls } = fixture({
    context: pickup3Context,
    optimizationResponder(coords) {
      // Candidate starting at Pine (-104.91,39.73): [Pine, Elm, Oak, Anchor]
      // Optimize middle stops to Pine -> Oak -> Elm -> Anchor (810s).
      if (coords[0] === "-104.91,39.73") {
        return {
          code: "Ok",
          trips: [{ duration: 810 }],
          waypoints: [
            { waypoint_index: 0 },
            { waypoint_index: 2 },
            { waypoint_index: 1 },
            { waypoint_index: 3 },
          ],
        };
      }
      return {
        code: "Ok",
        trips: [{ duration: 1150 }],
        waypoints: coords.map((_, index) => ({ waypoint_index: index })),
      };
    },
  });
  const data = await (await handler(request({ body: { rideId, kind: "pickup" } }))).json();
  assert.deepEqual(data, {
    status: "ready",
    kind: "pickup",
    suggestedStopIds: [stop3, stop2, stop1],
    alreadyOptimal: false,
    durationSeconds: 810,
  });
  const optCalls = calls.filter(({ url }) => url.pathname.includes("/optimized-trips/"));
  assert.equal(optCalls.length, 3);
  for (const optCall of optCalls) {
    assert.equal(optCall.url.searchParams.get("roundtrip"), "false");
    assert.equal(optCall.url.searchParams.get("source"), "first");
    assert.equal(optCall.url.searchParams.get("destination"), "last");
  }
});

test("ride stops handler suggests fastest drop-off order starting from pickup anchor", async () => {
  const { handler, calls } = fixture({
    context: dropoffContext,
    optimizationResponder(coords) {
      // Candidate ending at Oak (-104.95,39.74): [Anchor, Elm, Pine, Oak]
      // Optimize middle stops to Anchor -> Pine (stop3) -> Elm (stop1) -> Oak (stop2) (960s).
      if (coords.at(-1) === "-104.95,39.74") {
        return {
          code: "Ok",
          trips: [{ duration: 960 }],
          waypoints: [
            { waypoint_index: 0 },
            { waypoint_index: 2 },
            { waypoint_index: 1 },
            { waypoint_index: 3 },
          ],
        };
      }
      return {
        code: "Ok",
        trips: [{ duration: 1200 }],
        waypoints: coords.map((_, index) => ({ waypoint_index: index })),
      };
    },
  });
  const response = await handler(request({ body: { rideId, kind: "dropoff" } }));
  const data = await response.json();
  assert.deepEqual(data, {
    status: "ready",
    kind: "dropoff",
    suggestedStopIds: [stop3, stop1, stop2],
    alreadyOptimal: false,
    durationSeconds: 960,
  });
  const optCalls = calls.filter(({ url }) => url.pathname.includes("/optimized-trips/"));
  assert.equal(optCalls.length, 3);
  for (const optCall of optCalls) {
    assert.equal(optCall.url.searchParams.get("roundtrip"), "false");
    assert.equal(optCall.url.searchParams.get("source"), "first");
    assert.equal(optCall.url.searchParams.get("destination"), "last");
  }
});

test("ride stops handler reports alreadyOptimal when suggested order matches current order", async () => {
  const { handler } = fixture({
    optimizationResponder(coords) {
      const startsAtElm = coords[0] === "-104.99,39.75";
      return {
        code: "Ok",
        trips: [{ duration: startsAtElm ? 540 : 720 }],
        waypoints: coords.map((_, index) => ({ waypoint_index: index })),
      };
    },
  });
  const data = await (await handler(request())).json();
  assert.deepEqual(data, {
    status: "ready",
    kind: "pickup",
    suggestedStopIds: [stop1, stop2],
    alreadyOptimal: true,
    durationSeconds: 540,
  });
});

test("ride stops handler falls back to Directions comparison for 2-stop routes when Optimization fails", async () => {
  const { handler, calls } = fixture({ optimizationError: true });
  const data = await (await handler(request())).json();
  assert.deepEqual(data, {
    status: "ready",
    kind: "pickup",
    suggestedStopIds: [stop2, stop1],
    alreadyOptimal: false,
    durationSeconds: 610,
  });
  assert.equal(
    calls.filter(({ url }) => url.pathname.includes("/directions/")).length,
    2,
  );
});

test("ride stops handler skips Mapbox for <2 stops, >11 stops, cooldowns, and handles unresolved addresses", async () => {
  for (const [context, expected] of [
    [{ ...pickupContext, stops: [pickupContext.stops[0]] }, { status: "not-enough-stops", kind: "pickup", suggestedStopIds: [stop1] }],
    [{ ...pickupContext, retryAfterSeconds: 12, stops: [] }, { status: "rate-limited", kind: "pickup", retryAfterSeconds: 12 }],
    [
      {
        ...pickupContext,
        stops: Array.from({ length: 12 }, (_, i) => ({
          id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
          stopOrder: i + 1,
          address: `${100 + i} Elm St, Denver, CO`,
        })),
      },
      { status: "too-many-stops", kind: "pickup" },
    ],
  ]) {
    const { handler, calls } = fixture({ context });
    assert.deepEqual(await (await handler(request())).json(), expected);
    assert.equal(calls.length, 1);
  }

  const badStop = fixture({ unresolvedAddresses: ["200 Oak St, Denver, CO"] });
  assert.deepEqual(await (await badStop.handler(request())).json(), {
    status: "addresses-unavailable",
    kind: "pickup",
    unresolvedStopIds: [stop2],
  });

  const badAnchor = fixture({ unresolvedAddresses: ["1437 Bannock St, Denver, CO"] });
  assert.deepEqual(await (await badAnchor.handler(request())).json(), {
    status: "anchor-unavailable",
    kind: "pickup",
  });
});

test("client stop helpers group, move, validate suggestions, and format durations cleanly", () => {
  const stops = [
    { id: stop2, ride_id: rideId, stop_order: 2, kind: "pickup", family_id: "f2", child_id: null, label: "Oak", address: "200 Oak St" },
    { id: stop1, ride_id: rideId, stop_order: 1, kind: "pickup", family_id: "f1", child_id: null, label: "Elm", address: "100 Elm St" },
    { id: stop3, ride_id: rideId, stop_order: 1, kind: "dropoff", family_id: "f1", child_id: null, label: "Pine", address: "300 Pine St" },
  ];
  const pickups = stopsForKind(stops, "pickup");
  assert.deepEqual(pickups.map((s) => s.id), [stop1, stop2]);
  assert.equal(moveStop(pickups, stop1, "up"), null);
  assert.equal(moveStop(pickups, stop2, "down"), null);
  assert.deepEqual(moveStop(pickups, stop1, "down"), [stop2, stop1]);
  assert.deepEqual(moveStop(pickups, stop2, "up"), [stop2, stop1]);

  assert.deepEqual(applySuggestedOrder(pickups, [stop2, stop1])?.map((s) => s.id), [stop2, stop1]);
  assert.equal(applySuggestedOrder(pickups, [stop1, stop1]), null);
  assert.equal(applySuggestedOrder(pickups, [stop1]), null);

  assert.equal(formatDriveMinutes(45), "about 1 min");
  assert.equal(formatDriveMinutes(742), "about 12 min");
  assert.equal(formatDriveMinutes(3600), "about 1 hr");
  assert.equal(formatDriveMinutes(4500), "about 1 hr 15 min");
  assert.equal(formatDriveMinutes(null), null);

  assert.match(stopError("PT423"), /locked once the ride has started/);
  assert.match(stopError("PT409", "stale_stops"), /stop list just changed/);
  assert.match(stopError("PT409", "other_family_stops_exist"), /Other families already added stops/);
});
