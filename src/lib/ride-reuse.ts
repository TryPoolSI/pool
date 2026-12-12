import {
  addDays,
  isRepeatedLocalTime,
  zonedInstant,
  type RideOffer,
} from "./rides";
import type { RideReuseMode } from "./ride-reuse-path";

export const returnBuffers = [30, 60, 90, 120] as const;
export type RidePlanningPreferences = {
  returnBuffer: number;
  preselectOriginalFamilies: boolean;
};
export const defaultRidePlanningPreferences: RidePlanningPreferences = {
  returnBuffer: 60,
  preselectOriginalFamilies: true,
};

type RideTimes = Pick<RideOffer, "starts_at" | "ends_at" | "timezone">;
type Locations = Pick<RideOffer, "pickup_summary" | "destination_summary"> & {
  pickup: string;
  destination: string;
};
type Occurrence = "earlier" | "later";
type Endpoint = { date: string; time: string; occurrence?: Occurrence };

function localEndpoint(instant: number, timezone: string): Endpoint {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(
    formatter.formatToParts(instant).map(({ type, value }) => [type, value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
  };
}

function nextWeekEndpoint(instant: string, timezone: string): Endpoint {
  const { date, time } = localEndpoint(Date.parse(instant), timezone);
  return { date: addDays(date, 7), time };
}

function returnEndpoint(instant: number, timezone: string): Endpoint {
  const endpoint = localEndpoint(instant, timezone);
  if (!isRepeatedLocalTime(endpoint.date, endpoint.time, timezone))
    return endpoint;
  const later = zonedInstant(
    `${endpoint.date}T${endpoint.time}`,
    timezone,
    "later",
  );
  const occurrence =
    Date.parse(later) === Math.floor(instant / 60_000) * 60_000
      ? "later"
      : "earlier";
  return { ...endpoint, occurrence };
}

export function canReuseRide(ride: RideOffer, activeFamilyId?: string) {
  // ride_offer already limits access to current circle members. Exact access
  // alone can also come from driving, so require joined participation here.
  return (
    ride.family_id === activeFamilyId &&
    ride.status === "joined" &&
    !ride.cancelled_at
  );
}

export function isReuseDateEligible(
  mode: RideReuseMode,
  ride: RideTimes & Pick<RideOffer, "direction">,
  now = Date.now(),
) {
  const zone = ride.timezone;
  if (mode === "return") {
    return (
      ride.direction === "outbound" &&
      localEndpoint(Date.parse(ride.ends_at), zone).date >=
        localEndpoint(now, zone).date
    );
  }
  const pickup = nextWeekEndpoint(ride.starts_at, zone);
  const proposed = `${pickup.date}T${pickup.time}`;
  try {
    return Date.parse(zonedInstant(proposed, zone, "later")) > now;
  } catch {
    // A skipped clock time is still editable if its wall time is ahead.
    const current = localEndpoint(now, zone);
    return proposed > `${current.date}T${current.time}`;
  }
}

export function reuseTimes(
  mode: RideReuseMode,
  ride: RideTimes,
  returnBuffer: number,
) {
  const zone = ride.timezone;
  if (mode === "next-week") {
    return {
      pickup: nextWeekEndpoint(ride.starts_at, zone),
      dropoff: nextWeekEndpoint(ride.ends_at, zone),
    };
  }
  const originalEnd = Date.parse(ride.ends_at);
  const pickup = originalEnd + returnBuffer * 60_000;
  // The planner works in whole minutes, including on unusually short rides.
  const duration = Math.max(60_000, originalEnd - Date.parse(ride.starts_at));
  return {
    pickup: returnEndpoint(pickup, zone),
    dropoff: returnEndpoint(pickup + duration, zone),
    suggestedPickup: Math.floor(pickup / 60_000) * 60_000,
  };
}

export function addressOverrides(locations: Locations): Locations {
  return {
    ...locations,
    pickup:
      locations.pickup === locations.pickup_summary ? "" : locations.pickup,
    destination:
      locations.destination === locations.destination_summary
        ? ""
        : locations.destination,
  };
}

export function reuseLocations(
  mode: RideReuseMode,
  locations: Locations,
): Locations {
  const { pickup_summary, destination_summary, pickup, destination } =
    addressOverrides(locations);
  return mode === "return"
    ? {
        pickup_summary: destination_summary,
        destination_summary: pickup_summary,
        pickup: destination,
        destination: pickup,
      }
    : { pickup_summary, destination_summary, pickup, destination };
}

export function reuseChildren(sourceIds: string[], currentIds: string[]) {
  const selected = currentIds.filter((id) => sourceIds.includes(id));
  return selected.length === 0 && currentIds.length === 1
    ? currentIds
    : selected;
}

export function reuseInvitations(
  participation: { family_id: string; status: string }[],
  currentOtherIds: string[],
  preselect: boolean,
) {
  if (!preselect) return [];
  const original = new Set(
    participation
      .filter(({ status }) => status === "joined" || status === "invited")
      .map(({ family_id }) => family_id),
  );
  return currentOtherIds.filter((id) => original.has(id));
}
