import { useQuery } from "@tanstack/react-query";
import { canReuseRide } from "@/lib/ride-reuse";
import type { RideReuseMode } from "@/lib/ride-reuse-path";
import { createClient } from "@/lib/supabase/client";
import { loadActiveFamily } from "./active-family";

function accessLost(error: { code: string } | null) {
  return error && ["PT401", "PT404", "42501"].includes(error.code);
}

async function loadRideReuseSource(
  userId: string,
  id: string,
  signal: AbortSignal,
) {
  const client = createClient();
  const {
    data: { session },
    error,
  } = await client.auth.getSession();
  if (error) throw new Error("Pool couldn’t check your session.");
  if (session?.user.id !== userId) return null;
  const authorization = `Bearer ${session.access_token}`;
  const family = await loadActiveFamily(client, userId, signal, authorization);
  if (!family) return null;

  const offers = await client
    .rpc("ride_offer", { p_id: id })
    .setHeader("Authorization", authorization)
    .abortSignal(signal);
  if (accessLost(offers.error)) return null;
  if (offers.error) throw new Error("Pool couldn’t load the original ride.");
  const ride = offers.data.find((offer) => canReuseRide(offer, family.id));
  if (!ride) return null;

  const [locations, riders, participation, children, circle, roster] =
    await Promise.all([
      client
        .from("ride_locations")
        .select("pickup,destination")
        .eq("ride_id", id)
        .setHeader("Authorization", authorization)
        .abortSignal(signal)
        .maybeSingle(),
      client
        .from("ride_riders")
        .select("child_id")
        .eq("ride_id", id)
        .eq("family_id", family.id)
        .setHeader("Authorization", authorization)
        .abortSignal(signal),
      client
        .from("ride_families")
        .select("family_id,status")
        .eq("ride_id", id)
        .setHeader("Authorization", authorization)
        .abortSignal(signal),
      client
        .from("children")
        .select("id,display_name,seat_requirement")
        .eq("family_id", family.id)
        .order("display_name")
        .setHeader("Authorization", authorization)
        .abortSignal(signal),
      client
        .from("circles")
        .select("id,name")
        .eq("id", ride.circle_id)
        .setHeader("Authorization", authorization)
        .abortSignal(signal)
        .maybeSingle(),
      client
        .rpc("circle_roster", { p_circle_id: ride.circle_id })
        .setHeader("Authorization", authorization)
        .abortSignal(signal),
    ]);
  const results = [locations, riders, participation, children, circle, roster];
  if (results.some(({ error }) => accessLost(error))) return null;
  const exact = locations.error ? undefined : locations.data;
  const originalCircle = circle.error ? undefined : circle.data;
  // Check the current roster and participation again alongside the exact
  // locations. Access through a driver assignment alone cannot seed a draft.
  if (
    exact === null ||
    originalCircle === null ||
    (!participation.error &&
      !participation.data.some(
        (item) => item.family_id === family.id && item.status === "joined",
      )) ||
    (!roster.error && !roster.data.some((item) => item.family_id === family.id))
  )
    return null;
  if (
    !exact ||
    !originalCircle ||
    riders.error ||
    participation.error ||
    children.error ||
    roster.error
  )
    throw new Error("Pool couldn’t load the route and riders.");
  return {
    familyId: family.id,
    ride,
    locations: exact,
    sourceChildIds: riders.data.map(({ child_id }) => child_id),
    participation: participation.data,
    children: children.data,
    circle: originalCircle,
    others: roster.data.filter(({ family_id }) => family_id !== family.id),
  };
}

export type RideReuseSource = NonNullable<
  Awaited<ReturnType<typeof loadRideReuseSource>>
>;

export function useRideReuseSource(
  userId: string,
  id: string,
  mode: RideReuseMode,
) {
  return useQuery({
    queryKey: ["account", userId, "ride-reuse", id, mode],
    queryFn: ({ signal }) => loadRideReuseSource(userId, id, signal),
    staleTime: 0,
  });
}
