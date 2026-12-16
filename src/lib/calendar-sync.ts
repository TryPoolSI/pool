import { dateInZone } from "./rides";

export type CalendarFeedStatus = {
  active: boolean;
  tokenLast4: string | null;
  includeInvited: boolean;
  rotatedAt: string | null;
};

export type RotatedCalendarFeed = {
  token: string;
  tokenLast4: string;
  includeInvited: boolean;
  rotatedAt: string;
};

export type SingleRideIcsInput = {
  id: string;
  revision: number;
  starts_at: string;
  ends_at: string;
  timezone: string;
  direction: string;
  pickup_summary: string;
  destination_summary: string;
  cancelled_at: string | null;
  circle_name?: string | null;
  family_status: string;
  is_driver: boolean;
  has_driver: boolean;
};

function utcStamp(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid timestamp for ICS export: ${String(value)}`);
  }
  const iso = date.toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
}

export function escapeIcsText(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("\r\n", "\\n")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\n")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,");
}

// RFC 5545 section 3.1: fold lines longer than 75 octets with CRLF + SPACE.
export function foldIcsLine(line: string): string {
  const encoder = new TextEncoder();
  if (encoder.encode(line).length <= 75) return line;

  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  let limit = 75;

  for (const ch of line) {
    const chBytes = encoder.encode(ch).length;
    if (currentBytes + chBytes > limit && current.length > 0) {
      chunks.push(current);
      current = ch;
      currentBytes = chBytes;
      limit = 74;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current.length > 0) chunks.push(current);
  return chunks.join("\r\n ");
}

function normalizedOrigin(appOrigin?: string): string | null {
  if (!appOrigin) return null;
  try {
    const parsed = new URL(appOrigin);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    /* Ignore invalid optional app origin. */
  }
  return null;
}

export function calendarFeedUrl(supabaseUrl: string, token: string): string {
  const base = supabaseUrl.replace(/\/+$/, "");
  return `${base}/functions/v1/calendar-feed?token=${encodeURIComponent(token)}`;
}

export function calendarWebcalUrl(httpsUrl: string): string {
  return httpsUrl.replace(/^https?:\/\//i, "webcal://");
}

export function googleCalendarSubscribeUrl(httpsUrl: string): string {
  return `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(
    calendarWebcalUrl(httpsUrl),
  )}`;
}

export function rideIcsFilename(startsAt: string, timezone: string): string {
  const date = new Date(startsAt);
  const day = Number.isNaN(date.getTime())
    ? "ride"
    : dateInZone(date, timezone).replace(/[^0-9-]/g, "") || "ride";
  return `pool-ride-${day}.ics`;
}

export function buildSingleRideIcs(
  ride: SingleRideIcsInput,
  options?: { appOrigin?: string; now?: Date },
): string {
  const stamp = utcStamp(options?.now ?? new Date());
  const origin = normalizedOrigin(options?.appOrigin);
  const route = `${ride.pickup_summary} → ${ride.destination_summary}`;
  const summary = ride.cancelled_at
    ? `Cancelled: ${route}`
    : ride.is_driver
      ? `Driving carpool: ${route}`
      : ride.family_status === "invited"
        ? `Carpool invite: ${route}`
        : `Carpool: ${route}`;
  const status = ride.cancelled_at
    ? "CANCELLED"
    : ride.family_status === "invited" && !ride.is_driver
      ? "TENTATIVE"
      : ride.has_driver
        ? "CONFIRMED"
        : "TENTATIVE";
  const sequence = ride.cancelled_at ? ride.revision + 1 : ride.revision;

  const descriptionLines: string[] = [];
  if (ride.circle_name) descriptionLines.push(`Circle: ${ride.circle_name}`);
  descriptionLines.push(
    ride.direction === "return" ? "Trip: Return" : "Trip: Outbound",
  );
  if (ride.cancelled_at) {
    descriptionLines.push("Status: Cancelled");
  } else if (ride.is_driver) {
    descriptionLines.push("Your role: Driving");
  } else if (ride.family_status === "invited") {
    descriptionLines.push("Your family: Invited (awaiting reply)");
  } else {
    descriptionLines.push("Your family: Joined");
  }
  if (!ride.cancelled_at) {
    descriptionLines.push(ride.has_driver ? "Driver: Confirmed" : "Driver: Needed");
  }
  descriptionLines.push("Open Pool for exact addresses and riders.");
  if (origin) {
    descriptionLines.push(`${origin}/app/rides/${ride.id}`);
  }

  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Pool//Carpool Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:Pool Carpools",
    "BEGIN:VEVENT",
    `UID:ride-${ride.id}@pool.local`,
    `DTSTAMP:${stamp}`,
    `DTSTART:${utcStamp(ride.starts_at)}`,
    `DTEND:${utcStamp(ride.ends_at)}`,
    `SEQUENCE:${sequence}`,
    `STATUS:${status}`,
    `SUMMARY:${escapeIcsText(summary)}`,
    `LOCATION:${escapeIcsText(ride.destination_summary)}`,
    `DESCRIPTION:${escapeIcsText(descriptionLines.join("\n"))}`,
    ...(origin ? [`URL:${origin}/app/rides/${ride.id}`] : []),
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function parseCalendarFeedStatus(value: unknown): CalendarFeedStatus {
  const row = asRecord(value);
  if (!row || typeof row.active !== "boolean") {
    throw new Error("Unexpected calendar sync response from server.");
  }
  return {
    active: row.active,
    tokenLast4: typeof row.token_last4 === "string" ? row.token_last4 : null,
    includeInvited: Boolean(row.include_invited),
    rotatedAt: typeof row.rotated_at === "string" ? row.rotated_at : null,
  };
}

export function parseRotatedCalendarFeed(value: unknown): RotatedCalendarFeed {
  const row = asRecord(value);
  if (
    !row ||
    typeof row.token !== "string" ||
    !/^[a-f0-9]{64}$/.test(row.token) ||
    typeof row.token_last4 !== "string" ||
    typeof row.rotated_at !== "string"
  ) {
    throw new Error("Unexpected calendar link response from server.");
  }
  return {
    token: row.token,
    tokenLast4: row.token_last4,
    includeInvited: Boolean(row.include_invited),
    rotatedAt: row.rotated_at,
  };
}
