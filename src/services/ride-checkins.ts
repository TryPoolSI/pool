import { useMutation, useQuery } from "@tanstack/react-query";
import { accountAuthorization } from "@/lib/auth/identity";
import { createClient } from "@/lib/supabase/client";
import {
  parseRideCheckinItem,
  parseRideCheckinsSnapshot,
  validateCheckinDraft,
  type RideCheckinPreset,
} from "@/lib/ride-checkins";
import { queryClient } from "./cache";
import { useSession } from "./session";

export class RideCheckinAccessError extends Error {}

function checkCheckinError(
  error: { code?: string; message?: string } | null,
  action: "load" | "post",
): never {
  if (error?.code && ["PT401", "PT403", "PT404"].includes(error.code)) {
    throw new RideCheckinAccessError("Check-ins are unavailable for this ride.");
  }
  if (error?.code === "PT409") {
    throw new Error(
      "Check-ins are locked because this ride is already completed or cancelled.",
    );
  }
  if (error?.code === "PT429") {
    throw new Error(
      "You’ve posted several check-ins just now. Wait a minute before posting another.",
    );
  }
  if (error?.code === "PT400") {
    if (error.message?.includes("note_too_long")) {
      throw new Error("Status notes can’t be longer than 160 characters.");
    }
    if (error.message?.includes("note_required")) {
      throw new Error("Write a short status note before posting.");
    }
    throw new Error("Choose a valid check-in option and try again.");
  }
  throw new Error(
    action === "load"
      ? "Pool couldn’t load ride check-ins."
      : "Pool couldn’t post your check-in. Try again.",
  );
}

export function useRideCheckins(rideId: string, enabled: boolean) {
  const { user, ready, error } = useSession();
  return useQuery({
    queryKey: ["account", user?.id, "ride-checkins", rideId] as const,
    enabled: Boolean(enabled && user && ready && !error),
    retry: (count, err) =>
      !(err instanceof RideCheckinAccessError) && count < 1,
    queryFn: async ({ signal }) => {
      const client = createClient();
      const authorization = await accountAuthorization(client, user?.id);
      const { data, error: rpcError } = await client
        .rpc("ride_checkins", { p_ride_id: rideId })
        .setHeader("Authorization", authorization)
        .abortSignal(signal);
      if (rpcError) checkCheckinError(rpcError, "load");
      return parseRideCheckinsSnapshot(data);
    },
  });
}

export function usePostRideCheckin(rideId: string) {
  const { user } = useSession();
  return useMutation({
    mutationFn: async ({
      preset,
      note,
    }: {
      preset: RideCheckinPreset;
      note?: string | null;
    }) => {
      const checked = validateCheckinDraft(preset, note);
      if (!checked.ok) throw new Error(checked.error);
      const client = createClient();
      const authorization = await accountAuthorization(client, user?.id);
      const { data, error } = await client
        .rpc("post_ride_checkin", {
          p_ride_id: rideId,
          p_preset: checked.preset,
          ...(checked.note ? { p_note: checked.note } : {}),
        })
        .setHeader("Authorization", authorization);
      if (error) checkCheckinError(error, "post");
      return parseRideCheckinItem(data);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: ["account", user?.id, "ride-checkins", rideId],
      });
      void queryClient.invalidateQueries({
        queryKey: ["account", user?.id, "notifications"],
      });
    },
  });
}
