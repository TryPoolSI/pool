import { useEffect, useId, useRef, useState } from "react";
import {
  Platform,
  Pressable,
  Text,
  View,
  useWindowDimensions,
  type PressableProps,
} from "react-native";
import * as UI from "@/ui/elements";
import { tap } from "@/ui/haptics";
import { colors, compactHeight, radius, spacing, styles } from "@/ui/styles";
import { rideClock, type RideOffer } from "@/lib/rides";
import type { RideSummary, RideTone } from "@/lib/ride-state";
import { PeriodNavigation } from "./period-navigation";
import {
  MAX_MONTH,
  MIN_MONTH,
  WEEKDAYS,
  at,
  fullDay,
  inBounds,
  monthYear,
  shiftByMonthsClamped,
  shiftIsoDay,
  type MonthCell,
} from "./calendar";

export type DayRideItem = {
  ride: RideOffer;
  summary: RideSummary;
};

export type DaySummary = {
  allRides: RideOffer[];
  activeRides: DayRideItem[];
  mark?: "attention" | "settled";
};

type WebKeyEvent = {
  key: string;
  shiftKey?: boolean;
  preventDefault: () => void;
  stopPropagation?: () => void;
};

const chipTokens: Record<
  RideTone,
  { bg: string; text: string; border?: string }
> = {
  act: { bg: colors.sun, text: colors.ink },
  open: { bg: colors.surface, text: colors.sunInk, border: colors.sun },
  waiting: { bg: colors.tint, text: colors.muted },
  set: { bg: colors.skyWash, text: colors.blue },
  neutral: { bg: colors.tint, text: colors.muted },
};

function dotStyle(tone: RideTone, isSelected: boolean, size: number) {
  const base = {
    width: size,
    height: size,
    borderRadius: radius.full,
  };
  if (tone === "open") {
    return {
      ...base,
      backgroundColor: isSelected ? colors.sky : colors.surface,
      borderWidth: 1.5,
      borderColor: isSelected ? colors.sunInk : colors.sun,
    };
  }
  if (tone === "act") {
    return {
      ...base,
      backgroundColor: isSelected ? colors.sunInk : colors.sun,
    };
  }
  if (tone === "waiting") {
    return {
      ...base,
      backgroundColor: isSelected ? colors.ink : colors.outline,
    };
  }
  return {
    ...base,
    backgroundColor: isSelected ? colors.blue : colors.sky,
  };
}

function webGridCellProps({
  isToday,
  tabIndex,
  onKeyDown,
}: {
  isToday: boolean;
  tabIndex: 0 | -1;
  onKeyDown: (event: WebKeyEvent) => void;
}): Partial<PressableProps> {
  if (Platform.OS !== "web") {
    return { accessibilityRole: "button" };
  }
  return {
    role: "gridcell",
    tabIndex,
    "aria-current": isToday ? "date" : undefined,
    onKeyDown,
  } as unknown as Partial<PressableProps>;
}

export function Month({
  visibleMonth,
  today,
  selected,
  zone,
  grid,
  dayIndex,
  dataReady,
  onSelect,
  onMoveMonth,
  onToday,
  onBrowseMonth,
}: {
  visibleMonth: string;
  today: string;
  selected: string;
  zone: string;
  grid: { weeks: MonthCell[][]; cells: MonthCell[]; start: string; end: string };
  dayIndex: Map<string, DaySummary>;
  dataReady: boolean;
  onSelect: (date: string) => void;
  onMoveMonth: (deltaMonths: number) => void;
  onToday: () => void;
  onBrowseMonth: (month: string) => void;
}) {
  const { width } = useWindowDimensions();
  const tight = width < 332 + 2 * spacing.lg;
  const wideCells = width >= 900;
  const gap = tight ? 2 : spacing.xs;

  const gridId = useId();
  const [focusRequest, setFocusRequest] = useState<{
    date: string;
    selection: string;
  } | null>(null);
  const handledFocusRequest = useRef<typeof focusRequest>(null);
  const focusedDate = focusRequest?.selection === selected ? focusRequest.date : selected;

  useEffect(() => {
    if (
      Platform.OS !== "web" ||
      focusRequest?.selection !== selected ||
      focusRequest === handledFocusRequest.current
    ) return;
    const node = document.getElementById(`${gridId}-${focusRequest.date}`);
    if (node) {
      handledFocusRequest.current = focusRequest;
      node.focus();
    }
  }, [focusRequest, gridId, selected, visibleMonth]);

  const activeFocusDate = grid.cells.some(
    (cell) => cell.date === focusedDate && cell.inBounds,
  )
    ? focusedDate
    : grid.cells.some((cell) => cell.date === selected && cell.inBounds)
      ? selected
      : grid.cells.find((cell) => cell.inMonth && cell.inBounds)?.date ??
        grid.cells.find((cell) => cell.inBounds)?.date;

  const monthLabel = monthYear.format(at(`${visibleMonth}-01`));
  const todayMonth = today.slice(0, 7);
  const canPrev = visibleMonth > MIN_MONTH;
  const canNext = visibleMonth < MAX_MONTH;

  const activate = (date: string) => {
    if (!inBounds(date)) return;
    setFocusRequest({ date, selection: date });
    if (date !== selected || date.slice(0, 7) !== visibleMonth) {
      tap();
      onSelect(date);
    }
  };

  const moveMonth = (delta: number) => {
    setFocusRequest(null);
    onMoveMonth(delta);
  };

  const goToToday = () => {
    setFocusRequest(null);
    onToday();
  };

  const handleKeyDown = (date: string, event: WebKeyEvent) => {
    const dow = at(date).getUTCDay();
    let target: string | undefined;
    switch (event.key) {
      case "ArrowRight":
        target = shiftIsoDay(date, 1);
        break;
      case "ArrowLeft":
        target = shiftIsoDay(date, -1);
        break;
      case "ArrowDown":
        target = shiftIsoDay(date, 7);
        break;
      case "ArrowUp":
        target = shiftIsoDay(date, -7);
        break;
      case "Home":
        target = shiftIsoDay(date, -dow);
        break;
      case "End":
        target = shiftIsoDay(date, 6 - dow);
        break;
      case "PageUp":
        target = shiftByMonthsClamped(date, event.shiftKey ? -12 : -1);
        break;
      case "PageDown":
        target = shiftByMonthsClamped(date, event.shiftKey ? 12 : 1);
        break;
      case " ":
      case "Spacebar":
      case "Enter":
        event.preventDefault();
        event.stopPropagation?.();
        activate(date);
        return;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation?.();
    if (!target || !inBounds(target)) return;
    setFocusRequest({ date: target, selection: selected });
    if (event.key === "PageUp" || event.key === "PageDown") {
      const targetMonth = target.slice(0, 7);
      if (targetMonth !== visibleMonth) onBrowseMonth(targetMonth);
    } else if (target < grid.start || target > grid.end) {
      onBrowseMonth(target.slice(0, 7));
    }
  };

  return (
    <>
      <PeriodNavigation
        unit="month"
        title={monthLabel}
        onPrevious={canPrev ? () => moveMonth(-1) : undefined}
        onNext={canNext ? () => moveMonth(1) : undefined}
        onToday={visibleMonth !== todayMonth || selected !== today ? goToToday : undefined}
      />
      <View
        role="grid"
        accessibilityLabel={`${monthLabel} calendar`}
        style={{
          gap,
          marginHorizontal: tight ? -spacing.lg : 0,
        }}
      >
        <View role="row" style={{ flexDirection: "row", gap }}>
          {WEEKDAYS.map(([short, long]) => (
            <View
              key={short}
              role="columnheader"
              accessibilityLabel={long}
              style={{
                flex: 1,
                minWidth: 0,
                alignItems: "center",
                paddingVertical: spacing.xs,
              }}
            >
              <UI.Small
                style={{
                  fontSize: 12,
                  lineHeight: 16,
                  fontWeight: "600",
                  color: colors.muted,
                }}
              >
                {short}
              </UI.Small>
            </View>
          ))}
        </View>

        {grid.weeks.map((week) => (
          <View
            key={week[0].date}
            role="row"
            style={{ flexDirection: "row", gap }}
          >
            {week.map((cell) => {
              const isSelected = cell.date === selected;
              const isToday = cell.date === today;
              const isOutside = !cell.inMonth;
              const entry = dayIndex.get(cell.date);
              const activeRides = entry?.activeRides ?? [];
              const hasAttention = entry?.mark === "attention";
              const dayNumber = Number(cell.date.slice(-2));
              const labelParts = [fullDay.format(at(cell.date))];
              if (isToday) labelParts.push("today");
              if (isOutside) labelParts.push("outside current month");
              if (!cell.inBounds) {
                labelParts.push("unavailable");
              } else if (!dataReady) {
                labelParts.push("loading rides");
              } else if (activeRides.length === 0) {
                labelParts.push(entry?.allRides.length ? "no active rides" : "no rides");
              } else {
                labelParts.push(
                  `${activeRides.length} ${activeRides.length === 1 ? "ride" : "rides"}`,
                );
                labelParts.push(
                  hasAttention ? "needs attention" : "rides covered",
                );
              }
              const isTabStop = cell.date === activeFocusDate;

              return (
                <Pressable
                  key={cell.date}
                  nativeID={`${gridId}-${cell.date}`}
                  {...webGridCellProps({
                    isToday,
                    tabIndex: isTabStop ? 0 : -1,
                    onKeyDown: (event) => handleKeyDown(cell.date, event),
                  })}
                  disabled={!cell.inBounds}
                  aria-selected={isSelected}
                  accessibilityState={{
                    selected: isSelected,
                    disabled: !cell.inBounds,
                  }}
                  accessibilityLabel={labelParts.join(", ")}
                  onPress={(event) => {
                    // Enter activation is handled in onKeyDown so keyup does not double-fire.
                    if ((event as unknown as { type?: string })?.type === "keyup")
                      return;
                    activate(cell.date);
                  }}
                  style={({ pressed }) => [
                    {
                      flex: 1,
                      minWidth: 0,
                      minHeight: wideCells
                        ? 88
                        : tight
                          ? compactHeight
                          : 52,
                      paddingVertical: wideCells ? 6 : tight ? 4 : 6,
                      paddingHorizontal: wideCells ? 6 : tight ? 2 : 4,
                      alignItems: wideCells ? "stretch" : "center",
                      justifyContent: wideCells ? "flex-start" : "center",
                      gap: wideCells ? 3 : 2,
                      borderRadius: radius.md,
                      borderWidth: 1.5,
                      borderColor: isSelected
                        ? isToday
                          ? colors.blue
                          : colors.sky
                        : isToday
                          ? colors.blue
                          : colors.line,
                      backgroundColor: isSelected
                        ? colors.sky
                        : isOutside
                          ? colors.canvas
                          : colors.surface,
                    },
                    !cell.inBounds ? styles.disabled : undefined,
                    pressed ? styles.pressed : undefined,
                  ]}
                >
                  <Text
                    numberOfLines={1}
                    style={[
                      styles.text,
                      {
                        fontSize: wideCells ? 14 : 15,
                        lineHeight: 20,
                        fontWeight:
                          isSelected || isToday
                            ? "700"
                            : isOutside
                              ? "500"
                              : "600",
                        color: isSelected
                          ? colors.ink
                          : isToday
                            ? colors.blue
                            : isOutside
                              ? colors.muted
                              : colors.ink,
                        alignSelf: wideCells ? "flex-start" : "center",
                      },
                    ]}
                  >
                    {dayNumber}
                  </Text>

                  {wideCells ? (
                    dataReady && activeRides.length > 0 ? (
                      <View aria-hidden style={{ gap: 2, minWidth: 0 }}>
                        {activeRides.slice(0, 2).map(({ ride, summary }) => {
                          const token = chipTokens[summary.tone];
                          return (
                            <View
                              key={ride.id}
                              style={{
                                backgroundColor: token.bg,
                                borderRadius: radius.sm,
                                paddingHorizontal: 5,
                                paddingVertical: 2,
                                minWidth: 0,
                                borderWidth: token.border ? 1 : 0,
                                borderColor: token.border
                                  ? isSelected
                                    ? colors.sunInk
                                    : token.border
                                  : undefined,
                              }}
                            >
                              <Text
                                numberOfLines={1}
                                style={[
                                  styles.text,
                                  {
                                    fontSize: 12,
                                    lineHeight: 16,
                                    fontWeight: "600",
                                    color: token.text,
                                  },
                                ]}
                              >
                                {`${rideClock(ride.starts_at, zone, zone)} ${ride.pickup_summary}`}
                              </Text>
                            </View>
                          );
                        })}
                        {activeRides.length > 2 && (
                          <Text
                            numberOfLines={1}
                            style={[
                              styles.text,
                              {
                                fontSize: 12,
                                lineHeight: 16,
                                fontWeight: "600",
                                color: isSelected ? colors.ink : colors.muted,
                              },
                            ]}
                          >
                            {`+${activeRides.length - 2} more`}
                          </Text>
                        )}
                      </View>
                    ) : null
                  ) : (
                    <View
                      aria-hidden
                      style={{
                        minHeight: 16,
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "center",
                        gap: 2,
                      }}
                    >
                      {dataReady && activeRides.length > 0 && (
                        <>
                          {activeRides
                            .slice(0, activeRides.length > 3 ? 2 : 3)
                            .map(({ ride, summary }) => (
                              <View
                                key={ride.id}
                                style={dotStyle(
                                  summary.tone,
                                  isSelected,
                                  activeRides.length > 3 ? 5 : 6,
                                )}
                              />
                            ))}
                          {activeRides.length > 3 && (
                            <Text
                              numberOfLines={1}
                              style={[
                                styles.text,
                                {
                                  fontSize: 12,
                                  lineHeight: 16,
                                  fontWeight: "700",
                                  color: isSelected
                                    ? colors.ink
                                    : colors.muted,
                                },
                              ]}
                            >
                              {`+${activeRides.length - 2}`}
                            </Text>
                          )}
                        </>
                      )}
                    </View>
                  )}
                </Pressable>
              );
            })}
          </View>
        ))}
      </View>
    </>
  );
}
