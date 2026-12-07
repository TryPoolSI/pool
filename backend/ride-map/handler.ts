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

function snapshotError(status: number) {
  if (status === 401) return json({ error: "sign_in_required" }, 401);
  if (status === 403 || status === 404) {
    return json({ error: "ride_unavailable" }, 404);
  }
  return json({ error: "ride_map_unavailable" }, 503);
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

    // Both reads use the viewer's current ride permissions through PostgREST.
    const readSnapshot = (render: boolean) =>
      fetcher(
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
            p_render: render,
          }),
          signal: AbortSignal.timeout(5_000),
          redirect: "error",
        },
      );

    try {
      const access = await readSnapshot(Boolean(publicToken));
      if (!access.ok) return snapshotError(access.status);
      let snapshot: RideSnapshot = await access.json();
      const { destination: address, retryAfterSeconds } = snapshot;
      let checkedAt = now();
      let pins = snapshot.pins.filter((pin) =>
        Date.parse(pin.expiresAt) > checkedAt
      );
      let driver = pins.find((pin) => pin.isDriver);
      let destination: Point | null = null;
      let eta: { status: string; arrivalAt?: string; expiresAt?: string } | undefined;

      if (provider && publicToken && snapshot.status === "available" &&
        !retryAfterSeconds && snapshot.enRoute && driver && address) {
        try {
          destination = await provider.geocode(address);
          if (!destination) eta = { status: "destination-unavailable" };
        } catch {
          // A geocoding outage still lets the device display the basemap.
        }
        if (destination) {
          // Geocoding can outlast the share. Read the current assignment and
          // pins without reserving a second render before sending a driver fix.
          const current = await readSnapshot(false);
          if (!current.ok) return snapshotError(current.status);
          snapshot = await current.json();
          checkedAt = now();
          pins = snapshot.pins.filter((pin) => Date.parse(pin.expiresAt) > checkedAt);
          driver = pins.find((pin) => pin.isDriver);
          if (snapshot.status === "available" && snapshot.enRoute && driver) {
            try {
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
            } catch {
              // A routing outage still lets the device display the basemap.
            }
          }
        }
      }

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
        retryAfterSeconds,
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

      const etaStatus = !snapshot.enRoute
        ? "not-en-route"
        : !driver
        ? "waiting-for-driver"
        : "unavailable";
      if (!markers.length) return result("empty", etaStatus);
      if (retryAfterSeconds > 0) {
        return result(
          "rate-limited",
          etaStatus === "unavailable" ? "rate-limited" : etaStatus,
        );
      }

      const mapExpiry = expiry(pins.slice(0, markers.length));
      if (destination && snapshot.enRoute) {
        markers.push({ label: "D", point: destination, isDriver: false });
      }
      const map = Date.parse(mapExpiry) > now()
        ? {
          status: "ready",
          expiresAt: mapExpiry,
          ...mapViewport(markers, publicToken),
        }
        : { status: "unavailable" };
      return json({
        ...base,
        map,
        eta: eta ?? {
          status: etaStatus === "unavailable" && !address
            ? "destination-unavailable"
            : etaStatus,
        },
      });
    } catch {
      return json({ error: "ride_map_unavailable" }, 503);
    }
  };
}
