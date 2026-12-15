import { mapboxStops, type Point } from "./mapbox.ts";

type StopKind = "pickup" | "dropoff";

type ContextStop = {
  id: string;
  stopOrder: number;
  address: string;
};

type OptimizationContext = {
  kind: StopKind;
  anchor: string | null;
  stops: ContextStop[];
  retryAfterSeconds: number;
};

type Options = {
  supabaseUrl: string;
  publishableKey: string;
  mapboxPublicToken?: string;
  mapboxRoutingToken?: string;
  fetcher?: typeof fetch;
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

const uuidPattern = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers });
}

function contextError(status: number) {
  if (status === 401) return json({ error: "sign_in_required" }, 401);
  if (status === 403 || status === 404) {
    return json({ error: "ride_unavailable" }, 404);
  }
  if (status === 409 || status === 423) {
    return json({ error: "ride_locked" }, 409);
  }
  return json({ error: "ride_stops_unavailable" }, 503);
}

type CandidateRoute = {
  inputPoints: Point[];
  mapOrderedIndices: (orderedIndices: number[]) => number[];
};

function buildOptimizationCandidates(
  kind: StopKind,
  stopPoints: Point[],
  anchorPoint: Point | null,
): CandidateRoute[] {
  const indices = stopPoints.map((_, index) => index);

  // Mapbox Optimization v1 with roundtrip=false only supports source=first&destination=last.
  // To keep the non-anchor endpoint free, evaluate each candidate for that free endpoint.
  if (anchorPoint) {
    if (kind === "pickup") {
      return indices.map((startIndex) => {
        const candidateStops = [
          startIndex,
          ...indices.filter((index) => index !== startIndex),
        ];
        return {
          inputPoints: [
            ...candidateStops.map((index) => stopPoints[index]),
            anchorPoint,
          ],
          mapOrderedIndices: (orderedIndices) =>
            orderedIndices
              .filter((index) => index < candidateStops.length)
              .map((index) => candidateStops[index]),
        };
      });
    }

    return indices.map((endIndex) => {
      const candidateStops = [
        ...indices.filter((index) => index !== endIndex),
        endIndex,
      ];
      return {
        inputPoints: [
          anchorPoint,
          ...candidateStops.map((index) => stopPoints[index]),
        ],
        mapOrderedIndices: (orderedIndices) =>
          orderedIndices
            .filter((index) => index > 0)
            .map((index) => candidateStops[index - 1]),
      };
    });
  }

  return indices.slice(1).map((endIndex) => {
    const candidateStops = [
      0,
      ...indices.slice(1).filter((index) => index !== endIndex),
      endIndex,
    ];
    return {
      inputPoints: candidateStops.map((index) => stopPoints[index]),
      mapOrderedIndices: (orderedIndices) =>
        orderedIndices.map((index) => candidateStops[index]),
    };
  });
}

function isCurrentOrder(stopOrderIndices: number[]): boolean {
  return stopOrderIndices.every((stopIndex, position) => stopIndex === position);
}

async function optimizeWithDirectionsFallback(
  provider: ReturnType<typeof mapboxStops>,
  kind: StopKind,
  stopPoints: Point[],
  anchorPoint: Point | null,
): Promise<{ stopOrderIndices: number[]; durationSeconds: number | null } | null> {
  const candidates = buildOptimizationCandidates(kind, stopPoints, anchorPoint);

  try {
    const results = await Promise.all(
      candidates.map(async (candidate) => {
        const optimized = await provider.optimizeOrder(candidate.inputPoints);
        if (!optimized || optimized.durationSeconds === null) return null;
        const stopOrderIndices = candidate.mapOrderedIndices(
          optimized.orderedIndices,
        );
        if (stopOrderIndices.length !== stopPoints.length) return null;
        return {
          stopOrderIndices,
          durationSeconds: optimized.durationSeconds,
        };
      }),
    );

    if (results.length > 0 && results.every((result) => result !== null)) {
      let best = results[0]!;
      for (let i = 1; i < results.length; i++) {
        const current = results[i]!;
        if (
          current.durationSeconds < best.durationSeconds ||
          (current.durationSeconds === best.durationSeconds &&
            isCurrentOrder(current.stopOrderIndices) &&
            !isCurrentOrder(best.stopOrderIndices))
        ) {
          best = current;
        }
      }
      return best;
    }
  } catch {
    // Fall back to Directions comparison for 2-stop routes when Optimization is unavailable.
  }

  if (stopPoints.length === 2 && anchorPoint) {
    try {
      const currentRoute = kind === "pickup"
        ? [stopPoints[0], stopPoints[1], anchorPoint]
        : [anchorPoint, stopPoints[0], stopPoints[1]];
      const swappedRoute = kind === "pickup"
        ? [stopPoints[1], stopPoints[0], anchorPoint]
        : [anchorPoint, stopPoints[1], stopPoints[0]];
      const [currentDuration, swappedDuration] = await Promise.all([
        provider.routeDuration(currentRoute),
        provider.routeDuration(swappedRoute),
      ]);
      if (currentDuration !== null && swappedDuration !== null) {
        return swappedDuration < currentDuration
          ? { stopOrderIndices: [1, 0], durationSeconds: swappedDuration }
          : { stopOrderIndices: [0, 1], durationSeconds: currentDuration };
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function rideStopsHandler({
  supabaseUrl,
  publishableKey,
  mapboxPublicToken,
  mapboxRoutingToken,
  fetcher = fetch,
}: Options) {
  const publicToken = mapboxPublicToken?.startsWith("pk.")
    ? mapboxPublicToken
    : undefined;
  const routingToken = mapboxRoutingToken || publicToken;
  const provider = routingToken ? mapboxStops(routingToken, fetcher) : null;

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

    let payload: { rideId?: unknown; kind?: unknown } | null;
    try {
      payload = JSON.parse(await request.text());
    } catch {
      return json({ error: "invalid_request" }, 400);
    }
    const rideId = payload?.rideId;
    const kind = payload?.kind;
    if (
      typeof rideId !== "string" ||
      !uuidPattern.test(rideId) ||
      (kind !== "pickup" && kind !== "dropoff")
    ) {
      return json({ error: "invalid_request" }, 400);
    }

    try {
      // Authorize through PostgREST using the caller's JWT. The RPC returns
      // only stop IDs and addresses — never child names, family names, or user IDs.
      const access = await fetcher(
        `${supabaseUrl}/rest/v1/rpc/ride_stops_optimization_context`,
        {
          method: "POST",
          headers: {
            authorization,
            apikey: publishableKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            p_ride_id: rideId,
            p_kind: kind,
            p_reserve: Boolean(provider),
          }),
          signal: AbortSignal.timeout(5_000),
          redirect: "error",
        },
      );
      if (!access.ok) return contextError(access.status);
      const context: OptimizationContext = await access.json();

      if (context.retryAfterSeconds > 0) {
        return json({
          status: "rate-limited",
          kind,
          retryAfterSeconds: context.retryAfterSeconds,
        });
      }

      const stops = Array.isArray(context.stops) ? context.stops : [];
      if (stops.length < 2) {
        return json({
          status: "not-enough-stops",
          kind,
          suggestedStopIds: stops.map((stop) => stop.id),
        });
      }
      if (!provider) {
        return json({
          status: "not-configured",
          kind,
        });
      }
      if (stops.length > 11) {
        return json({
          status: "too-many-stops",
          kind,
        });
      }

      // Temporary geocoding only; coordinates are never persisted or returned.
      const geocodedStops = await Promise.all(
        stops.map(async (stop) => {
          try {
            return { stop, point: await provider.geocode(stop.address) };
          } catch {
            return { stop, point: null };
          }
        }),
      );
      const unresolvedStopIds = geocodedStops
        .filter((entry) => !entry.point)
        .map((entry) => entry.stop.id);
      if (unresolvedStopIds.length > 0) {
        return json({
          status: "addresses-unavailable",
          kind,
          unresolvedStopIds,
        });
      }

      let anchorPoint: Point | null = null;
      if (context.anchor) {
        try {
          anchorPoint = await provider.geocode(context.anchor);
        } catch {
          anchorPoint = null;
        }
      }

      if (stops.length === 2 && !anchorPoint) {
        return json({
          status: "anchor-unavailable",
          kind,
        });
      }

      const stopPoints = geocodedStops.map((entry) => entry.point!);
      const suggestion = await optimizeWithDirectionsFallback(
        provider,
        kind,
        stopPoints,
        anchorPoint,
      );
      if (!suggestion) {
        return json({
          status: "unavailable",
          kind,
        });
      }

      const currentStopIds = stops.map((stop) => stop.id);
      const suggestedStopIds = suggestion.stopOrderIndices.map(
        (index) => stops[index].id,
      );
      const alreadyOptimal = suggestedStopIds.every(
        (id, index) => id === currentStopIds[index],
      );

      return json({
        status: "ready",
        kind,
        suggestedStopIds,
        alreadyOptimal,
        durationSeconds: suggestion.durationSeconds,
      });
    } catch {
      return json({ error: "ride_stops_unavailable" }, 503);
    }
  };
}
