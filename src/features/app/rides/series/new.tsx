import { useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import { newRequestId } from "@/lib/request-id";
import { addDays, dateInZone, deviceTimezone, localDate } from "@/lib/rides";
import {
  generateWeeklyOccurrences,
  MAX_SERIES_OCCURRENCES,
  normalizeSkipDates,
  parseTeamSchedule,
  type SeriesDirection,
} from "@/lib/ride-series";
import { createClient } from "@/lib/supabase/client";
import { membershipAction } from "@/services/membership-actions";
import { useCreateRideSeries } from "@/services/ride-series";
import type { RouteLocations } from "@/services/saved-routes";
import { CommandForm } from "@/ui/command-form";
import * as UI from "@/ui/elements";
import Link from "@/ui/link";
import { createScreen } from "@/ui/remote";
import { colors, spacing } from "@/ui/styles";
import { EmptyState, PageHeading } from "../../presentation";
import { AddChildSheet } from "../../ride-form";
import { RideRouteFields } from "../new/ride-route-fields";

type Named = { id: string; name: string };
type Roster = { family_id: string; family_name: string }[];

const WEEKDAYS = [
  { value: 1, label: "Mon" },
  { value: 2, label: "Tue" },
  { value: 3, label: "Wed" },
  { value: 4, label: "Thu" },
  { value: 5, label: "Fri" },
  { value: 6, label: "Sat" },
  { value: 7, label: "Sun" },
];

function isoWeekday(dateStr: string): number {
  const day = localDate(dateStr).getUTCDay();
  return day === 0 ? 7 : day;
}

async function loadNewSeriesContext() {
  const client = await createClient();
  const [families, circles, memberships] = await Promise.all([
    client.from("families").select("id,name").order("name"),
    client.from("circles").select("id,name").order("name"),
    client.from("circle_families").select("family_id,circle_id"),
  ]);
  if (families.error || circles.error || memberships.error) {
    throw new Error("Pool couldn’t load your circles. Try again.");
  }
  const family: Named | undefined =
    families.data.find((item) =>
      memberships.data.some((m) => m.family_id === item.id),
    ) ?? families.data[0];

  const timezone = deviceTimezone();
  const today = dateInZone(new Date(), timezone);

  if (!family) {
    return { model: { today, timezone } };
  }

  const joined = circles.data.filter((circle) =>
    memberships.data.some(
      (m) => m.family_id === family.id && m.circle_id === circle.id,
    ),
  );
  const [children, ...rosters] = await Promise.all([
    client
      .from("children")
      .select("id,display_name")
      .eq("family_id", family.id)
      .order("display_name"),
    ...joined.map((circle) =>
      client.rpc("circle_roster", { p_circle_id: circle.id }),
    ),
  ]);
  if (children.error || rosters.some((roster) => roster.error)) {
    throw new Error("Pool couldn’t load who can ride. Try again.");
  }
  return {
    model: {
      today,
      timezone,
      family,
      children: children.data,
      circles: joined.map((circle, index) => ({
        ...circle,
        others: (rosters[index].data as Roster).filter(
          (item) => item.family_id !== family.id,
        ),
      })),
    },
  };
}

function CreateCirclePrompt({ familyId }: { familyId: string }) {
  return (
    <UI.Section className="panel">
      <EmptyState title="Start a circle first" icon="users">
        A circle is the group of families you share rides with: a team, a
        class, a street. Name yours, then invite the others.
      </EmptyState>
      <CommandForm
        action={(values) => membershipAction({}, values)}
        fields={{ command: "create-circle", family_id: familyId }}
        label="Create circle"
        after="toast"
      >
        <UI.Label>
          Circle name
          <UI.Field
            name="name"
            required
            maxLength={80}
            placeholder="Lincoln soccer"
          />
        </UI.Label>
      </CommandForm>
    </UI.Section>
  );
}

function SeriesPlanner({
  today,
  timezone,
  family,
  riders,
  circles,
}: {
  today: string;
  timezone: string;
  family: Named;
  riders: { id: string; display_name: string }[];
  circles: (Named & { others: Roster })[];
}) {
  const createSeries = useCreateRideSeries();
  const [seriesId] = useState(newRequestId);
  const occurrenceIds = useRef(new Map<string, string>());

  const [mode, setMode] = useState<"weekly" | "import">("weekly");
  const [circleId, setCircleId] = useState(circles[0].id);
  const circle = circles.find((item) => item.id === circleId) ?? circles[0];

  const [title, setTitle] = useState("Soccer carpool");
  const [startDate, setStartDate] = useState(today);
  const [endDate, setEndDate] = useState(() => addDays(today, 21));
  const [weekdays, setWeekdays] = useState<number[]>(() => [isoWeekday(today)]);
  const [pickupTime, setPickupTime] = useState("16:00");
  const [dropoffTime, setDropoffTime] = useState("16:30");
  const [skipDatesText, setSkipDatesText] = useState("");
  const [includeReturn, setIncludeReturn] = useState(false);
  const [returnPickupTime, setReturnPickupTime] = useState("17:30");
  const [returnDropoffTime, setReturnDropoffTime] = useState("18:00");

  const [rawSchedule, setRawSchedule] = useState("");
  const [pickupOffset, setPickupOffset] = useState("20");
  const [driveDuration, setDriveDuration] = useState("30");

  const [direction, setDirection] = useState<SeriesDirection>("outbound");
  const [locations, setLocations] = useState<RouteLocations>({
    pickup_summary: "",
    destination_summary: "",
    pickup: "",
    destination: "",
  });

  const [selectedChildren, setSelectedChildren] = useState<string[]>(() =>
    riders.length === 1 ? [riders[0].id] : [],
  );
  const [selectedFamilies, setSelectedFamilies] = useState<string[]>(() =>
    circle.others.map((item) => item.family_id),
  );
  const [excludedKeys, setExcludedKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [validationError, setValidationError] = useState("");

  const skipParsed = useMemo(
    () => normalizeSkipDates(skipDatesText),
    [skipDatesText],
  );

  const preview = useMemo(() => {
    if (mode === "weekly") {
      try {
        const result = generateWeeklyOccurrences({
          startDate,
          endDate,
          weekdays,
          pickupTime,
          dropoffTime,
          direction,
          timezone,
          skipDates: skipParsed.dates,
          pickupSummary: locations.pickup_summary,
          destinationSummary: locations.destination_summary,
          pickup: locations.pickup,
          destination: locations.destination,
          includeReturn,
          returnPickupTime,
          returnDropoffTime,
        });
        return { ...result, error: "" };
      } catch (error) {
        return {
          occurrences: [],
          warnings: [],
          truncated: false,
          error: error instanceof Error ? error.message : "Check the dates and times.",
        };
      }
    }

    try {
      const result = parseTeamSchedule(rawSchedule, {
        timezone,
        pickupOffsetMinutes: Number(pickupOffset) || 20,
        driveDurationMinutes: Number(driveDuration) || 30,
        direction,
        pickupSummary: locations.pickup_summary,
        destinationSummary: locations.destination_summary,
        pickup: locations.pickup,
        destination: locations.destination,
        includeReturn,
      });
      return { ...result, error: "" };
    } catch (error) {
      return {
        occurrences: [],
        warnings: [],
        truncated: false,
        error: error instanceof Error ? error.message : "Could not read that schedule.",
      };
    }
  }, [
    mode,
    startDate,
    endDate,
    weekdays,
    pickupTime,
    dropoffTime,
    direction,
    timezone,
    skipParsed.dates,
    locations,
    includeReturn,
    returnPickupTime,
    returnDropoffTime,
    rawSchedule,
    pickupOffset,
    driveDuration,
  ]);

  const activeOccurrences = preview.occurrences.filter(
    (item) => !excludedKeys.has(item.key),
  );

  function toggleWeekday(day: number, checked: boolean) {
    setWeekdays((current) =>
      checked
        ? [...new Set([...current, day])].sort((a, b) => a - b)
        : current.filter((d) => d !== day),
    );
  }

  function handleCircleChange(nextCircleId: string) {
    setCircleId(nextCircleId);
    const nextCircle = circles.find((c) => c.id === nextCircleId) ?? circles[0];
    setSelectedFamilies(nextCircle.others.map((item) => item.family_id));
  }

  async function submitSeries() {
    setValidationError("");
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setValidationError("Add a series name to continue.");
      return;
    }
    if (!locations.pickup_summary.trim() || !locations.destination_summary.trim()) {
      setValidationError("Add From and To place names to continue.");
      return;
    }
    const exactPickup = (locations.pickup || locations.pickup_summary).trim();
    const exactDest = (locations.destination || locations.destination_summary).trim();
    if (exactPickup === exactDest) {
      setValidationError("Pickup and drop-off places must be different.");
      return;
    }
    if (!selectedChildren.length) {
      setValidationError("Choose at least one of your children to ride.");
      return;
    }
    if (!activeOccurrences.length) {
      setValidationError(
        preview.error || "Select at least one ride date to create.",
      );
      return;
    }
    if (activeOccurrences.length > MAX_SERIES_OCCURRENCES) {
      setValidationError(
        `Keep a series to ${MAX_SERIES_OCCURRENCES} rides or fewer.`,
      );
      return;
    }

    const payload = activeOccurrences.map((draft) => {
      let id = occurrenceIds.current.get(draft.key);
      if (!id) {
        id = newRequestId();
        occurrenceIds.current.set(draft.key, id);
      }
      return { id, draft };
    });

    try {
      const created = await createSeries.mutateAsync({
        seriesId,
        familyId: family.id,
        circleId: circle.id,
        title: trimmedTitle,
        sourceKind: mode,
        timezone,
        childIds: selectedChildren,
        invitedFamilyIds: selectedFamilies,
        occurrences: payload,
      });
      router.replace(`/app/rides/series/${created.series_id}` as never);
    } catch {
      // Mutation error renders inline below.
    }
  }

  return (
    <View style={{ gap: spacing.lg }}>
      <UI.Section style={{ gap: spacing.md }}>
        <UI.Heading2 style={{ marginBottom: 0 }}>How do you want to plan?</UI.Heading2>
        <UI.Choice
          name="series_mode"
          aria-label="Schedule mode"
          options={[
            { value: "weekly", label: "Weekly schedule" },
            { value: "import", label: "Import team schedule" },
          ]}
          value={mode}
          onChange={({ target }) => {
            if (target.value === "weekly" || target.value === "import") {
              setMode(target.value);
              setExcludedKeys(new Set());
              setValidationError("");
            }
          }}
        />
        <UI.Label>
          Series name
          <UI.Field
            name="series_title"
            value={title}
            onChange={({ target }) => setTitle(target.value)}
            maxLength={80}
            placeholder="U9 Girls Soccer"
            required
          />
        </UI.Label>
        {circles.length > 1 && (
          <UI.Label>
            Circle
            <UI.Select
              name="series_circle"
              value={circle.id}
              onChange={({ target }) => handleCircleChange(target.value)}
            >
              {circles.map((item) => (
                <UI.Option key={item.id} value={item.id}>
                  {item.name}
                </UI.Option>
              ))}
            </UI.Select>
          </UI.Label>
        )}
      </UI.Section>

      {mode === "weekly" ? (
        <UI.Section style={{ gap: spacing.md }}>
          <UI.Heading2 style={{ marginBottom: 0 }}>Repeating days</UI.Heading2>
          <UI.Fieldset>
            <UI.Legend>Days of the week</UI.Legend>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: spacing.sm }}>
              {WEEKDAYS.map((day) => (
                <UI.Label className="checkbox-label" key={day.value}>
                  <UI.Field
                    type="checkbox"
                    name={`weekday_${day.value}`}
                    checked={weekdays.includes(day.value)}
                    onCheckedChange={(checked) => toggleWeekday(day.value, checked)}
                  />
                  {day.label}
                </UI.Label>
              ))}
            </View>
          </UI.Fieldset>
          <UI.Box className="form-pair">
            <UI.Label>
              Starts on
              <UI.Field
                type="date"
                name="series_start_date"
                value={startDate}
                onChange={({ target }) => setStartDate(target.value)}
              />
            </UI.Label>
            <UI.Label>
              Stops on
              <UI.Field
                type="date"
                name="series_end_date"
                value={endDate}
                onChange={({ target }) => setEndDate(target.value)}
              />
            </UI.Label>
          </UI.Box>
          <UI.Box className="form-pair">
            <UI.Label>
              Pickup time
              <UI.Field
                type="time"
                name="series_pickup_time"
                value={pickupTime}
                onChange={({ target }) => setPickupTime(target.value)}
              />
            </UI.Label>
            <UI.Label>
              Drop-off time
              <UI.Field
                type="time"
                name="series_dropoff_time"
                value={dropoffTime}
                onChange={({ target }) => setDropoffTime(target.value)}
              />
            </UI.Label>
          </UI.Box>
          <UI.Label>
            Skip dates (optional, YYYY-MM-DD)
            <UI.Field
              name="skip_dates"
              value={skipDatesText}
              onChange={({ target }) => setSkipDatesText(target.value)}
              placeholder="2026-11-26, 2026-12-24"
            />
          </UI.Label>
          {skipParsed.invalid.length > 0 && (
            <UI.Small style={{ color: colors.coralInk }}>
              Use YYYY-MM-DD for skip dates (ignored: {skipParsed.invalid.join(", ")}).
            </UI.Small>
          )}
          <UI.Label className="checkbox-label">
            <UI.Field
              type="checkbox"
              name="include_return"
              checked={includeReturn}
              onCheckedChange={setIncludeReturn}
            />
            Also create return rides
          </UI.Label>
          {includeReturn && (
            <UI.Box className="form-pair">
              <UI.Label>
                Return pickup time
                <UI.Field
                  type="time"
                  name="return_pickup_time"
                  value={returnPickupTime}
                  onChange={({ target }) => setReturnPickupTime(target.value)}
                />
              </UI.Label>
              <UI.Label>
                Return drop-off time
                <UI.Field
                  type="time"
                  name="return_dropoff_time"
                  value={returnDropoffTime}
                  onChange={({ target }) => setReturnDropoffTime(target.value)}
                />
              </UI.Label>
            </UI.Box>
          )}
        </UI.Section>
      ) : (
        <UI.Section style={{ gap: spacing.md }}>
          <UI.Heading2 style={{ marginBottom: 0 }}>Team schedule (.ics or CSV)</UI.Heading2>
          <UI.Paragraph style={{ marginVertical: 0 }}>
            Paste the calendar text from TeamSnap, SportsEngine, or GameChanger,
            or paste lines like{" "}
            <UI.Strong>2026-10-03, 09:00, 10:00, Oak Park</UI.Strong>.
          </UI.Paragraph>
          <UI.Label>
            Schedule text
            <UI.Field
              name="schedule_import_text"
              multiline
              numberOfLines={6}
              value={rawSchedule}
              onChange={({ target }) => setRawSchedule(target.value)}
              placeholder={"BEGIN:VCALENDAR\n...\nOR\n2026-10-03, 09:00, 10:00, Oak Park, Game 1"}
            />
          </UI.Label>
          <UI.Box className="form-pair">
            <UI.Label>
              Pickup before event
              <UI.Select
                name="pickup_offset"
                value={pickupOffset}
                onChange={({ target }) => setPickupOffset(target.value)}
              >
                <UI.Option value="15">15 minutes before</UI.Option>
                <UI.Option value="20">20 minutes before</UI.Option>
                <UI.Option value="30">30 minutes before</UI.Option>
                <UI.Option value="45">45 minutes before</UI.Option>
              </UI.Select>
            </UI.Label>
            <UI.Label>
              Ride duration
              <UI.Select
                name="drive_duration"
                value={driveDuration}
                onChange={({ target }) => setDriveDuration(target.value)}
              >
                <UI.Option value="20">20 minutes</UI.Option>
                <UI.Option value="30">30 minutes</UI.Option>
                <UI.Option value="45">45 minutes</UI.Option>
              </UI.Select>
            </UI.Label>
          </UI.Box>
          <UI.Label className="checkbox-label">
            <UI.Field
              type="checkbox"
              name="import_include_return"
              checked={includeReturn}
              onCheckedChange={setIncludeReturn}
            />
            Also create return rides after each event
          </UI.Label>
        </UI.Section>
      )}

      <UI.Form onValues={() => {}}>
        {!includeReturn && (
          <UI.Label>
            Direction
            <UI.Choice
              name="series_direction"
              aria-label="Direction"
              value={direction}
              options={[
                { value: "outbound", label: "Outbound" },
                { value: "return", label: "Return" },
              ]}
              onChange={({ target }) => {
                if (target.value === "outbound" || target.value === "return") {
                  setDirection(target.value);
                }
              }}
            />
          </UI.Label>
        )}
        <RideRouteFields
          familyId={family.id}
          hideDirection
          onLocationsChange={setLocations}
        />
      </UI.Form>

      <UI.Section style={{ gap: spacing.md }}>
        <UI.Heading2 style={{ marginBottom: 0 }}>Who’s riding</UI.Heading2>
        <UI.Fieldset>
          <UI.Legend>Your children</UI.Legend>
          {riders.length ? (
            riders.map((child) => (
              <UI.Label className="checkbox-label" key={child.id}>
                <UI.Field
                  type="checkbox"
                  name="series_child_ids"
                  value={child.id}
                  checked={selectedChildren.includes(child.id)}
                  onCheckedChange={(checked) =>
                    setSelectedChildren((current) =>
                      checked
                        ? [...new Set([...current, child.id])]
                        : current.filter((id) => id !== child.id),
                    )
                  }
                />
                {child.display_name}
              </UI.Label>
            ))
          ) : (
            <UI.Paragraph style={{ marginVertical: 0 }}>
              Add a child to put them on this series.
            </UI.Paragraph>
          )}
        </UI.Fieldset>
        <AddChildSheet
          familyId={family.id}
          onSaved={(id) =>
            setSelectedChildren((current) => [...new Set([...current, id])])
          }
        />
        <UI.Fieldset>
          <UI.Legend>Invite from {circle.name}</UI.Legend>
          {circle.others.length ? (
            circle.others.map((item) => (
              <UI.Label className="checkbox-label" key={item.family_id}>
                <UI.Field
                  type="checkbox"
                  name="series_family_ids"
                  value={item.family_id}
                  checked={selectedFamilies.includes(item.family_id)}
                  onCheckedChange={(checked) =>
                    setSelectedFamilies((current) =>
                      checked
                        ? [...new Set([...current, item.family_id])]
                        : current.filter((id) => id !== item.family_id),
                    )
                  }
                />
                {item.family_name}
              </UI.Label>
            ))
          ) : (
            <UI.Paragraph style={{ marginVertical: 0 }}>
              No other families in this circle yet.{" "}
              <Link href={`/app/circles/${circle.id}`}>Invite a family</Link>
            </UI.Paragraph>
          )}
        </UI.Fieldset>
      </UI.Section>

      <UI.Section style={{ gap: spacing.sm }}>
        <UI.Heading2 style={{ marginBottom: 0 }}>
          Preview ({activeOccurrences.length}{" "}
          {activeOccurrences.length === 1 ? "ride" : "rides"})
        </UI.Heading2>
        {preview.error ? (
          <UI.Small style={{ color: colors.coralInk }}>{preview.error}</UI.Small>
        ) : null}
        {preview.truncated && (
          <UI.Small>
            Showing the first {MAX_SERIES_OCCURRENCES} rides. Split longer
            seasons into two series if needed.
          </UI.Small>
        )}
        {preview.warnings.map((warning, idx) => (
          <UI.Small key={idx} style={{ color: colors.sunInk }}>
            {warning}
          </UI.Small>
        ))}
        {preview.occurrences.length > 0 ? (
          <UI.List>
            {preview.occurrences.map((item) => {
              const checked = !excludedKeys.has(item.key);
              const label = `${item.dateLabel} · ${item.pickupSummary} → ${item.destinationSummary}${item.direction === "return" ? " (Return)" : ""}${item.eventTitle ? ` · ${item.eventTitle}` : ""}`;
              return (
                <UI.ListItem key={item.key}>
                  <UI.Label className="checkbox-label">
                    <UI.Field
                      type="checkbox"
                      name={`occ_${item.key}`}
                      checked={checked}
                      onCheckedChange={(next) => {
                        setExcludedKeys((current) => {
                          const updated = new Set(current);
                          if (next) updated.delete(item.key);
                          else updated.add(item.key);
                          return updated;
                        });
                      }}
                    />
                    {label}
                  </UI.Label>
                </UI.ListItem>
              );
            })}
          </UI.List>
        ) : (
          !preview.error && (
            <UI.Paragraph style={{ marginVertical: 0 }}>
              {mode === "weekly"
                ? "Pick days and a date range above to preview your rides."
                : "Paste a team schedule above to preview rides."}
            </UI.Paragraph>
          )
        )}
        {validationError ? (
          <UI.Paragraph role="alert">{validationError}</UI.Paragraph>
        ) : null}
        {createSeries.isError ? (
          <UI.Paragraph role="alert">{createSeries.error.message}</UI.Paragraph>
        ) : null}
        <UI.Button
          className="primary"
          disabled={createSeries.isPending}
          busy={createSeries.isPending}
          onPress={() => void submitSeries()}
        >
          {createSeries.isPending
            ? "Creating rides…"
            : activeOccurrences.length === 1
              ? "Create 1 ride"
              : `Create ${activeOccurrences.length} rides`}
        </UI.Button>
      </UI.Section>
    </View>
  );
}

const NewRideSeries = createScreen(loadNewSeriesContext, (model) => (
  <UI.Box className="ride-plan">
    <PageHeading
      title="Plan a ride series"
      action={
        <Link className="text-link" href="/app/rides/new">
          Plan one ride →
        </Link>
      }
    >
      Repeat a weekly carpool or import a team schedule.
    </PageHeading>
    {!("family" in model) || !model.family ? (
      <UI.Section className="panel">
        <EmptyState
          title="Set up your family first"
          icon="users"
          href="/app/welcome"
          action="Set up family"
        >
          Rides are planned for the children in your family.
        </EmptyState>
      </UI.Section>
    ) : !model.circles.length ? (
      <CreateCirclePrompt familyId={model.family.id} />
    ) : (
      <SeriesPlanner
        today={model.today}
        timezone={model.timezone}
        family={model.family}
        riders={model.children}
        circles={model.circles}
      />
    )}
  </UI.Box>
));

export default NewRideSeries;
