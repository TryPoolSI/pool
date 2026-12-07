import { FunctionsHttpError } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/client";

export type RideMapPin = {
  id: string;
  name: string;
  marker: string | null;
  accuracy: number;
  updatedAt: string;
  expiresAt: string;
  isDriver: boolean;
  isYou: boolean;
};

export type RideMapMarker = { label: string; x: number; y: number; isDriver: boolean };

export type RideMapSnapshot = {
  status: "available" | "closed";
  checkedAt: string;
  pins: RideMapPin[];
  retryAfterSeconds: number;
  map: {
    status: "ready" | "empty" | "not-configured" | "unavailable" | "rate-limited";
    imageUri?: string;
    expiresAt?: string;
    markers?: RideMapMarker[];
  };
  eta: {
    status: "ready" | "not-en-route" | "waiting-for-driver" | "destination-unavailable" | "not-configured" | "unavailable" | "rate-limited";
    arrivalAt?: string;
    expiresAt?: string;
  };
};

export class RideMapAccessError extends Error {}

export async function fetchRideMapSnapshot(rideId: string, signal?: AbortSignal) {
  const { data, error } = await createClient().functions.invoke<RideMapSnapshot>("ride-map", {
    body: { rideId },
    signal,
  });
  if (error instanceof FunctionsHttpError && [401, 403, 404].includes(error.context.status)) {
    throw new RideMapAccessError("This ride map is unavailable.");
  }
  if (error || !data?.map || !data.eta || !Array.isArray(data.pins)) {
    throw new Error("Pool couldn’t refresh the ride map.");
  }
  return data;
}

type SharingSession = { rideId: string; shareId: string };

function shareArgs({ rideId, shareId }: SharingSession) {
  return { p_ride_id: rideId, p_share_id: shareId };
}

function checkShareError(error: { code: string } | null) {
  if (!error) return;
  if (["PT401", "PT403", "PT404"].includes(error.code)) {
    throw new RideMapAccessError("This ride is no longer available for sharing.");
  }
  if (error.code === "PT409") {
    throw new Error("This sharing session ended. Start a new one to share again.");
  }
  throw new Error("Pool couldn’t update your location.");
}

export async function startRideMapShare(session: SharingSession) {
  await checkUpdate(createClient().rpc("ride_map_start", shareArgs(session)));
}

export async function publishRideLocation(
  session: SharingSession,
  point: { latitude: number; longitude: number; accuracy: number | null; timestamp: number },
) {
  const request = createClient().rpc("ride_map_update", {
    ...shareArgs(session),
    p_latitude: point.latitude,
    p_longitude: point.longitude,
    p_accuracy: point.accuracy ?? 1_000,
    p_observed_at: new Date(point.timestamp).toISOString(),
  });
  await checkUpdate(request);
}

export async function stopRideMapShare(session: SharingSession) {
  await checkUpdate(createClient().rpc("ride_map_stop", shareArgs(session)));
}

async function checkUpdate(request: {
  abortSignal(signal: AbortSignal): PromiseLike<{ error: { code: string } | null }>;
}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const { error } = await request.abortSignal(controller.signal);
    checkShareError(error);
  } finally {
    clearTimeout(timer);
  }
}
