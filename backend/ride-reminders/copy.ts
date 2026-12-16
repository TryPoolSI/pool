export type ReminderKind = "driver_pre_ride" | "family_pre_ride";

export type DueRideReminder = {
  ride_id: string;
  user_id: string;
  reminder_kind: ReminderKind;
  lead_minutes: number;
  starts_at: string;
  timezone: string;
  pickup_summary: string;
  destination_summary: string;
  claimed_at?: string;
};

export type ReminderMessage = {
  dedupeKey: string;
  rideId: string;
  userId: string;
  reminderKind: ReminderKind;
  leadMinutes: number;
  title: string;
  body: string;
  url: string;
};

export function reminderDedupeKey(
  reminder: Pick<DueRideReminder, "ride_id" | "user_id" | "reminder_kind">,
): string {
  return `${reminder.ride_id}:${reminder.user_id}:${reminder.reminder_kind}`;
}

export function deduplicateDueReminders<
  T extends Pick<DueRideReminder, "ride_id" | "user_id" | "reminder_kind">,
>(reminders: readonly T[]): T[] {
  const seen = new Set<string>();
  const unique: T[] = [];
  for (const reminder of reminders) {
    const key = reminderDedupeKey(reminder);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(reminder);
  }
  return unique;
}

function parseTimestamp(value: string | number | Date | undefined): number {
  if (value === undefined) return Number.NaN;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "number") return value;
  return Date.parse(value);
}

export function remainingReminderMinutes(
  reminder: Pick<DueRideReminder, "starts_at" | "claimed_at" | "lead_minutes">,
  now?: string | number | Date,
): number {
  const startsAtMs = Date.parse(reminder.starts_at);
  const referenceMs =
    now !== undefined
      ? parseTimestamp(now)
      : reminder.claimed_at !== undefined
        ? Date.parse(reminder.claimed_at)
        : Date.now();
  if (Number.isFinite(startsAtMs) && Number.isFinite(referenceMs)) {
    return Math.max(1, Math.round((startsAtMs - referenceMs) / 60_000));
  }
  return Math.max(1, Math.round(reminder.lead_minutes));
}

export function formatPreRideReminder(
  reminder: DueRideReminder,
  now?: string | number | Date,
): ReminderMessage {
  const pickup = reminder.pickup_summary.trim();
  const destination = reminder.destination_summary.trim();
  const route = `${pickup} → ${destination}`;
  const minutes = remainingReminderMinutes(reminder, now);
  const leadMinutes = Math.max(1, Math.round(reminder.lead_minutes));
  const title =
    reminder.reminder_kind === "driver_pre_ride"
      ? `Reminder: driving carpool in ${minutes} min (${route})`
      : `Reminder: carpool in ${minutes} min (${route})`;
  const body =
    reminder.reminder_kind === "driver_pre_ride"
      ? `Open Pool for pickup details before your ${route} drive.`
      : `Open Pool for ride details before ${route}.`;
  return {
    dedupeKey: reminderDedupeKey(reminder),
    rideId: reminder.ride_id,
    userId: reminder.user_id,
    reminderKind: reminder.reminder_kind,
    leadMinutes,
    title,
    body,
    url: `/app/rides/${reminder.ride_id}`,
  };
}
