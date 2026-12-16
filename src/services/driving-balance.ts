import { verifiedUser } from "@/lib/auth/identity";
import { driverError } from "@/lib/drivers";
import {
  MAX_BATCH_CLAIM_RIDES,
  buildOpenDriveCandidates,
  validBalanceWindow,
  type BalanceWindowDays,
  type CircleDrivingBalanceRow,
  type ClaimOpenDriveResult,
  type OpenDriveCandidate,
} from "@/lib/driving-balance";
import type { RideOffer } from "@/lib/rides";
import { createClient } from "@/lib/supabase/client";
import type { OfferCar } from "@/features/app/home-driver-offer";
import { revalidatePath } from "./cache";

const uuidPattern =
  /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export async function loadCircleDrivingBalance(
  circleId: string,
  days: BalanceWindowDays = 30,
): Promise<CircleDrivingBalanceRow[]> {
  const client = await createClient();
  const { data, error } = await client.rpc("circle_driving_balance", {
    p_circle_id: circleId,
    p_days: validBalanceWindow(days),
  });
  if (error) {
    throw new Error("Pool couldn’t load recent driving for this circle.");
  }
  return data ?? [];
}

export async function loadOpenDrives(options?: {
  circleId?: string;
  rideIds?: ReadonlySet<string>;
  offers?: RideOffer[];
  daysAhead?: number;
}): Promise<{ candidates: OpenDriveCandidate[]; cars: OfferCar[] }> {
  const client = await createClient();
  const user = await verifiedUser(client);
  if (!user) return { candidates: [], cars: [] };

  let offers: RideOffer[];
  if (options?.offers !== undefined) {
    offers = options.offers;
  } else {
    const now = new Date();
    const until = new Date(
      now.getTime() + (options?.daysAhead ?? 60) * 24 * 60 * 60 * 1000,
    );
    const offersResult = await client
      .rpc("ride_offers", {
        p_from: now.toISOString(),
        p_until: until.toISOString(),
      })
      .order("starts_at")
      .order("id");
    if (offersResult.error) {
      throw new Error("Pool couldn’t load open drives right now.");
    }
    offers = offersResult.data ?? [];
  }

  const joinedIds = [
    ...new Set(
      offers
        .filter(
          (offer) =>
            !offer.cancelled_at &&
            offer.status === "joined" &&
            (!options?.circleId || offer.circle_id === options.circleId) &&
            (!options?.rideIds || options.rideIds.has(offer.id)),
        )
        .map((offer) => offer.id),
    ),
  ];

  if (!joinedIds.length) {
    return { candidates: [], cars: [] };
  }

  const [vehiclesResult, detailsResult] = await Promise.all([
    client
      .from("vehicles")
      .select("id,label,passenger_seats,version")
      .eq("driver_id", user.id)
      .is("retired_at", null)
      .order("created_at"),
    client.rpc("drive_offer_details", {
      p_ride_ids: joinedIds.slice(0, 1000),
    }),
  ]);

  if (vehiclesResult.error || detailsResult.error) {
    throw new Error("Pool couldn’t load open drives right now.");
  }

  const cars: OfferCar[] = vehiclesResult.data ?? [];
  if (!cars.length) {
    return { candidates: [], cars: [] };
  }

  return {
    candidates: buildOpenDriveCandidates(offers, detailsResult.data ?? [], {
      circleId: options?.circleId,
      rideIds: options?.rideIds,
    }),
    cars,
  };
}

export async function claimOpenDrivesAction({
  rideIds,
  rideRevisions,
  vehicleId,
  vehicleVersion,
  restraints,
}: {
  rideIds: string[];
  rideRevisions: number[];
  vehicleId: string;
  vehicleVersion: number;
  restraints: boolean;
}): Promise<{ results?: ClaimOpenDriveResult[]; error?: string }> {
  try {
    const client = await createClient();
    const user = await verifiedUser(client);
    if (!user) return { error: driverError("PT401") };

    if (
      !Array.isArray(rideIds) ||
      !Array.isArray(rideRevisions) ||
      rideIds.length === 0 ||
      rideIds.length > MAX_BATCH_CLAIM_RIDES ||
      rideRevisions.length !== rideIds.length ||
      new Set(rideIds).size !== rideIds.length ||
      !rideIds.every((id) => uuidPattern.test(id)) ||
      !rideRevisions.every((rev) => Number.isSafeInteger(rev) && rev >= 1) ||
      !uuidPattern.test(vehicleId) ||
      !Number.isSafeInteger(vehicleVersion) ||
      vehicleVersion < 1 ||
      typeof restraints !== "boolean"
    ) {
      return { error: driverError("PT400") };
    }

    const { data, error } = await client.rpc("claim_open_drives", {
      p_ride_ids: rideIds,
      p_ride_revisions: rideRevisions,
      p_vehicle_id: vehicleId,
      p_vehicle_version: vehicleVersion,
      p_restraints: restraints,
    });

    if (error) {
      if (error.code === "PT409" || error.message === "stale_vehicle") {
        revalidatePath();
        return {
          error: "Your car details changed. Reload and try again.",
        };
      }
      if (error.message === "restraints_required") {
        return {
          error: "Confirm the boosters or child seats needed before signing up.",
        };
      }
      if (error.code === "PT404") {
        revalidatePath();
        return {
          error: "One of those rides or your car isn’t available anymore.",
        };
      }
      return { error: driverError(error.code) };
    }

    revalidatePath("/app", "layout");
    const results: ClaimOpenDriveResult[] = (data ?? []).map((row) => ({
      ride_id: row.ride_id,
      status: row.status === "claimed" ? "claimed" : "skipped",
      reason: row.reason ?? null,
      proposal_id: row.proposal_id ?? null,
    }));
    return { results };
  } catch {
    return {
      error: "That didn’t go through. Check your connection and try again.",
    };
  }
}
