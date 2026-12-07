export type Point = [longitude: number, latitude: number];

type AddressMatch = {
  geometry?: { coordinates?: Point };
  properties?: { match_code?: { confidence?: string } };
};

const endpoint = "https://api.mapbox.com";

function validPoint(point: Point | undefined): point is Point {
  return Boolean(
    point && Number.isFinite(point[0]) && Math.abs(point[0]) <= 180 &&
      Number.isFinite(point[1]) && Math.abs(point[1]) <= 90,
  );
}

export function mapbox(token: string, fetcher: typeof fetch) {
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
      // A landmark, ambiguous match, or incomplete address must not yield an ETA.
      return candidates?.length === 1
        ? candidates[0].geometry!.coordinates!
        : null;
    },
    async duration(origin: Point, destination: Point): Promise<number | null> {
      const response = await get(
        `/directions/v5/mapbox/driving-traffic/${origin.join(",")};${
          destination.join(",")
        }`,
        {
          overview: "false",
          steps: "false",
          alternatives: "false",
        },
      );
      const data: { code?: string; routes?: { duration?: number }[] } =
        await response.json();
      const duration = data.routes?.[0]?.duration;
      return data.code === "Ok" && typeof duration === "number" &&
          Number.isFinite(duration) && duration >= 0 && duration < 86400
        ? duration
        : null;
    },
  };
}
