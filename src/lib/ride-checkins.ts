export const RIDE_CHECKIN_MAX_NOTE_LENGTH = 160;

export const quickCheckinPresets = [
  "running_5_late",
  "running_10_late",
  "arrived_pickup",
  "arrived_dropoff",
] as const;

export const rideCheckinPresets = [
  ...quickCheckinPresets,
  "custom_note",
] as const;

export type QuickCheckinPreset = (typeof quickCheckinPresets)[number];
export type RideCheckinPreset = (typeof rideCheckinPresets)[number];
export type RideCheckinAuthorRole = "driver" | "guardian";
export type RideCheckinLockReason = "cancelled" | "completed" | null;

export type RideCheckinItem = {
  id: string;
  ride_id: string;
  author_id: string;
  author_name: string;
  author_role: RideCheckinAuthorRole;
  preset: RideCheckinPreset;
  note: string | null;
  created_at: string;
  is_you: boolean;
};

export type RideCheckinsSnapshot = {
  ride_id: string;
  locked: boolean;
  lock_reason: RideCheckinLockReason;
  can_post: boolean;
  latest: RideCheckinItem | null;
  items: RideCheckinItem[];
};

export type RideCheckinDriverStatus = {
  is_current_driver?: boolean | null;
  is_completed_driver?: boolean | null;
  is_driver?: boolean | null;
  cancelled_at?: string | null;
  current_assignment_release_reason?: string | null;
  proposal_id?: string | null;
  current_proposal_id?: string | null;
};

export function canDriverUseRideCheckins(
  status: RideCheckinDriverStatus | null | undefined,
): boolean {
  if (!status) return false;
  if (status.is_current_driver || status.is_completed_driver) return true;
  return Boolean(
    status.cancelled_at &&
      status.current_assignment_release_reason === "cancelled" &&
      status.is_driver &&
      status.proposal_id &&
      status.proposal_id === status.current_proposal_id,
  );
}

const presetLabels: Record<RideCheckinPreset, string> = {
  running_5_late: "Running 5 min late",
  running_10_late: "Running 10 min late",
  arrived_pickup: "Arrived at pickup",
  arrived_dropoff: "Arrived at drop-off",
  custom_note: "Status note",
};

export function isRideCheckinPreset(value: unknown): value is RideCheckinPreset {
  return (
    typeof value === "string" &&
    (rideCheckinPresets as readonly string[]).includes(value)
  );
}

export function checkinPresetLabel(preset: RideCheckinPreset): string {
  return presetLabels[preset];
}

export function checkinAuthorRoleLabel(role: RideCheckinAuthorRole): string {
  return role === "driver" ? "Driver" : "Parent";
}

export function checkinLockMessage(reason: RideCheckinLockReason): string {
  if (reason === "cancelled") {
    return "Check-ins are locked because this ride was cancelled.";
  }
  if (reason === "completed") {
    return "Check-ins are locked because this ride is complete.";
  }
  return "";
}

// Coarse, privacy-safe summary for notification surfaces (never exposes free-text notes).
export function checkinPresetNotificationSummary(
  preset: RideCheckinPreset,
  who?: string,
): string {
  const actor = who?.trim() || "Someone";
  switch (preset) {
    case "running_5_late":
      return `${actor} is running 5 min late`;
    case "running_10_late":
      return `${actor} is running 10 min late`;
    case "arrived_pickup":
      return `${actor} arrived at pickup`;
    case "arrived_dropoff":
      return `${actor} arrived at drop-off`;
    case "custom_note":
      return `${actor} posted a ride status note`;
  }
}

export function normalizeCheckinNote(
  raw: string | null | undefined,
): string | null {
  if (raw == null) return null;
  const normalized = raw.replace(/[\r\n\t]+/g, " ").trim();
  return normalized.length ? normalized : null;
}

export function validateCheckinDraft(
  preset: RideCheckinPreset,
  rawNote?: string | null,
):
  | { ok: true; preset: RideCheckinPreset; note: string | null }
  | { ok: false; error: string } {
  if (!isRideCheckinPreset(preset)) {
    return { ok: false, error: "Choose a valid check-in option." };
  }
  const note = normalizeCheckinNote(rawNote);
  if (note && note.length > RIDE_CHECKIN_MAX_NOTE_LENGTH) {
    return {
      ok: false,
      error: `Status notes can’t be longer than ${RIDE_CHECKIN_MAX_NOTE_LENGTH} characters.`,
    };
  }
  if (preset === "custom_note" && !note) {
    return { ok: false, error: "Write a short status note before posting." };
  }
  return { ok: true, preset, note };
}

export function formatCheckinTime(iso: string, timezone: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: "UTC",
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
  }
}

function invalid(): never {
  throw new Error("Pool received an unexpected check-in response.");
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  return typeof value === "string" ? value : invalid();
}

function uuid(value: unknown): string {
  const v = text(value);
  return /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(v) ? v : invalid();
}

function isoTime(value: unknown): string {
  const v = text(value);
  return Number.isFinite(Date.parse(v)) ? v : invalid();
}

function bool(value: unknown): boolean {
  return typeof value === "boolean" ? value : invalid();
}

export function parseRideCheckinItem(value: unknown): RideCheckinItem {
  const row = record(value);
  const role = text(row.author_role);
  if (role !== "driver" && role !== "guardian") invalid();
  if (!isRideCheckinPreset(row.preset)) invalid();
  const note = row.note === null || row.note === undefined ? null : text(row.note);
  return {
    id: uuid(row.id),
    ride_id: uuid(row.ride_id),
    author_id: uuid(row.author_id),
    author_name: text(row.author_name),
    author_role: role,
    preset: row.preset,
    note,
    created_at: isoTime(row.created_at),
    is_you: bool(row.is_you),
  };
}

export function parseRideCheckinsSnapshot(value: unknown): RideCheckinsSnapshot {
  const row = record(value);
  const lockReason =
    row.lock_reason === null || row.lock_reason === undefined
      ? null
      : row.lock_reason === "cancelled" || row.lock_reason === "completed"
        ? row.lock_reason
        : invalid();
  const items = Array.isArray(row.items)
    ? row.items.map(parseRideCheckinItem)
    : invalid();
  const latest =
    row.latest === null || row.latest === undefined
      ? null
      : parseRideCheckinItem(row.latest);
  return {
    ride_id: uuid(row.ride_id),
    locked: bool(row.locked),
    lock_reason: lockReason,
    can_post: bool(row.can_post),
    latest,
    items,
  };
}
