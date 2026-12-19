export type ClaimedDelivery = {
  device_id: string;
  platform: "ios" | "web";
  transport: "expo" | "web_push";
  expo_token: string | null;
  web_endpoint: string | null;
  web_p256dh: string | null;
  web_auth: string | null;
  dedupe_key: string;
  kind: "action" | "update";
  topic: string;
  payload: Record<string, unknown>;
};

export type PushMessage = {
  title: string;
  body: string;
  path: string;
  tag: string;
};

const UUID_RE = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

const ACTION_TITLES: Record<string, string> = {
  review_invitation: "Review an invitation",
  decide_riders: "Decide whether your children are riding",
  reply_to_driver_request: "Reply to a driving request",
  finish_car_change: "Finish your car change",
  choose_guardian: "Choose who meets your children",
  confirm_pickup: "Confirm pickup",
  report_arrival: "Report arrival",
  confirm_handoff: "Confirm handoff",
};

function cleanText(value: unknown, maxLength = 80): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.replace(/\s+/g, " ").trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength - 1)}…` : trimmed;
}

function cleanUuid(value: unknown): string | undefined {
  return typeof value === "string" && UUID_RE.test(value) ? value : undefined;
}

function truncate(text: string, maxLength = 140): string {
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text;
}

function actionTitle(payload: Record<string, unknown>): string {
  const duties = Array.isArray(payload.responsibilities) ? payload.responsibilities : [];
  const first = duties[0] as Record<string, unknown> | undefined;
  const kind = typeof first?.kind === "string" ? first.kind : "";
  return ACTION_TITLES[kind] ?? "Action needed in Pool";
}

function updateTitle(payload: Record<string, unknown>): string {
  const kind = typeof payload.kind === "string" ? payload.kind : "";
  const who = cleanText(payload.who, 40);
  const scopeName = cleanText(payload.scope_name, 40);
  const circleName = cleanText(payload.circle_name, 40);
  const personal = payload.personal === true;
  const covered = payload.covered === true;
  const quantity = typeof payload.quantity === "number" ? payload.quantity : 1;
  const invitationKind = payload.invitation_kind === "circle" ? "circle" : "family";

  switch (kind) {
    case "driver_pre_ride":
    case "family_pre_ride": {
      const minutes = typeof payload.minutes === "number" && Number.isFinite(payload.minutes)
        ? Math.max(1, Math.round(payload.minutes))
        : undefined;
      const title = kind === "driver_pre_ride" ? "You're driving" : "Your carpool starts";
      return minutes === undefined ? `${title} soon` : `${title} in ${minutes} min`;
    }
    case "ride_cancelled":
      return "The ride was cancelled";
    case "driver_set":
      return `${who ?? "A driver"} is driving`;
    case "driver_changed":
      return `${who ?? "Someone else"} took over driving`;
    case "car_changed":
      return `${who ?? "The driver"} switched cars`;
    case "driver_left":
      return who ? `${who} can’t drive anymore` : "You’re no longer driving this ride";
    case "driver_released":
      return "Someone else took over driving";
    case "request_declined":
      return covered
        ? "The request was declined. The current driver is still driving."
        : "The request to drive was declined";
    case "request_withdrawn":
      return "The reply to drive was withdrawn";
    case "request_cancelled":
      return personal ? "Your driving request was cancelled" : "The driving request was cancelled";
    case "request_invalidated":
    case "request_consent_revoked":
      return personal
        ? "Your driving request is no longer available"
        : "The driving request is no longer available";
    case "request_expired":
      return covered
        ? "The request expired. The current driver is still driving."
        : "The request to drive expired";
    case "family_joined":
      return `${who ?? "Your family"} joined`;
    case "family_left":
      return `${who ?? "Your family"} left the ride`;
    case "family_declined":
      return "Your family declined the ride invitation";
    case "riders_changed":
      return `${who ?? "Your family"} changed who’s riding`;
    case "guardian_designated":
      return quantity === 1
        ? "You were chosen to meet a child at drop-off"
        : `You were chosen to meet ${quantity} children at drop-off`;
    case "guardian_replaced":
      return quantity === 1
        ? "Another guardian will meet the child at drop-off"
        : `Another guardian will meet ${quantity} children at drop-off`;
    case "picked_up":
      return quantity === 1
        ? "Your child was picked up"
        : `${quantity} of your children were picked up`;
    case "awaiting_handoff":
      return quantity === 1
        ? "Your child arrived at drop-off"
        : `${quantity} of your children arrived at drop-off`;
    case "handoff_confirmed":
      return quantity === 1
        ? "A guardian confirmed a handoff"
        : `Guardians confirmed ${quantity} handoffs`;
    case "trip_completed":
      return "Every handoff is confirmed";
    case "guardian_joined":
      return `${who ?? "A guardian"} joined your family`;
    case "guardian_left":
      return `${who ?? "A guardian"} left your family`;
    case "circle_joined":
      return `${scopeName ?? "Your family"} joined ${circleName ?? "the circle"}`;
    case "circle_left":
      return `${scopeName ?? "A family"} left ${circleName ?? "the circle"}`;
    case "invitation_declined":
      return `Your ${invitationKind} invitation was declined`;
    default:
      return "Update in Pool";
  }
}

export function safeDestinationPath(payload: Record<string, unknown>): string {
  const rideId = cleanUuid(payload.ride_id);
  if (rideId) {
    return payload.can_open_ride === false ? "/app/notifications" : `/app/rides/${rideId}`;
  }
  const invitationId = cleanUuid(payload.invitation_id);
  if (invitationId) return `/app/invitations?invitation=${invitationId}`;
  const circleId = cleanUuid(payload.circle_id);
  if (circleId) return `/app/circles/${circleId}`;
  const familyId = cleanUuid(payload.family_id);
  if (familyId) return `/app/families/${familyId}`;
  return "/app/notifications";
}

export function formatPushMessage(item: ClaimedDelivery): PushMessage {
  const payload = item.payload ?? {};
  const title = item.kind === "action" ? actionTitle(payload) : updateTitle(payload);
  const pickup = cleanText(payload.pickup_summary, 60);
  const destination = cleanText(payload.destination_summary, 60);
  const scopeName = cleanText(payload.scope_name, 60);
  const circleName = cleanText(payload.circle_name, 60);

  let body = "Open Pool for details.";
  if (pickup && destination) {
    body = `${pickup} → ${destination}`;
  } else if (scopeName && circleName) {
    body = `${scopeName} · ${circleName}`;
  } else if (scopeName || circleName) {
    body = scopeName ?? circleName ?? body;
  }

  return {
    title: truncate(title, 100),
    body: truncate(body, 140),
    path: safeDestinationPath(payload),
    tag: (cleanText(payload.key, 120) ?? item.dedupe_key).slice(0, 120),
  };
}
