import { useQuery } from "@tanstack/react-query";
import { verifiedUser } from "@/lib/auth/identity";
import { membershipError } from "@/lib/membership";
import {
  defaultRidePlanningPreferences,
  returnBuffers,
} from "@/lib/ride-reuse";
import { createClient } from "@/lib/supabase/client";
import { queryClient } from "./cache";
import { Fields, type CommandInput } from "./fields";

function preferencesKey(userId: string) {
  return ["account", userId, "ride-planning-preferences"] as const;
}

export function useRidePlanningPreferences(userId: string) {
  return useQuery({
    queryKey: preferencesKey(userId),
    staleTime: 0,
    queryFn: async ({ signal }) => {
      const client = createClient();
      const {
        data: { session },
      } = await client.auth.getSession();
      if (session?.user.id !== userId)
        throw new Error(membershipError("PT401"));
      const { data, error } = await client
        .from("ride_planning_preferences")
        .select("return_buffer_minutes,preselect_original_families")
        .eq("user_id", userId)
        .setHeader("Authorization", `Bearer ${session.access_token}`)
        .abortSignal(signal)
        .maybeSingle();
      if (error)
        throw new Error("Pool couldn’t load your ride planning preferences.");
      return data
        ? {
            returnBuffer: data.return_buffer_minutes,
            preselectOriginalFamilies: data.preselect_original_families,
          }
        : defaultRidePlanningPreferences;
    },
  });
}

export async function saveRidePlanningPreferences(
  userId: string,
  values: CommandInput,
) {
  const fields = new Fields(values);
  const buffer = returnBuffers.find(
    (minutes) => String(minutes) === fields.get("return_buffer"),
  );
  if (!buffer)
    return { error: "Choose a time between drop-off and return pickup." };

  const client = createClient();
  const {
    data: { session },
  } = await client.auth.getSession();
  if (session?.user.id !== userId) return { error: membershipError("PT401") };
  const verified = await verifiedUser(client, session.access_token);
  if (verified?.id !== userId) return { error: membershipError("PT401") };

  const { error } = await client
    .rpc("save_ride_planning_preferences", {
      p_return_buffer_minutes: buffer,
      p_preselect_original_families:
        fields.get("preselect_original_families") === "on",
    })
    .setHeader("Authorization", `Bearer ${session.access_token}`);
  if (error?.code === "PT401" || error?.code === "PGRST301")
    return { error: membershipError("PT401") };
  if (error)
    return {
      error:
        "Pool couldn’t save your preferences. Your choices are still here. Try again.",
    };

  void queryClient.invalidateQueries({
    queryKey: preferencesKey(userId),
    exact: true,
  });
  return { message: "Ride planning preferences saved" };
}
