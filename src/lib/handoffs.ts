import type { Database } from "./supabase/database.types";
export type HandoffState = { error?: string; message?: string };
export type Handoff = Database["public"]["Tables"]["ride_handoffs"]["Row"];
// One or two words per child: where they are in the trip.
export const progressLabel = (status?: string) => ({ scheduled: "Waiting", picked_up: "Picked up", awaiting_handoff: "Arrived", completed: "Handed off" })[status ?? "scheduled"] ?? "Waiting";
// Short enough for a toast.
export function handoffMessage(command: string) {
  switch (command) {
    case "recordPickup": return "Pickup confirmed";
    case "reportArrival": return "Arrived";
    case "confirmHandoff": return "Handed off";
    default: return "Saved";
  }
}
export function handoffError(code: string, message?: string) {
  switch (`${code}/${message}`) {
    case "PT410/expired": return "The reply deadline passed. The family needs another meeting plan.";
    case "PT410/handoff_expired": return "The drop-off time passed. Choose a family guardian or change riders before pickup.";
    case "PT422/pickup_too_early": return "Pickup opens one hour before the scheduled pickup time.";
    case "PT422/recipient_required": return "Pickup can’t start until every child has a valid meeting plan.";
    case "PT422/invalid_recipient": return "That adult is unavailable for this ride. Choose someone else.";
    case "PT409/impact_changed": return "The affected plans changed. Review the updated plans before saving.";
    case "PT409/stale_handoff": case "PT409/stale_enrollment": case "PT409/stale_terms": case "PT409/request_reused":
      return "The meeting plan changed. Review the current plan before trying again.";
    case "PT423/active_trip_responsibility": return "This adult has a handoff responsibility on an active trip.";
  }
  switch (code) {
    case "PT401": return "Sign in again, then try once more.";
    case "PT404": return "This step isn’t yours to confirm. The driver confirms pickup and arrival, and the person meeting the child confirms the handoff.";
    case "PT400": return "That didn’t go through. Try again.";
    case "PT409": case "23505": return "Someone else just updated this trip. You’re seeing the latest now, so try again.";
    case "PT422": return "Pickup can’t start yet. Each family has to say who meets their child at drop-off.";
    case "PT424": return "You or this car still have an unfinished trip. Finish its handoffs, then start this one.";
    case "PT423": return "This trip has started, so it can’t be changed.";
    default: return "That didn’t go through. Check your connection and try again.";
  }
}
