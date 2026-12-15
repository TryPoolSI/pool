export type CalendarFeedRide = {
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
      limit = 74; // Continuation lines have a leading single space byte.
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

function eventSummary(ride: CalendarFeedRide): string {
  const route = `${ride.pickup_summary} → ${ride.destination_summary}`;
  if (ride.cancelled_at) return `Cancelled: ${route}`;
  if (ride.is_driver) return `Driving carpool: ${route}`;
  if (ride.family_status === "invited") return `Carpool invite: ${route}`;
  return `Carpool: ${route}`;
}

function eventStatus(ride: CalendarFeedRide): "CANCELLED" | "TENTATIVE" | "CONFIRMED" {
  if (ride.cancelled_at) return "CANCELLED";
  if (ride.family_status === "invited" && !ride.is_driver) return "TENTATIVE";
  return ride.has_driver ? "CONFIRMED" : "TENTATIVE";
}

function eventDescription(ride: CalendarFeedRide, origin: string | null): string {
  const lines: string[] = [];
  if (ride.circle_name) lines.push(`Circle: ${ride.circle_name}`);
  lines.push(ride.direction === "return" ? "Trip: Return" : "Trip: Outbound");
  if (ride.cancelled_at) {
    lines.push("Status: Cancelled");
  } else if (ride.is_driver) {
    lines.push("Your role: Driving");
  } else if (ride.family_status === "invited") {
    lines.push("Your family: Invited (awaiting reply)");
  } else {
    lines.push("Your family: Joined");
  }
  if (!ride.cancelled_at) {
    lines.push(ride.has_driver ? "Driver: Confirmed" : "Driver: Needed");
  }
  lines.push("Open Pool for exact addresses and riders.");
  if (origin) {
    lines.push(`${origin}/app/rides/${ride.id}`);
  }
  return lines.join("\n");
}

export function renderCalendarFeedIcs(
  rides: CalendarFeedRide[],
  options?: { appOrigin?: string; now?: Date },
): string {
  const stamp = utcStamp(options?.now ?? new Date());
  const origin = normalizedOrigin(options?.appOrigin);

  const lines: string[] = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Pool//Carpool Calendar//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "X-WR-CALNAME:Pool Carpools",
    "REFRESH-INTERVAL;VALUE=DURATION:PT1H",
    "X-PUBLISHED-TTL:PT1H",
  ];

  for (const ride of rides) {
    const sequence = ride.cancelled_at ? ride.revision + 1 : ride.revision;
    lines.push("BEGIN:VEVENT");
    lines.push(`UID:ride-${ride.id}@pool.local`);
    lines.push(`DTSTAMP:${stamp}`);
    lines.push(`DTSTART:${utcStamp(ride.starts_at)}`);
    lines.push(`DTEND:${utcStamp(ride.ends_at)}`);
    lines.push(`SEQUENCE:${sequence}`);
    lines.push(`STATUS:${eventStatus(ride)}`);
    lines.push(`SUMMARY:${escapeIcsText(eventSummary(ride))}`);
    lines.push(`LOCATION:${escapeIcsText(ride.destination_summary)}`);
    lines.push(`DESCRIPTION:${escapeIcsText(eventDescription(ride, origin))}`);
    if (origin) {
      lines.push(`URL:${origin}/app/rides/${ride.id}`);
    }
    lines.push("END:VEVENT");
  }

  lines.push("END:VCALENDAR");
  return `${lines.map(foldIcsLine).join("\r\n")}\r\n`;
}
