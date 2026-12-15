import { FunctionsHttpError } from "@supabase/supabase-js";
import { verifiedUser } from "@/lib/auth/identity";
import { requiredText, uuid } from "@/lib/membership";
import {
  STOP_LIMITS,
  stopError,
  type StopKind,
} from "@/lib/ride-stops";
import { createClient } from "@/lib/supabase/client";
import { revalidatePath } from "@/services/cache";
import { Fields, type CommandInput } from "@/services/fields";

export type StopActionResult = {
  error?: string;
  message?: string;
};

export type StopOrderSuggestion =
  | {
      status: "ready";
      kind: StopKind;
      suggestedStopIds: string[];
      alreadyOptimal: boolean;
      durationSeconds: number | null;
    }
  | {
      status:
        | "not-configured"
        | "not-enough-stops"
        | "too-many-stops"
        | "anchor-unavailable"
        | "unavailable";
      kind: StopKind;
      message?: string;
    }
  | {
      status: "rate-limited";
      kind: StopKind;
      retryAfterSeconds: number;
    }
  | {
      status: "addresses-unavailable";
      kind: StopKind;
      unresolvedStopIds: string[];
    };

function parseKind(value: string | null): StopKind {
  if (value === "pickup" || value === "dropoff") return value;
  throw new Error("validation");
}

function optionalUuid(data: Fields, name: string): string | null {
  const raw = data.get(name)?.trim();
  if (!raw) return null;
  if (!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(raw)) {
    throw new Error("validation");
  }
  return raw.toLowerCase();
}

export async function saveRideStopAction(
  input: CommandInput | Fields,
): Promise<StopActionResult> {
  const data = input instanceof Fields ? input : new Fields(input);
  try {
    const client = createClient();
    const user = await verifiedUser(client);
    if (!user) return { error: stopError("PT401") };

    const rideId = uuid(data, "ride_id").toLowerCase();
    const familyId = uuid(data, "family_id").toLowerCase();
    const kind = parseKind(data.get("kind"));
    const label = requiredText(data, "stop_label", STOP_LIMITS.label);
    const address = requiredText(data, "stop_address", STOP_LIMITS.address);
    const childId = optionalUuid(data, "child_id");
    const enableMultiStop = data.get("enable_multi_stop") !== "no";

    const { error } = await client.rpc("save_ride_stop", {
      p_ride_id: rideId,
      p_family_id: familyId,
      p_kind: kind,
      p_label: label,
      p_address: address,
      p_child_id: childId ?? undefined,
      p_enable_multi_stop: enableMultiStop,
    });
    if (error) return { error: stopError(error.code, error.message) };
    revalidatePath("/app", "layout");
    return { message: kind === "pickup" ? "Pickup stop saved" : "Drop-off stop saved" };
  } catch (error) {
    const code = error instanceof Error && error.message === "validation" ? "PT400" : "unknown";
    return { error: stopError(code) };
  }
}

export async function removeRideStop(
  rideId: string,
  stopId: string,
): Promise<StopActionResult> {
  try {
    const client = createClient();
    const user = await verifiedUser(client);
    if (!user) return { error: stopError("PT401") };
    const { error } = await client.rpc("remove_ride_stop", {
      p_ride_id: rideId,
      p_stop_id: stopId,
    });
    if (error) return { error: stopError(error.code, error.message) };
    revalidatePath("/app", "layout");
    return { message: "Stop removed" };
  } catch {
    return { error: stopError("unknown") };
  }
}

export async function setRideMultiStop(
  rideId: string,
  familyId: string,
  multiStopPickup: boolean,
  multiStopDropoff: boolean,
): Promise<StopActionResult> {
  try {
    const client = createClient();
    const user = await verifiedUser(client);
    if (!user) return { error: stopError("PT401") };
    const { error } = await client.rpc("set_ride_multi_stop", {
      p_ride_id: rideId,
      p_family_id: familyId,
      p_multi_stop_pickup: multiStopPickup,
      p_multi_stop_dropoff: multiStopDropoff,
    });
    if (error) return { error: stopError(error.code, error.message) };
    revalidatePath("/app", "layout");
    return { message: "Stop settings updated" };
  } catch {
    return { error: stopError("unknown") };
  }
}

export async function reorderRideStops(
  rideId: string,
  kind: StopKind,
  stopIds: string[],
): Promise<StopActionResult> {
  try {
    const client = createClient();
    const user = await verifiedUser(client);
    if (!user) return { error: stopError("PT401") };
    const { error } = await client.rpc("reorder_ride_stops", {
      p_ride_id: rideId,
      p_kind: kind,
      p_stop_ids: stopIds,
    });
    if (error) return { error: stopError(error.code, error.message) };
    revalidatePath("/app", "layout");
    return { message: "Stop order updated" };
  } catch {
    return { error: stopError("unknown") };
  }
}

export async function suggestFastestStopOrder(
  rideId: string,
  kind: StopKind,
  signal?: AbortSignal,
): Promise<StopOrderSuggestion> {
  const { data, error } = await createClient().functions.invoke<StopOrderSuggestion>(
    "ride-stops",
    {
      body: { rideId, kind },
      signal,
    },
  );
  if (error instanceof FunctionsHttpError) {
    if ([401, 403, 404].includes(error.context.status)) {
      return {
        status: "unavailable",
        kind,
        message: "Only the ride creator or confirmed driver can suggest a stop order.",
      };
    }
    if (error.context.status === 409) {
      return {
        status: "unavailable",
        kind,
        message: "Stops are locked once the ride has started or been cancelled.",
      };
    }
    return { status: "unavailable", kind };
  }
  if (error || !data || typeof data !== "object" || !("status" in data)) {
    return { status: "not-configured", kind };
  }
  return data;
}
