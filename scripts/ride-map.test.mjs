import assert from "node:assert/strict";
import { test } from "node:test";
import { rideMapHandler } from "../backend/ride-map/handler.ts";
import { mapViewport } from "../backend/ride-map/viewport.ts";

const rideId = "5b32961a-5cd3-4c17-83eb-f44e017f4e7a";
const now = Date.parse("2026-12-05T20:30:00.000Z");
const updatedAt = new Date(now - 10_000).toISOString();
const expiresAt = new Date(now + 80_000).toISOString();
const driver = {
  id: "private-user-id", name: "Driver Display Name", latitude: 39.75,
  longitude: -104.99, accuracy: 25, updatedAt, expiresAt, isDriver: true, isYou: false,
};
const snapshot = {
  status: "available", pins: [driver], enRoute: true,
  destination: "1437 Bannock St, Denver, CO", retryAfterSeconds: 0,
};

function request({ method = "POST", authorization = "Bearer ride-participant", body = { rideId } } = {}) {
  return new Request("https://pool-edge.example/ride-map", {
    method,
    headers: { ...(authorization ? { authorization } : {}), "content-type": "application/json" },
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });
}

function fixture(options = {}) {
  const calls = [];
  const handler = rideMapHandler({
    supabaseUrl: "https://pool-db.example",
    publishableKey: "test-publishable",
    mapboxPublicToken: options.keyless ? undefined : "pk.test-mapbox-public-key",
    mapboxRoutingToken: options.keyless ? undefined : "test-mapbox-routing-key",
    now: options.now ?? (() => now),
    async fetcher(input, init) {
      const url = new URL(input);
      calls.push({ url, init });
      if (url.hostname === "pool-db.example") {
        if (options.recheckedSnapshot && !JSON.parse(init.body).p_render) {
          return Response.json(options.recheckedSnapshot);
        }
        return options.accessStatus ? new Response(null, { status: options.accessStatus }) :
          Response.json(options.snapshot ?? snapshot);
      }
      assert.equal(url.hostname, "api.mapbox.com");
      assert.equal(url.searchParams.get("access_token"), "test-mapbox-routing-key");
      assert.equal(new Headers(init.headers).has("Authorization"), false);
      assert.doesNotMatch(url.href, /private-user-id|Driver(?:%20|\+)Display|ride-participant/);
      if (url.pathname.includes("geocode")) {
        assert.equal(url.searchParams.get("q"), snapshot.destination);
        assert.equal(url.searchParams.get("permanent"), "false");
        return Response.json({ features: [{
          geometry: { coordinates: [-104.9903, 39.7392] },
          properties: { match_code: { confidence: options.lowConfidence ? "low" : "exact" } },
        }] });
      }
      if (url.pathname.includes("directions")) {
        assert.match(url.pathname, /mapbox\/driving-traffic\/-104.99,39.75;-104.9903,39.7392/);
        return options.noRoute ? Response.json({ code: "NoRoute" }) :
          Response.json({ code: "Ok", routes: [{ duration: 841.1 }] });
      }
      assert.fail("The Edge Function should never fetch image bytes");
    },
  });
  return { handler, calls };
}

test("ride map rejects missing auth, invalid rides, and nonparticipants before Mapbox", async () => {
  const { handler, calls } = fixture({ accessStatus: 404 });
  assert.equal((await handler(request({ authorization: null }))).status, 401);
  assert.equal((await handler(request({ body: { rideId: "not-a-ride" } }))).status, 400);
  assert.equal((await handler(request({ method: "GET" }))).status, 405);
  assert.equal((await handler(request({ method: "OPTIONS" }))).status, 204);
  assert.equal((await handler(request())).status, 404);
  assert.deepEqual(calls.map(({ url }) => url.pathname), ["/rest/v1/rpc/ride_map_snapshot"]);
  assert.equal(calls[0].init.headers.authorization, "Bearer ride-participant");
});

test("ride map returns live text when credentials are missing without reserving a Mapbox request", async () => {
  const { handler, calls } = fixture({ keyless: true });
  const response = await handler(request());
  assert.equal(response.headers.get("Cache-Control"), "private, no-store");
  const data = await response.json();
  assert.equal(data.map.status, "not-configured");
  assert.equal(data.eta.status, "not-configured");
  assert.deepEqual(data.pins, [{ id: driver.id, name: driver.name, accuracy: 25,
    updatedAt, expiresAt, isDriver: true, isYou: false, marker: "1" }]);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].init.body), { p_ride_id: rideId, p_render: false });
});

test("ride map returns a provider map and live traffic arrival for the active driver", async () => {
  const { handler, calls } = fixture();
  const response = await handler(request());
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.map.status, "ready");
  assert.equal(data.map.expiresAt, expiresAt);
  const basemap = new URL(data.map.imageUri);
  assert.match(basemap.pathname, /^\/styles\/v1\/mapbox\/light-v11\/static\/[\d.,-]+\/640x360$/);
  assert.equal(basemap.searchParams.get("access_token"), "pk.test-mapbox-public-key");
  assert.deepEqual(data.map.markers.map(({ label }) => label), ["1", "D"]);
  assert.deepEqual(data.eta, { status: "ready", arrivalAt: new Date(now + 841_100).toISOString(), expiresAt });
  assert.deepEqual(calls.map(({ url }) => url.hostname), [
    "pool-db.example", "api.mapbox.com", "pool-db.example", "api.mapbox.com",
  ]);
  assert.equal(JSON.parse(calls[0].init.body).p_render, true);
  assert.equal(JSON.parse(calls[2].init.body).p_render, false);
  assert.doesNotMatch(JSON.stringify(data), /test-mapbox-routing-key|1437 Bannock|"latitude"|"longitude"/);
});

test("ride map routes only with a current, unexpired driver fix", async () => {
  for (const pins of [[], [{ ...driver, expiresAt: updatedAt }]]) {
    const { handler, calls } = fixture({
      recheckedSnapshot: { ...snapshot, pins, destination: null },
    });
    const data = await (await handler(request())).json();
    assert.deepEqual(data.pins, []);
    assert.equal(data.eta.status, "waiting-for-driver");
    assert.deepEqual(calls.map(({ url }) => url.hostname), [
      "pool-db.example", "api.mapbox.com", "pool-db.example",
    ]);
    assert.equal(JSON.parse(calls[2].init.body).p_render, false);
  }
});

test("ride map avoids vendor usage for closed or expired snapshots and refresh cooldowns", async () => {
  for (const [changes, mapStatus, etaStatus] of [
    [{ status: "closed", pins: [] }, "empty", "not-en-route"],
    [{ pins: [{ ...driver, expiresAt: updatedAt }] }, "empty", "waiting-for-driver"],
    [{ retryAfterSeconds: 31 }, "rate-limited", "rate-limited"],
  ]) {
    const { handler, calls } = fixture({ snapshot: { ...snapshot, ...changes } });
    const data = await (await handler(request())).json();
    assert.equal(data.map.status, mapStatus);
    assert.equal(data.eta.status, etaStatus);
    assert.equal(calls.length, 1);
  }
});

test("map and ETA preserve independent error states and reject low-confidence drop-offs", async () => {
  const unclear = fixture({ lowConfidence: true });
  const missing = await (await unclear.handler(request())).json();
  assert.equal(missing.map.status, "ready");
  assert.equal(missing.eta.status, "destination-unavailable");
  assert.equal(unclear.calls.length, 2);

  const routeDown = fixture({ noRoute: true });
  const result = await (await routeDown.handler(request())).json();
  assert.equal(result.map.status, "ready");
  assert.equal(result.eta.status, "unavailable");
});

test("the basemap centers across the date line without embedding adult coordinates", () => {
  const { imageUri, markers } = mapViewport([
    { label: "1", point: [179.97, 11], isDriver: true },
    { label: "2", point: [-179.91, 12], isDriver: false },
  ], "pk.test");
  const longitude = Number(new URL(imageUri).pathname.split("/").at(-2).split(",")[0]);
  assert.ok(Math.abs(longitude) > 179);
  assert.ok(markers.every(({ x, y }) => x > 0 && x < 1 && y > 0 && y < 1));
  assert.doesNotMatch(imageUri, /179\.97|179\.91|geojson|pin-s/);
});
