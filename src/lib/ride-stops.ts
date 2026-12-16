export type StopKind = "pickup" | "dropoff";

export type RideStop = {
  id: string;
  ride_id: string;
  stop_order: number;
  kind: StopKind;
  family_id: string;
  child_id: string | null;
  label: string;
  address: string;
};

export const STOP_LIMITS = {
  label: 80,
  address: 300,
} as const;

export function stopsForKind(stops: RideStop[], kind: StopKind): RideStop[] {
  return stops
    .filter((stop) => stop.kind === kind)
    .sort((a, b) => a.stop_order - b.stop_order || a.id.localeCompare(b.id));
}

export function moveStop(
  stops: RideStop[],
  stopId: string,
  direction: "up" | "down",
): string[] | null {
  const index = stops.findIndex((stop) => stop.id === stopId);
  if (index === -1) return null;
  const target = direction === "up" ? index - 1 : index + 1;
  if (target < 0 || target >= stops.length) return null;
  const reordered = stops.map((stop) => stop.id);
  [reordered[index], reordered[target]] = [reordered[target], reordered[index]];
  return reordered;
}

export function applySuggestedOrder(
  stops: RideStop[],
  suggestedStopIds: string[],
): RideStop[] | null {
  if (suggestedStopIds.length !== stops.length) return null;
  const byId = new Map(stops.map((stop) => [stop.id, stop]));
  const ordered: RideStop[] = [];
  const seen = new Set<string>();
  for (const id of suggestedStopIds) {
    const stop = byId.get(id);
    if (!stop || seen.has(id)) return null;
    seen.add(id);
    ordered.push(stop);
  }
  return ordered;
}

export function formatDriveMinutes(durationSeconds: number | null | undefined): string | null {
  if (typeof durationSeconds !== "number" || !Number.isFinite(durationSeconds) || durationSeconds < 0) {
    return null;
  }
  const minutes = Math.max(1, Math.round(durationSeconds / 60));
  if (minutes < 60) return `about ${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder > 0 ? `about ${hours} hr ${remainder} min` : `about ${hours} hr`;
}

export function stopKindLabel(kind: StopKind): string {
  return kind === "pickup" ? "Pickup" : "Drop-off";
}

export function stopError(code?: string, message?: string): string {
  if (message === "other_family_stops_exist") {
    return "Other families already added stops here. Keep multi-stop on while those stops are saved.";
  }
  if (message === "stale_stops") {
    return "The stop list just changed. Review the latest stops and try again.";
  }
  if (message === "multi_stop_disabled") {
    return "Multi-stop is off for this leg of the ride.";
  }
  switch (code) {
    case "PT401":
    case "PGRST301":
      return "Sign in again to continue.";
    case "PT400":
    case "23514":
      return "Check the stop label and address, then try again.";
    case "PT404":
      return "You can’t change stops on this ride.";
    case "PT409":
      return "This ride just changed or was cancelled. Refresh to see the latest.";
    case "PT423":
      return "Stops are locked once the ride has started.";
    default:
      return "That didn’t go through. Check your connection and try again.";
  }
}
