import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  DevicePushState,
  DeviceSubscriptionPayload,
} from "@/lib/push";

export async function getDevicePushState(): Promise<DevicePushState> {
  return { status: "native-build-required" };
}

export async function subscribeCurrentDevice(): Promise<DeviceSubscriptionPayload> {
  throw new Error(
    "Push notifications on iPhone require a signed TestFlight or App Store build.",
  );
}

export async function unsubscribeCurrentDevice(): Promise<string | null> {
  return null;
}

export async function revokeCurrentDevicePushOnSignOut(
  _client: SupabaseClient,
): Promise<void> {
  // No local native push token is held in unsigned/ad-hoc builds.
}
