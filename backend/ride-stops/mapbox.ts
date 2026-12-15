export type Point = [longitude: number, latitude: number];

type AddressMatch = {
  geometry?: { coordinates?: Point };
  properties?: { match_code?: { confidence?: string } };
};

type OptimizationResponse = {
  code?: string;
  trips?: { duration?: number }[];
  waypoints?: { waypoint_index?: number }[];
};

type DirectionsResponse = {
  code?: string;
  routes?: { duration?: number }[];
};

const endpoint = "https://api.mapbox.com";

function validPoint(point: Point | undefined): point is Point {
  return Boolean(
    point && Number.isFinite(point[0]) && Math.abs(point[0]) <= 180 &&
      Number.isFinite(point[1]) && Math.abs(point[1]) <= 90,
  );
}

function validDuration(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 &&
      value < 86_400
    ? Math.round(value)
    : null;
}

export function mapboxStops(token: string, fetcher: typeof fetch) {
  async function get(path: string, parameters: Record<string, string> = {}) {
    const url = new URL(path, endpoint);
    url.search = new URLSearchParams({ ...parameters, access_token: token })
      .toString();
    const response = await fetcher(url, {
      signal: AbortSignal.timeout(6_000),
      redirect: "error",
    });
    if (!response.ok) throw new Error("mapbox_unavailable");
    return response;
  }

  return {
    async geocode(address: string): Promise<Point | null> {
      const response = await get("/search/geocode/v6/forward", {
        q: address,
        types: "address",
        limit: "2",
        autocomplete: "false",
        permanent: "false",
      });
      const data: { features?: AddressMatch[] } = await response.json();
      const candidates = data.features?.filter((feature) => {
        const confidence = feature.properties?.match_code?.confidence;
        return (confidence === "exact" || confidence === "high") &&
          validPoint(feature.geometry?.coordinates);
      });
      return candidates?.length === 1
        ? candidates[0].geometry!.coordinates!
        : null;
    },

    async optimizeOrder(
      points: Point[],
      options: { source: "first" | "any"; destination: "last" | "any" },
    ): Promise<{ orderedIndices: number[]; durationSeconds: number | null } | null> {
      if (points.length < 2 || points.length > 12) return null;
      const coordinates = points.map((point) => point.join(",")).join(";");
      const response = await get(
        `/optimized-trips/v1/mapbox/driving/${coordinates}`,
        {
          roundtrip: "false",
          source: options.source,
          destination: options.destination,
          overview: "false",
          steps: "false",
        },
      );
      const data: OptimizationResponse = await response.json();
      if (data.code !== "Ok" || data.waypoints?.length !== points.length) {
        return null;
      }
      const orderedIndices = new Array<number>(points.length).fill(-1);
      for (let inputIndex = 0; inputIndex < data.waypoints.length; inputIndex++) {
        const targetIndex = data.waypoints[inputIndex]?.waypoint_index;
        if (
          typeof targetIndex !== "number" ||
          !Number.isInteger(targetIndex) ||
          targetIndex < 0 ||
          targetIndex >= points.length ||
          orderedIndices[targetIndex] !== -1
        ) {
          return null;
        }
        orderedIndices[targetIndex] = inputIndex;
      }
      if (orderedIndices.some((index) => index === -1)) return null;
      return {
        orderedIndices,
        durationSeconds: validDuration(data.trips?.[0]?.duration),
      };
    },

    async routeDuration(points: Point[]): Promise<number | null> {
      if (points.length < 2 || points.length > 25) return null;
      const coordinates = points.map((point) => point.join(",")).join(";");
      const response = await get(
        `/directions/v5/mapbox/driving-traffic/${coordinates}`,
        {
          overview: "false",
          steps: "false",
          alternatives: "false",
        },
      );
      const data: DirectionsResponse = await response.json();
      if (data.code !== "Ok") return null;
      return validDuration(data.routes?.[0]?.duration);
    },
  };
}
