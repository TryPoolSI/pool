import { useQuery } from "@tanstack/react-query";
import { createClient } from "@/lib/supabase/client";
import type { Database } from "@/lib/supabase/database.types";
import { handoffError } from "@/lib/handoffs";
import { revalidatePath } from "./cache";
import { useSession } from "./session";

type Functions = Database["public"]["Functions"];
export type PracticeStatus = Functions["handoff_statuses"]["Returns"][number];
export type PracticeTask = Functions["my_handoff_tasks"]["Returns"][number];
export type PracticeImpact =
  Functions["handoff_change_impact"]["Returns"][number];

export type TrustedAdult = {
  adult_id: string;
  family_id: string;
  name: string;
  family_name: string;
  available: boolean;
  approvals: { child_id: string; approved: boolean; version: number }[] | null;
};
type CircleSettings = Omit<
  Functions["handoff_settings"]["Returns"][number],
  "adults"
> & {
  adults: TrustedAdult[];
};

export async function loadPracticeSettings(
  familyId: string,
): Promise<CircleSettings[]> {
  const result = await createClient().rpc("handoff_settings", {
    p_family_id: familyId,
  });
  if (result.error?.code === "PT401" || result.error?.code === "PT404")
    return [];
  if (result.error) throw new Error("Pool couldn’t load practice handoffs.");
  return result.data.map((circle) => ({
    ...circle,
    adults: circle.adults as unknown as TrustedAdult[],
  }));
}

export function usePracticeSettings(familyId?: string) {
  const { user } = useSession();
  return useQuery({
    queryKey: ["account", user?.id, "practice-settings", familyId],
    queryFn: () => loadPracticeSettings(familyId!),
    enabled: Boolean(user && familyId),
  });
}

export async function loadPracticeStatuses(ids: string[]) {
  const statuses: PracticeStatus[] = [];
  const client = createClient();
  // PostgREST limits results by rows, and each ride can have several riders.
  for (let start = 0; start < ids.length; start += 100) {
    for (let offset = 0; ; offset += 1000) {
      const result = await client
        .rpc("handoff_statuses", {
          p_ride_ids: ids.slice(start, start + 100),
        })
        .order("ride_id")
        .order("child_id")
        .range(offset, offset + 999);
      if (result.error)
        throw new Error("Pool couldn’t load the meeting plans. Try again.");
      statuses.push(...result.data);
      if (result.data.length < 1000) break;
    }
  }
  return statuses;
}

export async function loadPracticeTasks() {
  const client = createClient();
  const tasks: PracticeTask[] = [];
  let cursor: string | undefined;
  do {
    const result = await client.rpc("my_handoff_tasks", {
      p_after_id: cursor,
      p_limit: 100,
    });
    if (result.error)
      throw new Error("Pool couldn’t load your practice handoffs. Try again.");
    tasks.push(...result.data);
    cursor =
      result.data.length === 100 ? result.data.at(-1)?.request_id : undefined;
  } while (cursor);
  return tasks;
}

export async function loadPracticeReplans() {
  const client = createClient();
  const rides: Functions["my_handoff_replans"]["Returns"] = [];
  let cursor: string | undefined;
  do {
    const result = await client.rpc("my_handoff_replans", {
      p_after_id: cursor,
      p_limit: 100,
    });
    if (result.error)
      throw new Error(
        "Pool couldn’t load rides that need a new meeting plan. Try again.",
      );
    rides.push(...result.data);
    cursor =
      result.data.length === 100 ? result.data.at(-1)?.ride_id : undefined;
  } while (cursor);
  return rides;
}

export function practiceCommandResult(
  error: { code: string; message: string } | null,
  success: string,
) {
  if (!error || /^PT(401|404|409|410|422|423)$/.test(error.code))
    revalidatePath();
  return error
    ? { error: handoffError(error.code, error.message) }
    : { message: success };
}

export function practiceRideFacts(rows: PracticeStatus[]) {
  const plansMissing = rows.some(
    (row) =>
      row.pickup_blocked &&
      !["accepted", "ready", "guardian"].includes(row.arrangement),
  );
  return {
    awaitingReceipts: rows.filter((row) => row.progress === "awaiting_handoff")
      .length,
    pickupBlocked: rows.some((row) => row.pickup_blocked),
    pickupOpening: !plansMissing && rows.some((row) => row.pickup_opens_at),
    needsReplan: rows.some((row) => row.needs_replan),
  };
}
