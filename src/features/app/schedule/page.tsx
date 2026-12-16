import { useState } from "react";
import { Pressable, View, useWindowDimensions } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import * as UI from "@/ui/elements";
import Link from "@/ui/link";
import { Segmented } from "@/ui/segmented";
import { SessionProblem } from "@/ui/session-problem";
import { colors, compactHeight, radius, spacing, styles } from "@/ui/styles";
import { tap } from "@/ui/haptics";
import { createClient } from "@/lib/supabase/client";
import { CALENDAR_SYNC_PATH } from "@/lib/auth/paths";
import {
  dateInZone,
  deviceTimezone,
  type RideOffer,
} from "@/lib/rides";
import type { DriverStatus } from "@/lib/drivers";
import { loadPracticeStatuses, practiceRideFacts, type PracticeStatus } from "@/services/practice-handoffs";
import { rideSummary } from "@/lib/ride-state";
import { useSession } from "@/services/session";
import { PageHeading, EmptyState, Icon } from "../presentation";
import { OpenDrivesSheet } from "../open-drives-sheet";
import { RideList } from "../ride-list";
import {
  MAX_DATE,
  MIN_DATE,
  at,
  inBounds,
  longDay,
  monthDay,
  monthGrid,
  shiftIsoDay,
  shiftMonth,
  validDate,
  visibleDaysRange,
  weekday,
} from "./calendar";
import { Month, type DaySummary } from "./month";
import { PeriodNavigation } from "./period-navigation";

const pageSize = 1000;
const emptyDayIndex = new Map<string, DaySummary>();

async function loadPeriodRides(
  range: { from: string; until: string },
  mode: "week" | "month",
) {
  const loadError =
    mode === "month"
      ? "Pool couldn’t load this month. Try again."
      : "Pool couldn’t load this week. Try again.";
  const client = await createClient();
  const offers: RideOffer[] = [];
  // One ride can have several family offers. Include family_id to keep page
  // boundaries stable when the ride ID and start time tie.
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await client
      .rpc("ride_offers", { p_from: range.from, p_until: range.until })
      .order("starts_at")
      .order("id")
      .order("family_id")
      .range(offset, offset + pageSize - 1);
    if (error) throw new Error(loadError);
    offers.push(...data);
    if (data.length < pageSize) break;
  }
  const rideIds = [...new Set(offers.map((ride) => ride.id))];
  const statuses: DriverStatus[] = [];
  for (let offset = 0; offset < rideIds.length; offset += pageSize) {
    const res = await client.rpc("driver_statuses", {
      p_ride_ids: rideIds.slice(offset, offset + pageSize),
    });
    if (res.error) throw new Error(loadError);
    statuses.push(...res.data);
  }
  const [practice, trips] = await Promise.all([
    loadPracticeStatuses(rideIds),
    Promise.all(Array.from({ length: Math.ceil(rideIds.length / 100) }, (_, batch) =>
      client.from("ride_trips").select("ride_id,completed_at").in("ride_id", rideIds.slice(batch * 100, batch * 100 + 100)))),
  ]);
  if (trips.some((result) => result.error)) throw new Error(loadError);
  return { offers, statuses, practice, trips: trips.flatMap((result) => result.data ?? []) };
}

function buildDayIndex(
  offers: RideOffer[],
  statuses: DriverStatus[],
  practice: PracticeStatus[],
  trips: { ride_id: string; completed_at: string | null }[],
  zone: string,
) {
  const statusByRide = new Map(statuses.map((item) => [item.ride_id, item]));
  const index = new Map<string, DaySummary>();
  const tripByRide = new Map(trips.map((trip) => [trip.ride_id, trip]));
  const now = Date.now();
  const marked = new Set<string>();
  for (const ride of offers) {
    const day = dateInZone(new Date(ride.starts_at), zone);
    let entry = index.get(day);
    if (!entry) {
      entry = { allRides: [], activeRides: [] };
      index.set(day, entry);
    }
    entry.allRides.push(ride);
    if (ride.cancelled_at || ride.status === "declined") continue;
    const trip = tripByRide.get(ride.id);
    const summary = rideSummary({
      familyStatus: ride.status,
      status: statusByRide.get(ride.id),
      ...practiceRideFacts(practice.filter((item) => item.ride_id === ride.id)),
      started: !!trip,
      completed: !!trip?.completed_at,
      ended: Date.parse(ride.ends_at) <= now,
    });
    if (!marked.has(ride.id)) {
      entry.activeRides.push({ ride, summary });
      marked.add(ride.id);
    }
    if (
      summary.tone === "act" ||
      summary.tone === "open" ||
      summary.tone === "waiting"
    ) {
      entry.mark = "attention";
    } else if (!entry.mark) {
      entry.mark = "settled";
    }
  }
  return index;
}

function Week({
  first,
  today,
  selected,
  days,
  dayIndex,
  dataReady,
}: {
  first: string;
  today: string;
  selected: string;
  days: string[];
  dayIndex: Map<string, DaySummary>;
  dataReady: boolean;
}) {
  const { width } = useWindowDimensions();
  // Seven 44px days and their gaps need 332px. On a narrower phone the strip
  // runs to the screen edges (the shell's 16px inset) with hairline gaps, so
  // every day stays a full-size target on one row.
  const tight = width < 332 + 2 * spacing.lg;
  // A strip opened from a link to some other week stays on that week while the
  // person picks days in it, so the week it starts on goes into the URL too.
  const select = (date: string) =>
    router.setParams(
      first === today
        ? { view: undefined, from: undefined, date }
        : { view: undefined, from: first, date },
    );
  const move = (start: string) =>
    router.setParams({ view: undefined, from: start, date: start });
  const prevWeek = shiftIsoDay(first, -7);
  const nextWeek = shiftIsoDay(first, 7);
  const canPrev = prevWeek >= MIN_DATE;
  const canNext = nextWeek <= MAX_DATE;

  return (
    <>
      <PeriodNavigation
        unit="week"
        title={`${monthDay.format(at(first))} – ${monthDay.format(at(days[6]))}`}
        onPrevious={canPrev ? () => move(prevWeek) : undefined}
        onNext={canNext ? () => move(nextWeek) : undefined}
        onToday={first !== today ? () => router.replace("/app/schedule") : undefined}
      />
      <View
        role="tablist"
        accessibilityLabel="Days this week"
        style={{
          flexDirection: "row",
          gap: tight ? 2 : spacing.xs,
          marginHorizontal: tight ? -spacing.lg : 0,
        }}
      >
        {days.map((date) => {
          const isSelected = date === selected;
          const isToday = date === today;
          const enabled = inBounds(date);
          const mark = dataReady ? dayIndex.get(date)?.mark : undefined;
          const name = longDay.format(at(date));
          const summaryLabel = !enabled
            ? ", unavailable"
            : !dataReady
              ? ", loading rides"
              : mark === "attention"
                ? ", needs attention"
                : mark
                  ? ", rides covered"
                  : ", no rides";
          return (
            <Pressable
              key={date}
              role="tab"
              aria-selected={isSelected}
              accessibilityState={{ selected: isSelected, disabled: !enabled }}
              disabled={!enabled}
              accessibilityLabel={`${name}${isToday ? ", today" : ""}${summaryLabel}`}
              onPress={() => {
                if (!enabled || isSelected) return;
                tap();
                select(date);
              }}
              style={({ pressed }) => [
                {
                  flex: 1,
                  minHeight: 68,
                  paddingVertical: spacing.sm,
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 2,
                  borderRadius: radius.md,
                  borderWidth: 1.5,
                  borderColor: isSelected
                    ? colors.sky
                    : isToday
                      ? colors.blue
                      : "transparent",
                  backgroundColor: isSelected ? colors.sky : colors.surface,
                },
                !enabled ? styles.disabled : undefined,
                pressed ? styles.pressed : undefined,
              ]}
            >
              <UI.Inline
                style={{
                  fontSize: 12,
                  lineHeight: 16,
                  fontWeight: "600",
                  color: isSelected ? colors.ink : colors.muted,
                }}
              >
                {name.slice(0, 3)}
              </UI.Inline>
              <UI.Strong style={{ fontSize: 18, lineHeight: 24 }}>
                {Number(date.slice(-2))}
              </UI.Strong>
              <View
                aria-hidden
                style={{
                  width: 6,
                  height: 6,
                  borderRadius: radius.full,
                  backgroundColor: !mark
                    ? "transparent"
                    : mark === "attention"
                      ? isSelected
                        ? colors.sunInk
                        : colors.sun
                      : isSelected
                        ? colors.blue
                        : colors.sky,
                }}
              />
            </Pressable>
          );
        })}
      </View>
    </>
  );
}

function SelectedDayPanel({
  mode,
  today,
  selected,
  inVisibleRange,
  dayRides,
  statuses,
  dataReady,
  error,
  onRetry,
}: {
  mode: "week" | "month";
  today: string;
  selected: string;
  inVisibleRange: boolean;
  dayRides: RideOffer[];
  statuses: DriverStatus[];
  dataReady: boolean;
  error: Error | null;
  onRetry: () => void;
}) {
  const rideIds = new Set(dayRides.map((ride) => ride.id));
  const count = rideIds.size;
  const planHref = `/app/rides/new?date=${selected}`;

  return (
    <View
      role={mode === "week" ? "tabpanel" : "region"}
      accessibilityLabel={longDay.format(at(selected))}
      style={{ marginTop: spacing.xl }}
    >
      <View style={[styles.row, { minHeight: compactHeight }]}>
        <UI.Box aria-live="polite" style={{ flex: 1 }}>
          <UI.Heading2 style={{ marginBottom: 0 }}>
            {selected === today ? "Today" : longDay.format(at(selected))}
          </UI.Heading2>
          {dataReady && inVisibleRange && count > 0 && (
            <UI.Small style={{ color: colors.muted }}>
              {count} {count === 1 ? "ride" : "rides"}
            </UI.Small>
          )}
        </UI.Box>
        {dataReady && inVisibleRange && count > 0 && selected >= today && (
          <Link className="button secondary" href={planHref}>
            <Icon name="plus" size={16} />
            Plan a ride
          </Link>
        )}
      </View>
      {error && !dataReady ? (
        <UI.Box style={{ marginTop: spacing.sm }}>
          <UI.Paragraph role="alert">{error.message}</UI.Paragraph>
          <UI.Button onPress={onRetry}>Try again</UI.Button>
        </UI.Box>
      ) : !dataReady ? (
        <UI.Loading />
      ) : !inVisibleRange ? (
        <UI.Section className="panel">
          <UI.Paragraph style={{ marginVertical: 0 }}>
            Choose a day in this month to see its rides.
          </UI.Paragraph>
        </UI.Section>
      ) : count ? (
        <RideList
          key={selected}
          offers={dayRides}
          statuses={statuses.filter((status) => rideIds.has(status.ride_id))}
          showDate={false}
        />
      ) : (
        <UI.Section className="panel">
          <EmptyState
            icon="calendar"
            title={`Nothing on ${selected === today ? "today" : weekday.format(at(selected))}`}
            href={selected >= today ? planHref : undefined}
            action="Plan a ride"
          >
            {selected >= today
              ? "Plan a ride for this day, or pick another day above."
              : "No rides happened on this day."}
          </EmptyState>
        </UI.Section>
      )}
    </View>
  );
}

export default function Schedule() {
  const { width } = useWindowDimensions();
  const { user, ready, error: sessionError } = useSession();
  const params = useLocalSearchParams<{
    from?: string;
    date?: string;
    view?: string;
  }>();

  const zone = deviceTimezone();
  const today = dateInZone(new Date(), zone);
  const mode: "week" | "month" = params.view === "month" ? "month" : "week";
  const asked = validDate(params.date);
  const fromParam = validDate(params.from);

  // Week state preserves #42 day selection and #24 week navigation.
  let weekFirst = fromParam ?? today;
  if (asked && (asked < weekFirst || asked > shiftIsoDay(weekFirst, 6))) {
    weekFirst = asked;
  }
  const weekDays = Array.from({ length: 7 }, (_, index) =>
    shiftIsoDay(weekFirst, index),
  );
  const weekSelected =
    asked && weekDays.includes(asked)
      ? asked
      : weekDays.includes(today)
        ? today
        : weekFirst;

  // Month state derives visible month from selected date unless keyboard
  // browsing temporarily previews another month before activation.
  const monthSelected = asked ?? fromParam ?? today;
  const browseKey = `${mode}:${monthSelected}`;
  const [browsed, setBrowsed] = useState<{ key: string; month: string } | null>(
    null,
  );
  const visibleMonth =
    browsed?.key === browseKey ? browsed.month : monthSelected.slice(0, 7);
  const grid = monthGrid(visibleMonth);

  const selected = mode === "month" ? monthSelected : weekSelected;
  const periodStart = mode === "month" ? grid.start : weekFirst;
  const periodCount = mode === "month" ? grid.cells.length : 7;
  const gridStart = mode === "month" ? grid.start : weekDays[0];
  const gridEnd = mode === "month" ? grid.end : weekDays[6];
  const schedule = useQuery({
    queryKey: [
      "account",
      user?.id ?? "public",
      "/app/schedule",
      mode,
      periodStart,
      periodCount,
      zone,
    ],
    queryFn: async () => {
      const range = visibleDaysRange(periodStart, periodCount, zone);
      const { offers, statuses, practice, trips } = await loadPeriodRides(range, mode);
      return {
        offers,
        dayIndex: buildDayIndex(offers, statuses, practice, trips, zone),
        statuses,
      };
    },
    enabled: ready && !sessionError,
    retry: false,
  });

  const dataReady = Boolean(schedule.data);
  const dayIndex = schedule.data?.dayIndex ?? emptyDayIndex;

  if (sessionError) return <SessionProblem />;

  const hasExplicitDate = Boolean(asked) || selected !== today;
  const switchMode = (nextMode: string) => {
    setBrowsed(null);
    if (nextMode === "month") {
      router.setParams({
        view: "month",
        from: undefined,
        date: hasExplicitDate ? selected : undefined,
      });
    } else {
      router.setParams({
        view: undefined,
        from: undefined,
        date: hasExplicitDate ? selected : undefined,
      });
    }
  };

  const selectMonthDate = (date: string) => {
    setBrowsed(null);
    router.setParams({ view: "month", from: undefined, date });
  };

  const moveMonth = (deltaMonths: number) => {
    setBrowsed(null);
    const targetMonth = shiftMonth(visibleMonth, deltaMonths);
    const targetDate =
      targetMonth === today.slice(0, 7) ? today : `${targetMonth}-01`;
    router.setParams({ view: "month", from: undefined, date: targetDate });
  };

  const goMonthToday = () => {
    setBrowsed(null);
    router.replace("/app/schedule?view=month");
  };

  const inVisibleRange = selected >= gridStart && selected <= gridEnd;
  const dayRides = dayIndex.get(selected)?.allRides ?? [];

  return (
    <>
      <PageHeading
        title="Schedule"
        action={
          <View
            style={[
              styles.actionRow,
              width <= 650 ? { alignSelf: "stretch" } : undefined,
            ]}
          >
            <OpenDrivesSheet offers={schedule.data?.offers ?? []} />
            <View
              style={width <= 650 ? { flex: 1, minWidth: 160 } : { minWidth: 184 }}
            >
              <Segmented
                label="Schedule view"
                options={[
                  { value: "week", label: "Week" },
                  { value: "month", label: "Month" },
                ]}
                value={mode}
                onChange={switchMode}
              />
            </View>
          </View>
        }
      >
        <Link className="text-link" href={CALENDAR_SYNC_PATH}>
          Calendar sync →
        </Link>
      </PageHeading>
      <View style={{ marginBottom: spacing.sm }}>
        <Link className="text-link" href="/app/rides/series/new">
          Repeating series or schedule import →
        </Link>
      </View>
      {schedule.error && schedule.data && (
        <UI.Box>
          <UI.Paragraph role="alert">
            Pool can’t refresh right now, so this may be out of date. Anything
            you typed is still here.
          </UI.Paragraph>
          <UI.Button onPress={() => void schedule.refetch()}>Try again</UI.Button>
        </UI.Box>
      )}
      {mode === "month" ? (
        <Month
          visibleMonth={visibleMonth}
          today={today}
          selected={selected}
          zone={zone}
          grid={grid}
          dayIndex={dayIndex}
          dataReady={dataReady}
          onSelect={selectMonthDate}
          onMoveMonth={moveMonth}
          onToday={goMonthToday}
          onBrowseMonth={(month) => setBrowsed({ key: browseKey, month })}
        />
      ) : (
        <Week
          first={weekFirst}
          today={today}
          selected={selected}
          days={weekDays}
          dayIndex={dayIndex}
          dataReady={dataReady}
        />
      )}
      <SelectedDayPanel
        mode={mode}
        today={today}
        selected={selected}
        inVisibleRange={inVisibleRange}
        dayRides={dayRides}
        statuses={schedule.data?.statuses ?? []}
        dataReady={dataReady}
        error={schedule.error}
        onRetry={() => void schedule.refetch()}
      />
    </>
  );
}
