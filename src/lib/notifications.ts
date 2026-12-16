import {
  checkinPresetNotificationSummary,
  isRideCheckinPreset,
  type RideCheckinPreset,
} from "./ride-checkins";

export const notificationPath = "/app/notifications";
export const notificationSettingsPath = "/app/notifications/settings";

export const notificationGroups = [
  {
    title: "Things I need to do",
    topics: [
      {
        id: "account_invitations",
        name: "Family and circle invitations",
        example: "A family or circle invites you to join.",
      },
      {
        id: "ride_invitations",
        name: "Ride invitations",
        example: "Your family is asked if your children are riding.",
      },
      {
        id: "driving_requests",
        name: "Driving requests and replies",
        example: "Someone asks you to drive or replies to your request.",
      },
      {
        id: "trip_steps",
        name: "Driving and handoff steps",
        example: "A pickup, arrival or handoff needs your confirmation.",
        note: "You still need to confirm pickup, arrival and handoff on the ride if you turn these reminders off.",
      },
    ],
  },
  {
    title: "Ride changes",
    topics: [
      {
        id: "cancellations",
        name: "Ride cancellations",
        example:
          "A ride that affects your family or driving plans is cancelled.",
      },
      {
        id: "coverage",
        name: "Driver and car changes",
        example: "Someone takes over driving or the driver switches cars.",
      },
      {
        id: "driver_roster",
        name: "Rider changes when I drive",
        example: "Another family adds or removes riders from a ride you drive.",
      },
      {
        id: "family_decisions",
        name: "My family’s ride decisions",
        example:
          "Another guardian in your family replies to a ride invitation.",
      },
    ],
  },
  {
    title: "Pickup and drop-off",
    topics: [
      {
        id: "receiving_guardian",
        name: "Who meets my children",
        example:
          "You need to choose a receiving guardian, or someone changes who meets your children.",
      },
      {
        id: "child_progress",
        name: "My children’s pickup and arrival",
        example: "The driver confirms your children were picked up or arrived.",
      },
      {
        id: "trip_completion",
        name: "Handoffs and ride completion",
        example:
          "A guardian confirms they have their child, or every handoff is complete.",
      },
    ],
  },
  {
    title: "Family and circles",
    topics: [
      {
        id: "membership",
        name: "Family and circle membership",
        example: "A guardian joins your family or your family joins a circle.",
      },
    ],
  },
] as const;

export type Topic = (typeof notificationGroups)[number]["topics"][number]["id"];
export const modes = ["on", "quiet", "off"] as const;
export type NotificationMode = (typeof modes)[number];
export type NotificationSettings = Record<Topic, NotificationMode>;
export const reminderLeads = ["off", "15m", "30m", "60m"] as const;
export type ReminderLead = (typeof reminderLeads)[number];
export type PreRideReminderSettings = {
  driver: ReminderLead;
  family: ReminderLead;
};
export const preRideReminderDefaults: PreRideReminderSettings = {
  driver: "30m",
  family: "off",
};
export type NotificationPreferences = {
  version: number;
  settings: NotificationSettings;
  defaults: NotificationSettings;
  reminders: PreRideReminderSettings;
  reminder_defaults: PreRideReminderSettings;
};

export const actionCopy = {
  review_invitation: "Review an invitation",
  decide_riders: "Decide whether your children are riding",
  reply_to_driver_request: "Reply to a driving request",
  finish_car_change: "Finish your car change",
  choose_guardian: "Choose who meets your children",
  confirm_pickup: "Confirm pickup",
  report_arrival: "Report arrival",
  confirm_handoff: "Confirm handoff",
} as const;
type ActionKind = keyof typeof actionCopy;

export type NotificationDestination = {
  ride_id?: string;
  invitation_id?: string;
  family_id?: string;
  circle_id?: string;
  can_open_ride?: boolean;
};

type CardDisplay = NotificationDestination & {
  key: string;
  starts_at?: string;
  ends_at?: string;
  timezone?: string;
  pickup_summary?: string;
  destination_summary?: string;
  circle_name?: string;
  scope_name?: string;
  invitation_kind?: "guardian" | "circle";
  who?: string;
};
export type ActionCard = CardDisplay & {
  responsibilities: {
    kind: ActionKind;
    quantity: number;
    mode: "on" | "quiet";
  }[];
};

type UpdateDetails = CardDisplay & {
  personal?: boolean;
  covered?: boolean;
  checkin_preset?: RideCheckinPreset;
  quantity: number;
};
type UpdateWords = {
  text: string;
  icon: "check" | "swap" | "car-side" | "warning" | "users" | "mail" | "clock";
  open?: boolean;
};

export const updateCopy = {
  ride_cancelled: () => ({
    text: "The ride was cancelled",
    icon: "warning",
    open: true,
  }),
  driver_set: ({ who }) => ({
    text: `${who || "A driver"} is driving`,
    icon: "check",
  }),
  driver_changed: ({ who }) => ({
    text: `${who || "Someone else"} took over driving`,
    icon: "swap",
  }),
  car_changed: ({ who }) => ({
    text: `${who || "The driver"} switched cars`,
    icon: "car-side",
  }),
  driver_left: ({ who }) => ({
    text: who
      ? `${who} can’t drive anymore`
      : "You’re no longer driving this ride",
    icon: "warning",
    open: true,
  }),
  driver_released: () => ({
    text: "Someone else took over driving",
    icon: "swap",
  }),
  request_declined: ({ covered }) => ({
    text: covered
      ? "The request was declined. The current driver is still driving."
      : "The request to drive was declined",
    icon: "car-side",
  }),
  request_withdrawn: () => ({
    text: "The reply to drive was withdrawn",
    icon: "car-side",
  }),
  request_cancelled: ({ personal }) => ({
    text: personal
      ? "Your driving request was cancelled"
      : "The driving request was cancelled",
    icon: "car-side",
  }),
  request_invalidated: ({ personal }) => ({
    text: personal
      ? "Your driving request is no longer available"
      : "The driving request is no longer available",
    icon: "car-side",
  }),
  request_consent_revoked: ({ personal }) => ({
    text: personal
      ? "Your driving request is no longer available"
      : "The driving request is no longer available",
    icon: "car-side",
  }),
  request_expired: ({ covered }) => ({
    text: covered
      ? "The request expired. The current driver is still driving."
      : "The request to drive expired",
    icon: "clock",
  }),
  family_joined: ({ who }) => ({
    text: `${who || "Your family"} joined`,
    icon: "users",
  }),
  family_left: ({ who }) => ({
    text: `${who || "Your family"} left the ride`,
    icon: "users",
  }),
  family_declined: () => ({
    text: "Your family declined the ride invitation",
    icon: "users",
  }),
  riders_changed: ({ who }) => ({
    text: `${who || "Your family"} changed who’s riding`,
    icon: "users",
  }),
  guardian_designated: ({ quantity }) => ({
    text:
      quantity === 1
        ? "You were chosen to meet a child at drop-off"
        : `You were chosen to meet ${quantity} children at drop-off`,
    icon: "users",
  }),
  guardian_replaced: ({ quantity }) => ({
    text:
      quantity === 1
        ? "Another guardian will meet the child at drop-off"
        : `Another guardian will meet ${quantity} children at drop-off`,
    icon: "users",
  }),
  picked_up: ({ quantity }) => ({
    text:
      quantity === 1
        ? "Your child was picked up"
        : `${quantity} of your children were picked up`,
    icon: "check",
  }),
  awaiting_handoff: ({ quantity }) => ({
    text:
      quantity === 1
        ? "Your child arrived at drop-off"
        : `${quantity} of your children arrived at drop-off`,
    icon: "check",
  }),
  handoff_confirmed: ({ quantity }) => ({
    text:
      quantity === 1
        ? "A guardian confirmed a handoff"
        : `Guardians confirmed ${quantity} handoffs`,
    icon: "check",
  }),
  trip_completed: () => ({ text: "Every handoff is confirmed", icon: "check" }),
  ride_checkin: ({ who, checkin_preset }) => ({
    text: checkinPresetNotificationSummary(
      checkin_preset ?? "custom_note",
      who,
    ),
    icon:
      checkin_preset === "running_5_late" ||
      checkin_preset === "running_10_late"
        ? "clock"
        : "check",
    open:
      checkin_preset === "running_5_late" ||
      checkin_preset === "running_10_late",
  }),
  guardian_joined: ({ who }) => ({
    text: `${who || "A guardian"} joined your family`,
    icon: "users",
  }),
  guardian_left: ({ who }) => ({
    text: `${who || "A guardian"} left your family`,
    icon: "users",
  }),
  circle_joined: ({ scope_name, circle_name }) => ({
    text: `${scope_name || "Your family"} joined ${circle_name || "the circle"}`,
    icon: "users",
  }),
  circle_left: ({ scope_name, circle_name }) => ({
    text: `${scope_name || "A family"} left ${circle_name || "the circle"}`,
    icon: "users",
  }),
  invitation_declined: ({ invitation_kind }) => ({
    text: `Your ${invitation_kind === "circle" ? "circle" : "family"} invitation was declined`,
    icon: "mail",
  }),
} satisfies Record<string, (card: UpdateDetails) => UpdateWords>;

export function notificationUpdateWords(card: UpdateCard): UpdateWords {
  return updateCopy[card.kind](card);
}

export type UpdateCard = UpdateDetails & {
  kind: keyof typeof updateCopy;
  version: string;
  topic: Topic;
  occurred_at: string;
  unread: boolean;
};

export function notificationDestination(
  card: NotificationDestination,
): string | undefined {
  if (card.ride_id)
    return card.can_open_ride ? `/app/rides/${card.ride_id}` : undefined;
  if (card.invitation_id)
    return `/app/invitations?invitation=${card.invitation_id}`;
  if (card.circle_id) return `/app/circles/${card.circle_id}`;
  if (card.family_id) return `/app/families/${card.family_id}`;
}

export type NotificationSummary = {
  action_count: number;
  unread_count: number;
  invitation_count: number;
  home_reply_count: number;
  home_updates: UpdateCard[];
};

export type NotificationPage<T> = {
  items: T[];
  total: number;
  next_cursor: string | null;
  snapshot: string | null;
  server_time: string;
  digest: string;
  restarted: boolean;
};

function invalid(): never {
  throw new Error("Pool received an unexpected notification response.");
}

export function notificationRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

export function notificationText(value: unknown): string {
  return typeof value === "string" ? value : invalid();
}

function number(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : invalid();
}

function boolean(value: unknown) {
  return typeof value === "boolean" ? value : invalid();
}

export function notificationUuid(value: unknown): string {
  const text = notificationText(value);
  return /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(text)
    ? text
    : invalid();
}

export function notificationTime(value: unknown): string {
  const text = notificationText(value);
  return Number.isFinite(Date.parse(text)) ? text : invalid();
}

export function invitationKind(value: unknown): "guardian" | "circle" {
  return value === "guardian" || value === "circle" ? value : invalid();
}

export function notificationArray<T>(
  value: unknown,
  decode: (entry: unknown) => T,
): T[] {
  return Array.isArray(value) ? value.map(decode) : invalid();
}

export function isNotificationMode(value: unknown): value is NotificationMode {
  return modes.some((mode) => mode === value);
}

export function isReminderLead(value: unknown): value is ReminderLead {
  return reminderLeads.some((lead) => lead === value);
}

const topics = notificationGroups.flatMap((group) => [...group.topics]);
function settings(value: unknown): NotificationSettings {
  const row = notificationRecord(value);
  return Object.fromEntries(
    topics.map(({ id }) => [
      id,
      isNotificationMode(row[id]) ? row[id] : invalid(),
    ]),
  ) as NotificationSettings;
}

function reminderSettings(value: unknown): PreRideReminderSettings {
  const row = notificationRecord(value);
  const driver = row.driver;
  const family = row.family;
  if (!isReminderLead(driver) || !isReminderLead(family)) invalid();
  return { driver, family };
}

export function parsePreferences(value: unknown) {
  const row = notificationRecord(value);
  return {
    version: number(row.version),
    settings: settings(row.settings),
    defaults: settings(row.defaults),
    reminders:
      row.reminders === undefined
        ? { ...preRideReminderDefaults }
        : reminderSettings(row.reminders),
    reminder_defaults:
      row.reminder_defaults === undefined
        ? { ...preRideReminderDefaults }
        : reminderSettings(row.reminder_defaults),
    conflict: row.conflict === undefined ? false : boolean(row.conflict),
  };
}

function display(row: Record<string, unknown>): CardDisplay {
  const result: CardDisplay = { key: notificationText(row.key) };
  for (const field of [
    "ride_id",
    "invitation_id",
    "family_id",
    "circle_id",
  ] as const)
    if (row[field] != null) result[field] = notificationUuid(row[field]);
  for (const field of [
    "timezone",
    "pickup_summary",
    "destination_summary",
    "circle_name",
    "scope_name",
    "who",
  ] as const)
    if (row[field] != null) result[field] = notificationText(row[field]);
  for (const field of ["starts_at", "ends_at"] as const)
    if (row[field] != null) result[field] = notificationTime(row[field]);
  if (row.invitation_kind != null)
    result.invitation_kind = invitationKind(row.invitation_kind);
  if (row.can_open_ride != null)
    result.can_open_ride = boolean(row.can_open_ride);
  if (
    result.ride_id &&
    (!result.starts_at ||
      !result.ends_at ||
      !result.timezone ||
      !result.pickup_summary ||
      !result.destination_summary)
  )
    invalid();
  return result;
}

export function parseAction(value: unknown): ActionCard {
  const row = notificationRecord(value);
  return {
    ...display(row),
    responsibilities: notificationArray(row.responsibilities, (value) => {
      const duty = notificationRecord(value);
      const kind = notificationText(duty.kind);
      if (
        !Object.hasOwn(actionCopy, kind) ||
        (duty.mode !== "on" && duty.mode !== "quiet")
      )
        invalid();
      return {
        kind: kind as ActionKind,
        mode: duty.mode,
        quantity: number(duty.quantity),
      };
    }),
  };
}

export function parseUpdate(value: unknown): UpdateCard {
  const row = notificationRecord(value);
  const kind = notificationText(row.kind);
  const topic = topics.find(({ id }) => id === row.topic)?.id;
  if (!topic || !Object.hasOwn(updateCopy, kind)) invalid();
  return {
    ...display(row),
    kind: kind as UpdateCard["kind"],
    topic,
    version: notificationText(row.version),
    occurred_at: notificationTime(row.occurred_at),
    unread: boolean(row.unread),
    quantity: number(row.quantity),
    personal: row.personal == null ? undefined : boolean(row.personal),
    covered: row.covered == null ? undefined : boolean(row.covered),
    checkin_preset:
      row.checkin_preset == null
        ? undefined
        : isRideCheckinPreset(row.checkin_preset)
          ? row.checkin_preset
          : invalid(),
  };
}

export function parseSummary(value: unknown): NotificationSummary {
  const row = notificationRecord(value);
  return {
    action_count: number(row.action_count),
    unread_count: number(row.unread_count),
    invitation_count: number(row.invitation_count),
    home_reply_count: number(row.home_reply_count),
    home_updates: notificationArray(row.home_updates, parseUpdate),
  };
}

export function parsePage<T>(
  value: unknown,
  parseItem: (item: unknown) => T,
): NotificationPage<T> {
  const row = notificationRecord(value);
  return {
    items: notificationArray(row.items, parseItem),
    total: number(row.total),
    next_cursor:
      row.next_cursor === null ? null : notificationText(row.next_cursor),
    snapshot: row.snapshot === null ? null : notificationUuid(row.snapshot),
    server_time: notificationTime(row.server_time),
    digest: notificationText(row.digest),
    restarted: boolean(row.restarted),
  };
}

export function notificationBadge(summary: NotificationSummary | undefined) {
  if (!summary) return { label: "Notifications", count: "", dot: false };
  const { action_count: actions, unread_count: unread } = summary;
  return {
    label: `Notifications, ${actions} ${actions === 1 ? "action" : "actions"} needed, ${unread} unread ${unread === 1 ? "update" : "updates"}`,
    count: actions ? (actions > 99 ? "99+" : String(actions)) : "",
    dot: !actions && unread > 0,
  };
}
