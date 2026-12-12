import { useMemo, useState } from "react";
import * as UI from "@/ui/elements";
import { ActionDialog } from "./presentation";
import { CommandForm } from "@/ui/command-form";
import { rideAction } from "@/services/ride-actions";
import { seatRequirements } from "@/services/family-children";
import { newRequestId } from "@/lib/request-id";
import { isRepeatedLocalTime, type RideState } from "@/lib/rides";
import { spacing } from "@/ui/styles";

export function RideForm({
  command,
  fields = {},
  label,
  children,
  onResult,
  tone,
  after,
  reuseUserId,
  reviewRequired,
}: {
  command: string;
  fields?: Record<string, string>;
  label: string;
  children?: React.ReactNode;
  onResult?: (result: RideState) => void;
  tone?: "danger" | "quiet";
  after?: "open" | "close" | "toast" | "inline";
  reuseUserId?: string;
  reviewRequired?: boolean;
}) {
  return (
    <CommandForm
      action={(values) =>
        reuseUserId ? rideAction({}, values, reuseUserId) : rideAction({}, values)
      }
      fields={{ command, ...fields }}
      label={label}
      creates={command === "createRide"}
      onResult={onResult}
      tone={tone}
      after={after}
      submitState={reviewRequired ? "disabled" : undefined}
    >
      {children}
    </CommandForm>
  );
}

// The family's own children as tappable rows. The ordinary planner uses
// selectOnly for defaults. Reuse drafts manage selection through onSelectedChange.
export function ChildChoices({
  children,
  selected = [],
  selectOnly = false,
  onSelectedChange,
}: {
  children: { id: string; display_name: string }[];
  selected?: string[];
  selectOnly?: boolean;
  onSelectedChange?: (id: string, checked: boolean) => void;
}) {
  // The children present when the form first rendered.
  const [initial] = useState(() => new Set(children.map((child) => child.id)));
  return (
    <UI.Fieldset>
      <UI.Legend>Your children</UI.Legend>
      {children.length ? (
        children.map((child) => (
          <UI.Label className="checkbox-label" key={child.id}>
            <UI.Field
              type="checkbox"
              name="child_ids"
              value={child.id}
              checked={
                onSelectedChange ? selected.includes(child.id) : undefined
              }
              onCheckedChange={
                onSelectedChange && ((checked) => onSelectedChange(child.id, checked))
              }
              defaultChecked={
                selected.includes(child.id) ||
                (selectOnly &&
                  (children.length === 1 || !initial.has(child.id)))
              }
            />
            {child.display_name}
          </UI.Label>
        ))
      ) : (
        <UI.Paragraph style={{ marginVertical: 0 }}>
          Add a child to put them on this ride.
        </UI.Paragraph>
      )}
    </UI.Fieldset>
  );
}

// Adds a child without leaving the task at hand. The list behind the sheet
// refreshes and the sheet closes itself.
export function AddChildSheet({
  familyId,
  onSaved,
}: {
  familyId: string;
  onSaved?: (id: string) => void;
}) {
  // A fresh request id per saved child, so the sheet can be used again.
  const [attempt, setAttempt] = useState(0);
  return (
    <ActionDialog
      title="Add a child"
      tone="quiet"
      triggerStyle={{ paddingHorizontal: 0, alignSelf: "flex-start" }}
    >
      <AddChildForm
        key={attempt}
        familyId={familyId}
        onSaved={(id) => {
          setAttempt((count) => count + 1);
          onSaved?.(id);
        }}
      />
    </ActionDialog>
  );
}
function AddChildForm({
  familyId,
  onSaved,
}: {
  familyId: string;
  onSaved: (id: string) => void;
}) {
  const [id] = useState(newRequestId);
  return (
    <RideForm
      command="saveOwnChild"
      fields={{ child_id: id, family_id: familyId, revision: "0" }}
      label="Add child"
      onResult={(result) => {
        if (!result.error) onSaved(id.toLowerCase());
      }}
    >
      <UI.Label>
        Name
        <UI.Field
          name="display_name"
          required
          maxLength={80}
          autoComplete="off"
        />
      </UI.Label>
      <SeatField />
    </RideForm>
  );
}

export function SeatField({ value = "standard" }: { value?: string }) {
  return (
    <UI.Label>
      Seat
      <UI.Choice
        name="seat_requirement"
        defaultValue={value}
        options={Object.entries(seatRequirements).map(([seat, label]) => ({
          value: seat,
          label,
        }))}
      />
    </UI.Label>
  );
}

function later(time: string, minutes: number) {
  const [hours, mins] = time.split(":").map(Number);
  if (!Number.isFinite(hours) || !Number.isFinite(mins)) return "";
  const total = Math.min(hours * 60 + mins + minutes, 23 * 60 + 55);
  return `${String(Math.floor(total / 60)).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

type Occurrence = "" | "earlier" | "later";

const occurrenceOptions = [
  { value: "earlier", label: "Earlier hour" },
  { value: "later", label: "Later hour" },
] satisfies { value: Exclude<Occurrence, "">; label: string }[];

function occurrenceValue(value: string): Occurrence {
  return occurrenceOptions.find((option) => option.value === value)?.value ?? "";
}

type InitialClock = {
  date: string;
  time: string;
  occurrence?: Exclude<Occurrence, "">;
};

// A blank planner suggests a half-hour ride until drop-off is edited. Seeded
// drafts already have both clock times and may span two local calendar dates.
export function WhenFields({
  initialDate,
  initialTimes,
  timezone,
  repeatedHour = false,
}: {
  initialDate: string;
  initialTimes?: { pickup: InitialClock; dropoff: InitialClock };
  timezone: string;
  repeatedHour?: boolean;
}) {
  const [startDate, setStartDate] = useState(initialDate);
  const [dropoffDate, setDropoffDate] = useState(
    initialTimes?.dropoff.date ?? initialDate,
  );
  const [spansDates] = useState(
    Boolean(initialTimes && initialTimes.dropoff.date !== initialDate),
  );
  const endDate = spansDates ? dropoffDate : startDate;
  const [start, setStart] = useState(initialTimes?.pickup.time ?? "");
  const [end, setEnd] = useState(initialTimes?.dropoff.time ?? "");
  const [endChosen, setEndChosen] = useState(Boolean(initialTimes));
  const [startOccurrence, setStartOccurrence] = useState<Occurrence>(
    initialTimes?.pickup.occurrence ?? "",
  );
  const [endOccurrence, setEndOccurrence] = useState<Occurrence>(
    initialTimes?.dropoff.occurrence ?? "",
  );
  const [lastTimezone, setLastTimezone] = useState(timezone);
  const startRepeated = useMemo(
    () => repeatedHour && isRepeatedLocalTime(startDate, start, timezone),
    [repeatedHour, startDate, start, timezone],
  );
  const endRepeated = useMemo(
    () => repeatedHour && isRepeatedLocalTime(endDate, end, timezone),
    [repeatedHour, endDate, end, timezone],
  );
  if (timezone !== lastTimezone) {
    setLastTimezone(timezone);
    setStartOccurrence("");
    setEndOccurrence("");
  }
  return (
    <>
      <UI.Label>
        {spansDates ? "Pickup date" : "Date"}
        <UI.Field
          name={spansDates ? "starts_date" : "date"}
          type="date"
          value={startDate}
          onChange={({ target }) => {
            if (target.value === startDate) return;
            setStartDate(target.value);
            setStartOccurrence("");
            if (!spansDates) setEndOccurrence("");
          }}
          required
        />
      </UI.Label>
      {spansDates && (
        <>
          <UI.Label>
            Drop-off date
            <UI.Field
              name="ends_date"
              type="date"
              value={endDate}
              onChange={({ target }) => {
                if (target.value === endDate) return;
                setDropoffDate(target.value);
                setEndOccurrence("");
              }}
              required
            />
          </UI.Label>
          <UI.Field type="hidden" name="starts_local" value={`${startDate}T${start}`} />
          <UI.Field type="hidden" name="ends_local" value={`${endDate}T${end}`} />
        </>
      )}
      <UI.Box style={{ flexDirection: "row", gap: spacing.md }}>
        <UI.Box style={{ flex: 1 }}>
          <UI.Label>
            Pickup
            <UI.Field
              name="starts_time"
              type="time"
              value={start}
              onChange={({ target }) => {
                if (target.value === start) return;
                setStart(target.value);
                setStartOccurrence("");
                if (!endChosen) {
                  const nextEnd = later(target.value, 30);
                  if (nextEnd !== end) {
                    setEnd(nextEnd);
                    setEndOccurrence("");
                  }
                }
              }}
              required
            />
          </UI.Label>
        </UI.Box>
        <UI.Box style={{ flex: 1 }}>
          <UI.Label>
            Drop-off
            <UI.Field
              name="ends_time"
              type="time"
              value={end}
              onChange={({ target }) => {
                setEndChosen(true);
                if (target.value === end) return;
                setEnd(target.value);
                setEndOccurrence("");
              }}
              required
            />
          </UI.Label>
        </UI.Box>
      </UI.Box>
      {(startRepeated || endRepeated) && (
        <UI.Paragraph>The clocks go back that night.</UI.Paragraph>
      )}
      {startRepeated && (
        <UI.Label>
          Pickup hour
          <UI.Choice
            name="start_occurrence"
            value={startOccurrence}
            onChange={({ target }) => setStartOccurrence(occurrenceValue(target.value))}
            options={occurrenceOptions}
          />
        </UI.Label>
      )}
      {endRepeated && (
        <UI.Label>
          Drop-off hour
          <UI.Choice
            name="end_occurrence"
            value={endOccurrence}
            onChange={({ target }) => setEndOccurrence(occurrenceValue(target.value))}
            options={occurrenceOptions}
          />
        </UI.Label>
      )}
    </>
  );
}
