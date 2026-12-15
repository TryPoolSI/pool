import { useMutation, useQuery } from "@tanstack/react-query";
import { accountAuthorization, verifiedUser } from "@/lib/auth/identity";
import { rideError } from "@/lib/rides";
import {
  parseCreateSeriesResult,
  parseRideSeriesDetail,
  parseSeriesCancelResult,
  parseSeriesRespondResult,
  type CreateSeriesResult,
  type DraftOccurrence,
  type RideSeriesDetail,
  type SeriesCancelResult,
  type SeriesRespondResult,
} from "@/lib/ride-series";
import { createClient } from "@/lib/supabase/client";
import { queryClient } from "./cache";
import { meetOwnRiders } from "./meet-riders";
import { useSession } from "./session";

export function useRideSeries(seriesId: string) {
  const { user, ready, error } = useSession();
  return useQuery<RideSeriesDetail, Error>({
    queryKey: ["account", user?.id, "ride-series", seriesId],
    enabled: Boolean(user && ready && !error && seriesId),
    queryFn: async ({ signal }) => {
      const client = createClient();
      const authorization = await accountAuthorization(client, user?.id);
      const { data, error: rpcError } = await client
        .rpc("ride_series_detail", { p_series_id: seriesId })
        .setHeader("Authorization", authorization)
        .abortSignal(signal);
      if (rpcError) {
        throw new Error(
          rpcError.code === "PT404"
            ? "This ride series isn’t available to your account."
            : "Pool couldn’t load this ride series. Try again.",
        );
      }
      return parseRideSeriesDetail(data);
    },
  });
}

export function useSeriesFamilyChildren(familyId: string | undefined) {
  const { user, ready, error } = useSession();
  return useQuery<{ id: string; display_name: string }[], Error>({
    queryKey: ["account", user?.id, "series-children", familyId],
    enabled: Boolean(user && ready && !error && familyId),
    queryFn: async ({ signal }) => {
      const client = createClient();
      const { data, error: queryError } = await client
        .from("children")
        .select("id,display_name")
        .eq("family_id", familyId!)
        .order("display_name")
        .abortSignal(signal);
      if (queryError) {
        throw new Error("Pool couldn’t load your children. Try again.");
      }
      return data ?? [];
    },
  });
}

export type CreateSeriesInput = {
  seriesId: string;
  familyId: string;
  circleId: string;
  title: string;
  sourceKind: "weekly" | "import";
  timezone: string;
  childIds: string[];
  invitedFamilyIds: string[];
  occurrences: { id: string; draft: DraftOccurrence }[];
};

export function useCreateRideSeries() {
  const { user } = useSession();
  return useMutation<CreateSeriesResult, Error, CreateSeriesInput>({
    mutationFn: async (input) => {
      const client = createClient();
      const actor = await verifiedUser(client);
      if (!actor || actor.id !== user?.id) {
        throw new Error(rideError("PT401"));
      }
      const { data, error } = await client.rpc("create_ride_series", {
        p_series_id: input.seriesId,
        p_family_id: input.familyId,
        p_circle_id: input.circleId,
        p_title: input.title,
        p_source_kind: input.sourceKind,
        p_timezone: input.timezone,
        p_child_ids: input.childIds,
        p_invited_family_ids: input.invitedFamilyIds,
        p_occurrences: input.occurrences.map(({ id, draft }) => ({
          id,
          direction: draft.direction,
          pickup_summary: draft.pickupSummary,
          destination_summary: draft.destinationSummary,
          pickup: draft.pickup,
          destination: draft.destination,
          starts_at: draft.startsAt,
          ends_at: draft.endsAt,
        })),
      });
      if (error) {
        throw new Error(
          error.code === "PT409"
            ? "This series may already exist. Check Schedule or try again."
            : rideError(error.code),
        );
      }
      const parsed = parseCreateSeriesResult(data);
      for (const rideId of parsed.ride_ids) {
        await meetOwnRiders(
          client,
          actor.id,
          rideId,
          input.familyId,
          input.childIds,
        );
      }
      return parsed;
    },
    onSuccess: (_data) => {
      void queryClient.invalidateQueries({ queryKey: ["account", user?.id] });
    },
  });
}

export type RespondSeriesInput = {
  seriesId: string;
  familyId: string;
  accept: boolean;
  childIds: string[];
  rideIds?: string[];
};

export function useRespondToSeries() {
  const { user } = useSession();
  return useMutation<SeriesRespondResult, Error, RespondSeriesInput>({
    mutationFn: async (input) => {
      const client = createClient();
      const actor = await verifiedUser(client);
      if (!actor || actor.id !== user?.id) {
        throw new Error(rideError("PT401"));
      }
      const { data, error } = await client.rpc("respond_to_series_invitations", {
        p_series_id: input.seriesId,
        p_family_id: input.familyId,
        p_accept: input.accept,
        p_child_ids: input.childIds,
        ...(input.rideIds ? { p_ride_ids: input.rideIds } : {}),
      });
      if (error) {
        throw new Error(rideError(error.code));
      }
      const parsed = parseSeriesRespondResult(data);
      if (input.accept) {
        for (const rideId of parsed.ride_ids) {
          await meetOwnRiders(
            client,
            actor.id,
            rideId,
            input.familyId,
            input.childIds,
          );
        }
      }
      return parsed;
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["account", user?.id] });
    },
  });
}

export function useCancelSeriesRides() {
  const { user } = useSession();
  return useMutation<
    SeriesCancelResult,
    Error,
    { seriesId: string; familyId: string }
  >({
    mutationFn: async ({ seriesId, familyId }) => {
      const client = createClient();
      const actor = await verifiedUser(client);
      if (!actor || actor.id !== user?.id) {
        throw new Error(rideError("PT401"));
      }
      const { data, error } = await client.rpc("cancel_series_rides", {
        p_series_id: seriesId,
        p_family_id: familyId,
      });
      if (error) {
        throw new Error(rideError(error.code));
      }
      return parseSeriesCancelResult(data);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["account", user?.id] });
    },
  });
}
