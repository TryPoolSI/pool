import { mapbox, type Point } from "./mapbox.ts";
import { mapViewport } from "./viewport.ts";

type Pin = {
  id: string;
  name: string;
  latitude: number;
  longitude: number;
  accuracy: number;
  updatedAt: string;
  expiresAt: string;
  isDriver: boolean;
  isYou: boolean;
};

type RideSnapshot = {
  status: "available" | "closed";
  pins: Pin[];
  destination: string | null;
  enRoute: boolean;
  retryAfterSeconds: number;
};

type Options = {
  supabaseUrl: string;
  publishableKey: string;
  mapboxPublicToken?: string;
  mapboxRoutingToken?: string;
  fetcher?: typeof fetch;
  now?: () => number;
};

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "private, no-store",
  "Content-Type": "application/json",
  "X-Content-Type-Options": "nosniff",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers });
}

function expiry(pins: Pin[]) {
  return new Date(Math.min(...pins.map((pin) => Date.parse(pin.expiresAt))))
    .toISOString();
}

export function rideMapHandler({
  supabaseUrl,
  publishableKey,
  mapboxPublicToken,
  mapboxRoutingToken,
  fetcher = fetch,
  now = Date.now,
}: Options) {
  const publicToken = mapboxPublicToken?.startsWith("pk.")
    ? mapboxPublicToken
    : undefined;
  const routingToken = mapboxRoutingToken || publicToken;
  const provider = routingToken ? mapbox(routingToken, fetcher) : null;

  return async (request: Request) => {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== "POST") {
      return json({ error: "method_not_allowed" }, 405);
    }
    const authorization = request.headers.get("authorization");
    if (!authorization || !/^Bearer [^\s]+$/.test(authorization)) {
      return json({ error: "sign_in_required" }, 401);
    }

    let payload: { rideId?: string } | null;
    try {
      payload = JSON.parse(await request.text());
    } catch {
      return json({ error: "invalid_ride" }, 400);
    }
    const rideId = payload?.rideId;
    if (
      typeof rideId !== "string" ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(rideId)
    ) {
      return json({ error: "invalid_ride" }, 400);
    }

    try {
      // PostgREST verifies the bearer token and the RPC checks current ride access
      // before accepting any provider request. No service-role client is used.
      const access = await fetcher(
        `${supabaseUrl}/rest/v1/rpc/ride_map_snapshot`,
        {
          method: "POST",
          headers: {
            authorization,
            apikey: publishableKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            p_ride_id: rideId,
            p_render: Boolean(publicToken),
          }),
          signal: AbortSignal.timeout(5_000),
          redirect: "error",
        },
      );
      if (access.status === 401) {
        return json({ error: "sign_in_required" }, 401);
      }
      if (access.status === 403 || access.status === 404) {
        return json({ error: "ride_unavailable" }, 404);
      }
      if (!access.ok) return json({ error: "ride_map_unavailable" }, 503);
      const snapshot: RideSnapshot = await access.json();
      const checkedAt = now();
      const pins = snapshot.pins.filter((pin) =>
        Date.parse(pin.expiresAt) > checkedAt
      );
      const markers = pins.slice(0, 99).map((pin, index) => ({
        label: String(index + 1),
        point: [pin.longitude, pin.latitude] as Point,
        isDriver: pin.isDriver,
      }));
      const people = pins.map((
        { latitude: _latitude, longitude: _longitude, ...pin },
        index,
      ) => ({
        ...pin,
        marker: markers[index]?.label ?? null,
      }));
      const base = {
        status: snapshot.status,
        checkedAt: new Date(checkedAt).toISOString(),
        pins: people,
        retryAfterSeconds: snapshot.retryAfterSeconds,
      };
      const result = (mapStatus: string, etaStatus: string) =>
        json({
          ...base,
          map: { status: mapStatus },
          eta: { status: etaStatus },
        });
      if (snapshot.status === "closed") return result("empty", "not-en-route");
      if (!provider || !publicToken) {
        return result("not-configured", "not-configured");
      }

      const driver = pins.find((pin) => pin.isDriver);
      const etaStatus = !snapshot.enRoute
        ? "not-en-route"
        : !driver
        ? "waiting-for-driver"
        : "unavailable";
      if (!markers.length) return result("empty", etaStatus);
      if (snapshot.retryAfterSeconds > 0) {
        return result(
          "rate-limited",
          etaStatus === "unavailable" ? "rate-limited" : etaStatus,
        );
      }

      let destination: Point | null = null;
      let eta: { status: string; arrivalAt?: string; expiresAt?: string } = {
        status: etaStatus,
      };
      if (snapshot.enRoute && driver && snapshot.destination) {
        try {
          destination = await provider.geocode(snapshot.destination);
          if (!destination) {
            eta = { status: "destination-unavailable" };
          } else {
            const duration = await provider.duration([
              driver.longitude,
              driver.latitude,
            ], destination);
            if (duration !== null && Date.parse(driver.expiresAt) > now()) {
              eta = {
                status: "ready",
                arrivalAt: new Date(checkedAt + duration * 1_000).toISOString(),
                expiresAt: driver.expiresAt,
              };
            }
          }
        } catch {
          // A routing outage still lets the device display the basemap and pins.
        }
      } else if (snapshot.enRoute && driver) {
        eta = { status: "destination-unavailable" };
      }
      const mapExpiry = expiry(pins.slice(0, markers.length));
      if (destination) {
        markers.push({ label: "D", point: destination, isDriver: false });
      }
      const map = Date.parse(mapExpiry) > now()
        ? {
          status: "ready",
          expiresAt: mapExpiry,
          ...mapViewport(markers, publicToken),
        }
        : { status: "unavailable" };
      return json({ ...base, map, eta });
    } catch {
      return json({ error: "ride_map_unavailable" }, 503);
    }
  };
}
