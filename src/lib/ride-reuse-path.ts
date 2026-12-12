export type RideReuseMode = "return" | "next-week";

export const rideReuseLabels = {
  return: "Add return ride",
  "next-week": "Repeat next week",
} as const satisfies Record<RideReuseMode, string>;

export function rideReusePath(mode: RideReuseMode, source: string) {
  return `/app/rides/new?reuse=${mode}&source=${source}` as const;
}

export const unavailableRideReusePath = "/app/rides/new?reuseUnavailable=1";

export function parseRideReuse(
  params: Record<string, string | string[] | undefined>,
) {
  const { reuse, source, family, circle, date, reuseUnavailable } = params;
  if (
    reuse === undefined &&
    source === undefined &&
    reuseUnavailable === undefined
  )
    return { kind: "ordinary" } as const;
  if (
    (reuse !== "return" && reuse !== "next-week") ||
    typeof source !== "string" ||
    !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(source) ||
    family !== undefined ||
    circle !== undefined ||
    date !== undefined ||
    reuseUnavailable !== undefined
  )
    return { kind: "unavailable" } as const;
  return { kind: "reuse", mode: reuse, source: source.toLowerCase() } as const;
}
