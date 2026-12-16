import { Platform, Share } from "react-native";
import { File, Paths } from "expo-file-system";
import { useQuery } from "@tanstack/react-query";
import { verifiedUser } from "@/lib/auth/identity";
import {
  buildSingleRideIcs,
  type CalendarFeedStatus,
  calendarFeedUrl,
  parseCalendarFeedStatus,
  parseRotatedCalendarFeed,
  rideIcsFilename,
  type RotatedCalendarFeed,
  type SingleRideIcsInput,
} from "@/lib/calendar-sync";
import { membershipError } from "@/lib/membership";
import { createClient } from "@/lib/supabase/client";
import { publicConfig } from "@/lib/supabase/config";
import { queryClient } from "./cache";

export function calendarFeedStatusKey(userId: string) {
  return ["account", userId, "calendar-feed-status"] as const;
}

async function verifiedSession(userId: string) {
  const client = createClient();
  const {
    data: { session },
  } = await client.auth.getSession();
  if (session?.user.id !== userId) {
    throw new Error(membershipError("PT401"));
  }
  const verified = await verifiedUser(client, session.access_token);
  if (verified?.id !== userId) {
    throw new Error(membershipError("PT401"));
  }
  return { client, token: session.access_token };
}

export function useCalendarFeedStatus(userId: string) {
  return useQuery({
    queryKey: calendarFeedStatusKey(userId),
    staleTime: 0,
    queryFn: async ({ signal }): Promise<CalendarFeedStatus> => {
      const client = createClient();
      const {
        data: { session },
      } = await client.auth.getSession();
      if (session?.user.id !== userId) {
        throw new Error(membershipError("PT401"));
      }
      const { data, error } = await client
        .rpc("calendar_feed_status")
        .setHeader("Authorization", `Bearer ${session.access_token}`)
        .abortSignal(signal);
      if (error?.code === "PT401" || error?.code === "PGRST301") {
        throw new Error(membershipError("PT401"));
      }
      if (error) {
        throw new Error("Pool couldn’t load your calendar sync settings.");
      }
      return parseCalendarFeedStatus(data);
    },
  });
}

export async function rotateCalendarFeed(
  userId: string,
  includeInvited?: boolean,
): Promise<{ feed?: RotatedCalendarFeed; feedUrl?: string; error?: string }> {
  try {
    const { client, token } = await verifiedSession(userId);
    const { data, error } = await client
      .rpc(
        "rotate_calendar_feed_token",
        includeInvited === undefined
          ? {}
          : { p_include_invited: includeInvited },
      )
      .setHeader("Authorization", `Bearer ${token}`);
    if (error?.code === "PT401" || error?.code === "PGRST301") {
      return { error: membershipError("PT401") };
    }
    if (error) {
      return {
        error: "Pool couldn’t create your calendar link. Try again.",
      };
    }
    const feed = parseRotatedCalendarFeed(data);
    const { url } = publicConfig();
    void queryClient.invalidateQueries({
      queryKey: calendarFeedStatusKey(userId),
      exact: true,
    });
    return {
      feed,
      feedUrl: calendarFeedUrl(url, feed.token),
    };
  } catch (err) {
    return {
      error:
        err instanceof Error
          ? err.message
          : "Pool couldn’t create your calendar link. Try again.",
    };
  }
}

export async function updateCalendarFeedPreferences(
  userId: string,
  includeInvited: boolean,
): Promise<{ status?: CalendarFeedStatus; error?: string }> {
  try {
    const { client, token } = await verifiedSession(userId);
    const { data, error } = await client
      .rpc("update_calendar_feed_preferences", {
        p_include_invited: includeInvited,
      })
      .setHeader("Authorization", `Bearer ${token}`);
    if (error?.code === "PT401" || error?.code === "PGRST301") {
      return { error: membershipError("PT401") };
    }
    if (error) {
      return {
        error: "Pool couldn’t save your calendar preference. Try again.",
      };
    }
    const status = parseCalendarFeedStatus(data);
    void queryClient.invalidateQueries({
      queryKey: calendarFeedStatusKey(userId),
      exact: true,
    });
    return { status };
  } catch (err) {
    return {
      error:
        err instanceof Error
          ? err.message
          : "Pool couldn’t save your calendar preference. Try again.",
    };
  }
}

export async function revokeCalendarFeed(
  userId: string,
): Promise<{ ok?: boolean; error?: string }> {
  try {
    const { client, token } = await verifiedSession(userId);
    const { error } = await client
      .rpc("revoke_calendar_feed_token")
      .setHeader("Authorization", `Bearer ${token}`);
    if (error?.code === "PT401" || error?.code === "PGRST301") {
      return { error: membershipError("PT401") };
    }
    if (error) {
      return {
        error: "Pool couldn’t turn off your calendar link. Try again.",
      };
    }
    void queryClient.invalidateQueries({
      queryKey: calendarFeedStatusKey(userId),
      exact: true,
    });
    return { ok: true };
  } catch (err) {
    return {
      error:
        err instanceof Error
          ? err.message
          : "Pool couldn’t turn off your calendar link. Try again.",
    };
  }
}

export async function exportRideIcs(ride: SingleRideIcsInput): Promise<{
  filename: string;
  ics: string;
}> {
  const origin =
    typeof window !== "undefined" && typeof window.location?.origin === "string"
      ? window.location.origin
      : process.env.EXPO_PUBLIC_WEB_ORIGIN;
  const ics = buildSingleRideIcs(ride, { appOrigin: origin });
  const filename = rideIcsFilename(ride.starts_at, ride.timezone);

  if (Platform.OS === "web" && typeof document !== "undefined") {
    const blob = new Blob([ics], { type: "text/calendar;charset=utf-8" });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objectUrl;
    link.download = filename;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
    return { filename, ics };
  }

  const file = new File(Paths.cache, filename);
  file.create({ overwrite: true });
  await file.write(ics);

  await Share.share({
    title: `${ride.pickup_summary} → ${ride.destination_summary}`,
    url: file.uri,
  });
  return { filename, ics };
}
