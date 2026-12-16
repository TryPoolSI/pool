import {
  addDays,
  dateInZone,
  localDate,
  rideWhen,
  validTimezone,
  zonedInstant,
} from "./rides";

export const MAX_SERIES_OCCURRENCES = 60;

export type SeriesDirection = "outbound" | "return";

export type DraftOccurrence = {
  key: string;
  selected: boolean;
  direction: SeriesDirection;
  startsAt: string;
  endsAt: string;
  dateLabel: string;
  pickupSummary: string;
  destinationSummary: string;
  pickup: string;
  destination: string;
  eventTitle?: string;
  locationHint?: string;
};

export type WeeklyScheduleInput = {
  startDate: string;
  endDate: string;
  weekdays: number[];
  pickupTime: string;
  dropoffTime: string;
  direction: SeriesDirection;
  timezone: string;
  skipDates?: string[];
  pickupSummary: string;
  destinationSummary: string;
  pickup: string;
  destination: string;
  includeReturn?: boolean;
  returnPickupTime?: string;
  returnDropoffTime?: string;
};

export type ScheduleGenerationResult = {
  occurrences: DraftOccurrence[];
  warnings: string[];
  truncated: boolean;
};

export type TeamImportOptions = {
  timezone: string;
  pickupOffsetMinutes: number;
  driveDurationMinutes: number;
  direction: SeriesDirection;
  pickupSummary: string;
  destinationSummary: string;
  pickup: string;
  destination: string;
  includeReturn?: boolean;
};

export type RideSeriesRide = {
  id: string;
  direction: SeriesDirection;
  pickup_summary: string;
  destination_summary: string;
  starts_at: string;
  ends_at: string;
  timezone: string;
  revision: number;
  cancelled_at: string | null;
  offer_status: "invited" | "joined" | "declined" | "withdrawn";
  started: boolean;
  completed: boolean;
  driver_name: string | null;
};

export type RideSeriesDetail = {
  id: string;
  title: string;
  source_kind: "weekly" | "import";
  circle_id: string;
  circle_name: string;
  timezone: string;
  created_at: string;
  family_id: string;
  is_creator: boolean;
  rides: RideSeriesRide[];
};

export type CreateSeriesResult = {
  series_id: string;
  ride_ids: string[];
  count: number;
};

export type SeriesRespondResult = {
  series_id: string;
  updated_count: number;
  skipped_count: number;
  ride_ids: string[];
};

export type SeriesCancelResult = {
  series_id: string;
  cancelled_count: number;
  skipped_count: number;
};

const UUID_RE = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

function isValidTimeHHMM(value: string): boolean {
  if (!/^\d{2}:\d{2}$/.test(value)) return false;
  const [h, m] = value.split(":").map(Number);
  return h >= 0 && h <= 23 && m >= 0 && m <= 59;
}

function isoWeekday(dateStr: string): number {
  const day = localDate(dateStr).getUTCDay();
  return day === 0 ? 7 : day;
}

export function normalizeSkipDates(raw: string): {
  dates: string[];
  invalid: string[];
} {
  const dates: string[] = [];
  const invalid: string[] = [];
  for (const part of raw.split(/[\s,;]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      localDate(trimmed);
      if (!dates.includes(trimmed)) dates.push(trimmed);
    } catch {
      invalid.push(trimmed);
    }
  }
  return { dates, invalid };
}

export function generateWeeklyOccurrences(
  input: WeeklyScheduleInput,
): ScheduleGenerationResult {
  const zone = validTimezone(input.timezone);
  const start = localDate(input.startDate);
  const end = localDate(input.endDate);
  if (end.getTime() < start.getTime()) {
    throw new Error("Stop date must be on or after the start date.");
  }
  const daySpan = Math.round((end.getTime() - start.getTime()) / 86_400_000);
  if (daySpan > 370) {
    throw new Error("Keep a repeating series within 370 days.");
  }
  if (!input.weekdays.length) {
    throw new Error("Choose at least one day of the week.");
  }
  if (!isValidTimeHHMM(input.pickupTime) || !isValidTimeHHMM(input.dropoffTime)) {
    throw new Error("Choose valid pickup and drop-off times.");
  }
  if (
    input.includeReturn &&
    (!input.returnPickupTime ||
      !input.returnDropoffTime ||
      !isValidTimeHHMM(input.returnPickupTime) ||
      !isValidTimeHHMM(input.returnDropoffTime))
  ) {
    throw new Error("Choose valid return pickup and drop-off times.");
  }

  const weekdaySet = new Set(input.weekdays);
  const skipSet = new Set(input.skipDates ?? []);
  const occurrences: DraftOccurrence[] = [];
  const warnings: string[] = [];
  let truncated = false;

  const pickupSummary = input.pickupSummary.trim() || "Pickup";
  const destinationSummary = input.destinationSummary.trim() || "Destination";
  const pickup = input.pickup.trim() || pickupSummary;
  const destination = input.destination.trim() || destinationSummary;

  for (let day = input.startDate; day <= input.endDate; day = addDays(day, 1)) {
    if (!weekdaySet.has(isoWeekday(day)) || skipSet.has(day)) continue;

    if (occurrences.length >= MAX_SERIES_OCCURRENCES) {
      truncated = true;
      break;
    }

    try {
      const startsAt = zonedInstant(`${day}T${input.pickupTime}`, zone, "earlier");
      const endsAt = zonedInstant(`${day}T${input.dropoffTime}`, zone, "earlier");
      if (Date.parse(endsAt) <= Date.parse(startsAt)) {
        warnings.push(`Skipped ${day}: drop-off time must be after pickup time.`);
      } else {
        occurrences.push({
          key: `${day}-${input.direction}-1`,
          selected: true,
          direction: input.direction,
          startsAt,
          endsAt,
          dateLabel: rideWhen(startsAt, endsAt, zone, zone),
          pickupSummary,
          destinationSummary,
          pickup,
          destination,
        });
      }
    } catch {
      warnings.push(`Skipped ${day}: clock change skipped that time.`);
    }

    if (
      input.includeReturn &&
      input.returnPickupTime &&
      input.returnDropoffTime
    ) {
      if (occurrences.length >= MAX_SERIES_OCCURRENCES) {
        truncated = true;
        break;
      }
      try {
        const rStarts = zonedInstant(
          `${day}T${input.returnPickupTime}`,
          zone,
          "earlier",
        );
        const rEnds = zonedInstant(
          `${day}T${input.returnDropoffTime}`,
          zone,
          "earlier",
        );
        if (Date.parse(rEnds) <= Date.parse(rStarts)) {
          warnings.push(
            `Skipped return on ${day}: drop-off time must be after pickup time.`,
          );
        } else {
          const returnDirection: SeriesDirection =
            input.direction === "outbound" ? "return" : "outbound";
          occurrences.push({
            key: `${day}-${returnDirection}-2`,
            selected: true,
            direction: returnDirection,
            startsAt: rStarts,
            endsAt: rEnds,
            dateLabel: rideWhen(rStarts, rEnds, zone, zone),
            pickupSummary: destinationSummary,
            destinationSummary: pickupSummary,
            pickup: destination,
            destination: pickup,
          });
        }
      } catch {
        warnings.push(`Skipped return on ${day}: clock change skipped that time.`);
      }
    }
  }

  return { occurrences, warnings, truncated };
}

function unescapeIcsText(value: string): string {
  return value
    .replace(/\\n/gi, " ")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\")
    .replace(/\s+/g, " ")
    .trim();
}

type ParsedIcsDateTime = {
  instant?: string;
  allDay?: boolean;
  dateStr?: string;
  timeStr?: string;
  zone?: string;
  isUtc?: boolean;
  warning?: string;
};

function parseIcsDateTime(
  rawValue: string,
  params: string,
  fallbackZone: string,
): ParsedIcsDateTime {
  const val = rawValue.trim();
  const dateOnlyMatch = /^(\d{4})(\d{2})(\d{2})$/.exec(val);
  if (/VALUE=DATE(?=[;:]|$)/i.test(params) || dateOnlyMatch) {
    if (dateOnlyMatch) {
      const [, y, m, d] = dateOnlyMatch;
      try {
        localDate(`${y}-${m}-${d}`);
        return { allDay: true, dateStr: `${y}-${m}-${d}` };
      } catch {
        return { warning: `Ignored invalid date "${val}".` };
      }
    }
    return { allDay: true };
  }
  const utcMatch = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?Z$/.exec(val);
  if (utcMatch) {
    const [, y, m, d, hh, mm, ss = "00"] = utcMatch;
    const ms = Date.parse(`${y}-${m}-${d}T${hh}:${mm}:${ss}Z`);
    if (!Number.isFinite(ms)) return { warning: `Ignored invalid date "${val}".` };
    return {
      instant: new Date(ms).toISOString(),
      dateStr: `${y}-${m}-${d}`,
      timeStr: `${hh}:${mm}:${ss}`,
      zone: "UTC",
      isUtc: true,
    };
  }
  const localMatch = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?$/.exec(val);
  if (!localMatch) {
    return { warning: `Ignored unsupported date "${val}".` };
  }
  const [, y, m, d, hh, mm] = localMatch;
  const tzMatch = /(?:^|;)TZID=([^;:]+)/i.exec(params);
  let zone = fallbackZone;
  let warning: string | undefined;
  if (tzMatch?.[1]) {
    const candidate = tzMatch[1].replace(/^"(.*)"$/, "$1").trim();
    try {
      zone = validTimezone(candidate);
    } catch {
      warning = `Used ${fallbackZone} for unrecognized time zone "${candidate}".`;
    }
  }
  try {
    return {
      instant: zonedInstant(`${y}-${m}-${d}T${hh}:${mm}`, zone, "earlier"),
      dateStr: `${y}-${m}-${d}`,
      timeStr: `${hh}:${mm}`,
      zone,
      isUtc: false,
      warning,
    };
  } catch {
    return { warning: `Skipped ${y}-${m}-${d} ${hh}:${mm}: invalid or skipped time.` };
  }
}

const ICS_WEEKDAY_TO_ISO: Record<string, number> = {
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
  SU: 7,
};

const ICS_WEEKDAY_TO_UTC_DAY: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

function expandIcsRrule(
  rruleRaw: string,
  start: ParsedIcsDateTime,
  fallbackZone: string,
  eventLabel: string,
): { instances?: { startMs: number; dateStr: string }[]; warning?: string } {
  if (!start.instant || !start.dateStr || !start.timeStr) {
    return { warning: `Skipped recurring event${eventLabel}: invalid start date.` };
  }
  const parts = new Map<string, string>();
  for (const segment of rruleRaw.trim().split(";")) {
    const trimmed = segment.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) {
      return {
        warning: `Skipped recurring event${eventLabel}: unsupported recurrence rule "${rruleRaw.trim()}".`,
      };
    }
    parts.set(trimmed.slice(0, eqIdx).toUpperCase(), trimmed.slice(eqIdx + 1).toUpperCase());
  }

  const allowedKeys = new Set(["FREQ", "INTERVAL", "COUNT", "UNTIL", "BYDAY", "WKST"]);
  for (const key of parts.keys()) {
    if (!allowedKeys.has(key)) {
      return {
        warning: `Skipped recurring event${eventLabel}: unsupported recurrence rule "${rruleRaw.trim()}".`,
      };
    }
  }

  const freq = parts.get("FREQ");
  if (freq !== "DAILY" && freq !== "WEEKLY") {
    return {
      warning: `Skipped recurring event${eventLabel}: unsupported recurrence frequency "${freq ?? "unknown"}".`,
    };
  }

  let interval = 1;
  if (parts.has("INTERVAL")) {
    const parsedInterval = Number(parts.get("INTERVAL"));
    if (!Number.isInteger(parsedInterval) || parsedInterval < 1 || parsedInterval > 52) {
      return {
        warning: `Skipped recurring event${eventLabel}: unsupported recurrence interval.`,
      };
    }
    interval = parsedInterval;
  }

  let count: number | undefined;
  if (parts.has("COUNT")) {
    const parsedCount = Number(parts.get("COUNT"));
    if (!Number.isInteger(parsedCount) || parsedCount < 1) {
      return {
        warning: `Skipped recurring event${eventLabel}: invalid recurrence COUNT.`,
      };
    }
    count = parsedCount;
  }

  let untilMs: number | undefined;
  let untilDateOnly: string | undefined;
  if (parts.has("UNTIL")) {
    const rawUntil = parts.get("UNTIL")!;
    if (/^\d{8}$/.test(rawUntil)) {
      const y = rawUntil.slice(0, 4);
      const m = rawUntil.slice(4, 6);
      const d = rawUntil.slice(6, 8);
      try {
        localDate(`${y}-${m}-${d}`);
        untilDateOnly = `${y}-${m}-${d}`;
      } catch {
        return {
          warning: `Skipped recurring event${eventLabel}: invalid recurrence UNTIL.`,
        };
      }
    } else {
      const untilParsed = parseIcsDateTime(rawUntil, "", start.zone ?? fallbackZone);
      if (!untilParsed.instant) {
        return {
          warning: `Skipped recurring event${eventLabel}: invalid recurrence UNTIL.`,
        };
      }
      untilMs = Date.parse(untilParsed.instant);
    }
  }

  if (count === undefined && untilMs === undefined && untilDateOnly === undefined) {
    return {
      warning: `Skipped recurring event${eventLabel}: recurring events require COUNT or UNTIL.`,
    };
  }

  let byDaySet: Set<number> | null = null;
  if (parts.has("BYDAY")) {
    const tokens = parts.get("BYDAY")!.split(",").filter(Boolean);
    if (!tokens.length) {
      return {
        warning: `Skipped recurring event${eventLabel}: invalid recurrence BYDAY.`,
      };
    }
    byDaySet = new Set<number>();
    for (const token of tokens) {
      const iso = ICS_WEEKDAY_TO_ISO[token];
      if (!iso) {
        return {
          warning: `Skipped recurring event${eventLabel}: unsupported recurrence BYDAY "${token}".`,
        };
      }
      byDaySet.add(iso);
    }
  }

  let wkst = 1; // Monday default per RFC 5545
  if (parts.has("WKST")) {
    const parsedWkst = ICS_WEEKDAY_TO_UTC_DAY[parts.get("WKST")!];
    if (parsedWkst === undefined) {
      return {
        warning: `Skipped recurring event${eventLabel}: invalid recurrence WKST.`,
      };
    }
    wkst = parsedWkst;
  }

  const startDateStr = start.dateStr;
  const startUtcDay = localDate(startDateStr).getUTCDay();
  const startWeekStartMs = localDate(
    addDays(startDateStr, -((startUtcDay - wkst + 7) % 7)),
  ).getTime();
  const weeklyDays = byDaySet ?? new Set([isoWeekday(startDateStr)]);
  const maxInstances = Math.min(
    count ?? MAX_SERIES_OCCURRENCES + 1,
    MAX_SERIES_OCCURRENCES + 1,
  );
  const maxDaysScan = 370;

  const instances: { startMs: number; dateStr: string }[] = [];
  for (let offset = 0; offset <= maxDaysScan; offset += 1) {
    const day = offset === 0 ? startDateStr : addDays(startDateStr, offset);
    if (untilDateOnly && day > untilDateOnly) break;

    if (freq === "DAILY") {
      if (offset % interval !== 0) continue;
      if (byDaySet && !byDaySet.has(isoWeekday(day))) continue;
    } else {
      const utcDay = localDate(day).getUTCDay();
      const weekStartMs = localDate(
        addDays(day, -((utcDay - wkst + 7) % 7)),
      ).getTime();
      const weekDiff = Math.round((weekStartMs - startWeekStartMs) / (7 * 86_400_000));
      if (weekDiff % interval !== 0 || !weeklyDays.has(isoWeekday(day))) continue;
    }

    let instMs: number;
    if (start.isUtc) {
      instMs = Date.parse(`${day}T${start.timeStr}Z`);
    } else {
      try {
        instMs = Date.parse(
          zonedInstant(`${day}T${start.timeStr}`, start.zone ?? fallbackZone, "earlier"),
        );
      } catch {
        continue;
      }
    }

    if (untilMs !== undefined && instMs > untilMs) break;
    instances.push({ startMs: instMs, dateStr: day });
    if (instances.length >= maxInstances) break;
  }

  return { instances };
}

function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      fields.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

function parseFlexibleTime(raw: string): string | null {
  const text = raw.trim();
  const m24 = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text);
  if (m24) {
    const h = Number(m24[1]);
    const m = Number(m24[2]);
    if (h >= 0 && h <= 23 && m >= 0 && m <= 59) {
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
  }
  const m12 = /^(\d{1,2}):(\d{2})\s*(am|pm)$/i.exec(text);
  if (m12) {
    let h = Number(m12[1]);
    const m = Number(m12[2]);
    const ampm = m12[3].toLowerCase();
    if (h >= 1 && h <= 12 && m >= 0 && m <= 59) {
      if (ampm === "pm" && h !== 12) h += 12;
      if (ampm === "am" && h === 12) h = 0;
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
    }
  }
  return null;
}

type ParsedEvent = {
  startMs: number;
  endMs?: number;
  title?: string;
  location?: string;
};

function parseIcsDurationMs(rawValue: string): number | null {
  const val = rawValue.trim();
  const match =
    /^\+?P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/i.exec(
      val,
    );
  if (!match) return null;
  const [, w, d, h, m, s] = match;
  if (!w && !d && !h && !m && !s) return null;
  const totalSeconds =
    Number(w ?? 0) * 7 * 86_400 +
    Number(d ?? 0) * 86_400 +
    Number(h ?? 0) * 3_600 +
    Number(m ?? 0) * 60 +
    Number(s ?? 0);
  return totalSeconds > 0 ? totalSeconds * 1_000 : null;
}

function parseIcsEvents(
  rawText: string,
  fallbackZone: string,
): { events: ParsedEvent[]; warnings: string[] } {
  const unfolded = rawText.replace(/\r\n[ \t]|\n[ \t]/g, "");
  const lines = unfolded.split(/\r?\n/);
  const events: ParsedEvent[] = [];
  const warnings: string[] = [];

  let inEvent = false;
  let cancelled = false;
  let summary: string | undefined;
  let location: string | undefined;
  let startRaw: { val: string; params: string } | null = null;
  let endRaw: { val: string; params: string } | null = null;
  let durationRaw: string | null = null;
  let rrules: string[] = [];
  let rdateRaws: { val: string; params: string }[] = [];
  let exdateRaws: { val: string; params: string }[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed === "BEGIN:VEVENT") {
      inEvent = true;
      cancelled = false;
      summary = undefined;
      location = undefined;
      startRaw = null;
      endRaw = null;
      durationRaw = null;
      rrules = [];
      rdateRaws = [];
      exdateRaws = [];
      continue;
    }
    if (trimmed === "END:VEVENT") {
      if (inEvent && !cancelled && startRaw) {
        const eventLabel = summary ? ` "${summary}"` : "";
        const startParsed = parseIcsDateTime(
          startRaw.val,
          startRaw.params,
          fallbackZone,
        );
        if (startParsed.warning) warnings.push(startParsed.warning);
        if (startParsed.allDay) {
          warnings.push(`Skipped all-day event${eventLabel}.`);
        } else if (startParsed.instant) {
          const baseStartMs = Date.parse(startParsed.instant);
          let durationMs: number | undefined;
          if (endRaw) {
            const endParsed = parseIcsDateTime(
              endRaw.val,
              endRaw.params,
              fallbackZone,
            );
            if (endParsed.warning) warnings.push(endParsed.warning);
            if (endParsed.instant && Date.parse(endParsed.instant) > baseStartMs) {
              durationMs = Date.parse(endParsed.instant) - baseStartMs;
            }
          } else if (durationRaw) {
            const parsedDur = parseIcsDurationMs(durationRaw);
            if (parsedDur !== null) {
              durationMs = parsedDur;
            } else {
              warnings.push(
                `Ignored unsupported DURATION "${durationRaw.trim()}" on event${eventLabel}.`,
              );
            }
          }

          let candidates: { startMs: number; dateStr: string }[] | null = [
            {
              startMs: baseStartMs,
              dateStr:
                startParsed.dateStr ??
                dateInZone(new Date(baseStartMs), startParsed.zone ?? fallbackZone),
            },
          ];

          if (rrules.length > 1) {
            warnings.push(
              `Skipped recurring event${eventLabel}: multiple RRULE properties are not supported.`,
            );
            candidates = null;
          } else if (rrules.length === 1) {
            const expanded = expandIcsRrule(
              rrules[0],
              startParsed,
              fallbackZone,
              eventLabel,
            );
            if (expanded.warning) warnings.push(expanded.warning);
            candidates = expanded.instances ?? null;
          }

          if (candidates) {
            const seenStartMs = new Set(candidates.map((c) => c.startMs));
            for (const rdateRaw of rdateRaws) {
              for (const token of rdateRaw.val.split(",")) {
                const item = token.trim();
                if (!item) continue;
                const parsedRdate = parseIcsDateTime(
                  item,
                  rdateRaw.params,
                  startParsed.zone ?? fallbackZone,
                );
                if (parsedRdate.warning) warnings.push(parsedRdate.warning);
                if (parsedRdate.allDay) {
                  warnings.push(
                    `Skipped all-day RDATE "${item}" on event${eventLabel}.`,
                  );
                } else if (parsedRdate.instant) {
                  const ms = Date.parse(parsedRdate.instant);
                  if (!seenStartMs.has(ms)) {
                    seenStartMs.add(ms);
                    candidates.push({
                      startMs: ms,
                      dateStr:
                        parsedRdate.dateStr ??
                        dateInZone(new Date(ms), parsedRdate.zone ?? fallbackZone),
                    });
                  }
                }
              }
            }

            const excludedInstants = new Set<number>();
            const excludedDates = new Set<string>();
            for (const exRaw of exdateRaws) {
              for (const token of exRaw.val.split(",")) {
                const item = token.trim();
                if (!item) continue;
                const parsedEx = parseIcsDateTime(
                  item,
                  exRaw.params,
                  startParsed.zone ?? fallbackZone,
                );
                if (parsedEx.warning) warnings.push(parsedEx.warning);
                if (parsedEx.allDay && parsedEx.dateStr) {
                  excludedDates.add(parsedEx.dateStr);
                } else if (parsedEx.instant) {
                  excludedInstants.add(Date.parse(parsedEx.instant));
                }
              }
            }

            for (const cand of candidates) {
              if (
                excludedInstants.has(cand.startMs) ||
                excludedDates.has(cand.dateStr)
              ) {
                continue;
              }
              events.push({
                startMs: cand.startMs,
                endMs:
                  durationMs !== undefined ? cand.startMs + durationMs : undefined,
                title: summary,
                location,
              });
            }
          }
        }
      }
      inEvent = false;
      continue;
    }
    if (!inEvent) continue;

    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) continue;
    const keyPart = trimmed.slice(0, colonIdx);
    const valPart = trimmed.slice(colonIdx + 1);
    const semiIdx = keyPart.indexOf(";");
    const key = (semiIdx === -1 ? keyPart : keyPart.slice(0, semiIdx)).toUpperCase();
    const params = semiIdx === -1 ? "" : keyPart.slice(semiIdx + 1);

    if (key === "STATUS" && valPart.trim().toUpperCase() === "CANCELLED") {
      cancelled = true;
    } else if (key === "SUMMARY") {
      summary = unescapeIcsText(valPart);
    } else if (key === "LOCATION") {
      location = unescapeIcsText(valPart);
    } else if (key === "DTSTART") {
      startRaw = { val: valPart, params };
    } else if (key === "DTEND") {
      endRaw = { val: valPart, params };
    } else if (key === "DURATION") {
      durationRaw = valPart;
    } else if (key === "RRULE") {
      rrules.push(valPart);
    } else if (key === "RDATE") {
      rdateRaws.push({ val: valPart, params });
    } else if (key === "EXDATE") {
      exdateRaws.push({ val: valPart, params });
    }
  }

  return { events, warnings };
}

function parseCsvEvents(
  rawText: string,
  zone: string,
): { events: ParsedEvent[]; warnings: string[] } {
  const lines = rawText.split(/\r?\n/);
  const events: ParsedEvent[] = [];
  const warnings: string[] = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx].trim();
    if (!line) continue;
    const cols = parseCsvLine(line);
    if (
      idx === 0 &&
      cols[0] &&
      /^(date|day)$/i.test(cols[0].replace(/[^a-z]/gi, ""))
    ) {
      continue;
    }
    const dateStr = cols[0];
    const startTimeStr = cols[1] ? parseFlexibleTime(cols[1]) : null;
    if (!dateStr || !startTimeStr) {
      warnings.push(`Skipped line ${idx + 1}: expected "YYYY-MM-DD, HH:MM".`);
      continue;
    }
    try {
      localDate(dateStr);
      const startIso = zonedInstant(`${dateStr}T${startTimeStr}`, zone, "earlier");
      const startMs = Date.parse(startIso);
      let endMs: number | undefined;
      const endTimeStr = cols[2] ? parseFlexibleTime(cols[2]) : null;
      if (endTimeStr) {
        const endIso = zonedInstant(`${dateStr}T${endTimeStr}`, zone, "earlier");
        if (Date.parse(endIso) > startMs) {
          endMs = Date.parse(endIso);
        }
      }
      events.push({
        startMs,
        endMs,
        location: cols[3] || undefined,
        title: cols[4] || undefined,
      });
    } catch {
      warnings.push(`Skipped line ${idx + 1}: invalid date or time.`);
    }
  }

  return { events, warnings };
}

export function parseTeamSchedule(
  rawText: string,
  options: TeamImportOptions,
): ScheduleGenerationResult {
  const zone = validTimezone(options.timezone);
  const text = rawText.trim();
  if (!text) {
    return { occurrences: [], warnings: [], truncated: false };
  }
  const offsetMin = Math.max(0, Math.min(180, options.pickupOffsetMinutes));
  const durationMin = Math.max(5, Math.min(240, options.driveDurationMinutes));

  const isIcs =
    /BEGIN:VCALENDAR/i.test(text) || /BEGIN:VEVENT/i.test(text);
  const parsed = isIcs ? parseIcsEvents(text, zone) : parseCsvEvents(text, zone);
  const sorted = [...parsed.events].sort((a, b) => a.startMs - b.startMs);

  const pickupSummary = options.pickupSummary.trim() || "Pickup";
  const destinationSummary =
    options.destinationSummary.trim() || "Destination";
  const pickup = options.pickup.trim() || pickupSummary;
  const destination = options.destination.trim() || destinationSummary;

  const occurrences: DraftOccurrence[] = [];
  let truncated = false;

  for (let i = 0; i < sorted.length; i += 1) {
    if (occurrences.length >= MAX_SERIES_OCCURRENCES) {
      truncated = true;
      break;
    }
    const ev = sorted[i];
    const startMs = ev.startMs - offsetMin * 60_000;
    const endMs = startMs + durationMin * 60_000;
    const startsAt = new Date(startMs).toISOString();
    const endsAt = new Date(endMs).toISOString();
    const dayKey = dateInZone(new Date(startMs), zone);

    occurrences.push({
      key: `imp-${i}-${dayKey}-${options.direction}`,
      selected: true,
      direction: options.direction,
      startsAt,
      endsAt,
      dateLabel: rideWhen(startsAt, endsAt, zone, zone),
      pickupSummary,
      destinationSummary,
      pickup,
      destination,
      eventTitle: ev.title,
      locationHint: ev.location,
    });

    if (options.includeReturn) {
      if (ev.endMs === undefined) {
        parsed.warnings.push(
          `Skipped return ride${ev.title ? ` for "${ev.title}"` : ""}: event has no end time or duration.`,
        );
      } else {
        if (occurrences.length >= MAX_SERIES_OCCURRENCES) {
          truncated = true;
          break;
        }
        const rStartMs = ev.endMs;
        const rEndMs = rStartMs + durationMin * 60_000;
        const rStarts = new Date(rStartMs).toISOString();
        const rEnds = new Date(rEndMs).toISOString();
        const returnDirection: SeriesDirection =
          options.direction === "outbound" ? "return" : "outbound";
        occurrences.push({
          key: `imp-${i}-${dayKey}-${returnDirection}-ret`,
          selected: true,
          direction: returnDirection,
          startsAt: rStarts,
          endsAt: rEnds,
          dateLabel: rideWhen(rStarts, rEnds, zone, zone),
          pickupSummary: destinationSummary,
          destinationSummary: pickupSummary,
          pickup: destination,
          destination: pickup,
          eventTitle: ev.title ? `${ev.title} (Return)` : undefined,
          locationHint: ev.location,
        });
      }
    }
  }

  return { occurrences, warnings: parsed.warnings, truncated };
}

function invalidSeriesResponse(): never {
  throw new Error("Pool received an unexpected ride series response.");
}

function asRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    invalidSeriesResponse();
  }
  return value as Record<string, unknown>;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value : invalidSeriesResponse();
}

function asUuid(value: unknown): string {
  const text = asText(value);
  return UUID_RE.test(text) ? text : invalidSeriesResponse();
}

function asBool(value: unknown): boolean {
  return typeof value === "boolean" ? value : invalidSeriesResponse();
}

function asInt(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : invalidSeriesResponse();
}

export function parseRideSeriesDetail(value: unknown): RideSeriesDetail {
  const row = asRecord(value);
  const sourceKind = asText(row.source_kind);
  if (sourceKind !== "weekly" && sourceKind !== "import") {
    invalidSeriesResponse();
  }
  if (!Array.isArray(row.rides)) invalidSeriesResponse();
  const rides: RideSeriesRide[] = row.rides.map((item) => {
    const r = asRecord(item);
    const direction = asText(r.direction);
    const offerStatus = asText(r.offer_status);
    if (
      (direction !== "outbound" && direction !== "return") ||
      !["invited", "joined", "declined", "withdrawn"].includes(offerStatus)
    ) {
      invalidSeriesResponse();
    }
    return {
      id: asUuid(r.id),
      direction,
      pickup_summary: asText(r.pickup_summary),
      destination_summary: asText(r.destination_summary),
      starts_at: asText(r.starts_at),
      ends_at: asText(r.ends_at),
      timezone: asText(r.timezone),
      revision: asInt(r.revision),
      cancelled_at: r.cancelled_at == null ? null : asText(r.cancelled_at),
      offer_status: offerStatus as RideSeriesRide["offer_status"],
      started: asBool(r.started),
      completed: asBool(r.completed),
      driver_name: r.driver_name == null ? null : asText(r.driver_name),
    };
  });

  return {
    id: asUuid(row.id),
    title: asText(row.title),
    source_kind: sourceKind,
    circle_id: asUuid(row.circle_id),
    circle_name: asText(row.circle_name),
    timezone: asText(row.timezone),
    created_at: asText(row.created_at),
    family_id: asUuid(row.family_id),
    is_creator: asBool(row.is_creator),
    rides,
  };
}

export function parseCreateSeriesResult(value: unknown): CreateSeriesResult {
  const row = asRecord(value);
  if (!Array.isArray(row.ride_ids)) invalidSeriesResponse();
  return {
    series_id: asUuid(row.series_id),
    ride_ids: row.ride_ids.map(asUuid),
    count: asInt(row.count),
  };
}

export function parseSeriesRespondResult(value: unknown): SeriesRespondResult {
  const row = asRecord(value);
  if (!Array.isArray(row.ride_ids)) invalidSeriesResponse();
  return {
    series_id: asUuid(row.series_id),
    updated_count: asInt(row.updated_count),
    skipped_count: asInt(row.skipped_count),
    ride_ids: row.ride_ids.map(asUuid),
  };
}

export function parseSeriesCancelResult(value: unknown): SeriesCancelResult {
  const row = asRecord(value);
  return {
    series_id: asUuid(row.series_id),
    cancelled_count: asInt(row.cancelled_count),
    skipped_count: asInt(row.skipped_count),
  };
}
