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

export function formatPreRideReminder(
  reminder: DueRideReminder,
): ReminderMessage {
  const pickup = reminder.pickup_summary.trim();
  const destination = reminder.destination_summary.trim();
  const route = `${pickup} → ${destination}`;
  const minutes = Math.max(1, Math.round(reminder.lead_minutes));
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
    leadMinutes: minutes,
    title,
    body,
    url: `/app/rides/${reminder.ride_id}`,
  };
}
