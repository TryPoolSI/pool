import type { OfferCar } from "@/features/app/home-driver-offer";
import type { RideOffer } from "./rides";

export type BalanceWindowDays = 30 | 90;

export const MAX_BATCH_CLAIM_RIDES = 100;

export type CircleDrivingBalanceRow = {
  family_id: string;
  family_name: string;
  completed_drives: number;
  upcoming_uncovered_rides: number;
  window_days: number;
};

export type ClaimOpenDriveResult = {
  ride_id: string;
  status: "claimed" | "skipped";
  reason: string | null;
  proposal_id: string | null;
};

export type OpenDriveOfferDetail = {
  ride_id: string;
  ride_revision: number;
  rider_count: number;
  booster_count: number;
  child_seat_count: number;
};

export type OpenDriveCandidate = {
  ride_id: string;
  ride_revision: number;
  circle_id: string;
  pickup_summary: string;
  destination_summary: string;
  direction: string;
  starts_at: string;
  ends_at: string;
  timezone: string;
  rider_count: number;
  booster_count: number;
  child_seat_count: number;
};

export function validBalanceWindow(days: number): BalanceWindowDays {
  return days === 90 ? 90 : 30;
}

export function formatDriveCount(count: number): string {
  return count === 1 ? "1 drive" : `${count} drives`;
}

export function formatUncoveredCount(count: number): string {
  if (count <= 0) return "All upcoming rides have a driver";
  return count === 1
    ? "1 upcoming ride needs a driver"
    : `${count} upcoming rides need a driver`;
}

export function batchSeatNeeds(
  rides: Pick<OpenDriveCandidate, "booster_count" | "child_seat_count">[],
): { maxBoosters: number; maxChildSeats: number; labels: string[] } {
  let maxBoosters = 0;
  let maxChildSeats = 0;
  for (const ride of rides) {
    if (ride.booster_count > maxBoosters) maxBoosters = ride.booster_count;
    if (ride.child_seat_count > maxChildSeats)
      maxChildSeats = ride.child_seat_count;
  }
  const labels = [
    maxBoosters > 0
      ? `${maxBoosters} ${maxBoosters === 1 ? "booster" : "boosters"}`
      : "",
    maxChildSeats > 0
      ? `${maxChildSeats} ${maxChildSeats === 1 ? "child seat" : "child seats"}`
      : "",
  ].filter(Boolean);
  return { maxBoosters, maxChildSeats, labels };
}

export function carFitsRide(
  car: Pick<OfferCar, "passenger_seats">,
  ride: Pick<OpenDriveCandidate, "rider_count">,
): boolean {
  return car.passenger_seats >= ride.rider_count;
}

export function skipReasonLabel(reason: string | null): string {
  switch (reason) {
    case "already_covered":
      return "Someone else is already driving";
    case "insufficient_seats":
      return "More riders than this car seats";
    case "driver_unavailable":
      return "Overlaps another ride you’re driving";
    case "expired":
      return "Start time has already passed";
    case "cancelled":
      return "Ride was cancelled";
    case "trip_started":
      return "Ride has already started";
    case "roster_not_ready":
      return "Ride has no active riders";
    case "ride_changed":
      return "Ride details changed — review and try again";
    default:
      return "Couldn’t be claimed";
  }
}

export function summarizeBatchClaim(results: ClaimOpenDriveResult[]): {
  claimedCount: number;
  skippedCount: number;
  headline: string;
} {
  const claimedCount = results.filter((row) => row.status === "claimed").length;
  const skippedCount = results.filter((row) => row.status === "skipped").length;
  if (claimedCount > 0 && skippedCount === 0) {
    return {
      claimedCount,
      skippedCount,
      headline:
        claimedCount === 1
          ? "You’re driving 1 ride"
          : `You’re driving ${claimedCount} rides`,
    };
  }
  if (claimedCount > 0 && skippedCount > 0) {
    return {
      claimedCount,
      skippedCount,
      headline: `You’re driving ${claimedCount} ${claimedCount === 1 ? "ride" : "rides"}. ${skippedCount} ${skippedCount === 1 ? "was" : "were"} skipped.`,
    };
  }
  return {
    claimedCount,
    skippedCount,
    headline: "No rides were claimed.",
  };
}

export function buildOpenDriveCandidates(
  offers: Pick<
    RideOffer,
    | "id"
    | "circle_id"
    | "pickup_summary"
    | "destination_summary"
    | "direction"
    | "starts_at"
    | "ends_at"
    | "timezone"
    | "cancelled_at"
    | "status"
  >[],
  details: OpenDriveOfferDetail[],
  scope?: { circleId?: string; rideIds?: ReadonlySet<string> },
): OpenDriveCandidate[] {
  const detailByRide = new Map(details.map((item) => [item.ride_id, item]));
  const seen = new Set<string>();
  const candidates: OpenDriveCandidate[] = [];
  for (const offer of offers) {
    if (seen.has(offer.id)) continue;
    if (offer.cancelled_at || offer.status !== "joined") continue;
    if (scope?.circleId && offer.circle_id !== scope.circleId) continue;
    if (scope?.rideIds && !scope.rideIds.has(offer.id)) continue;
    const detail = detailByRide.get(offer.id);
    if (!detail) continue;
    seen.add(offer.id);
    candidates.push({
      ride_id: offer.id,
      ride_revision: detail.ride_revision,
      circle_id: offer.circle_id,
      pickup_summary: offer.pickup_summary,
      destination_summary: offer.destination_summary,
      direction: offer.direction,
      starts_at: offer.starts_at,
      ends_at: offer.ends_at,
      timezone: offer.timezone,
      rider_count: detail.rider_count,
      booster_count: detail.booster_count,
      child_seat_count: detail.child_seat_count,
    });
  }
  return candidates.sort((a, b) =>
    a.starts_at === b.starts_at
      ? a.ride_id.localeCompare(b.ride_id)
      : a.starts_at.localeCompare(b.starts_at),
  );
}
