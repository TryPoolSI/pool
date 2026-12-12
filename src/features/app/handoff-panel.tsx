import { createContext, useContext } from "react";
import { ContentAnchor } from "@/ui/content-anchor";
import Link from "@/ui/link";
import { loadPracticeStatuses } from "@/services/practice-handoffs";
import { AskPracticeAdult } from "./handoffs/ask";
import { View } from "react-native";
import * as UI from "@/ui/elements";
import { createPanel } from "@/ui/remote";
import { colors, spacing, styles } from "@/ui/styles";
import { createClient } from "@/lib/supabase/client";
import { progressLabel } from "@/lib/handoffs";
import { rideClock, rideTimeShort } from "@/lib/rides";
import { useSession } from "@/services/session";
import { HandoffAllForm, HandoffForm, childRowId } from "./handoff-form";
import { Avatar, Disclosure, StatusBadge } from "./presentation";

const avatarTones = ["sky", "sun", "coral"];
const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;
// The driver's pickup buttons appear this long before the pickup time. The
// first pickup locks the ride, so it must not be possible days early.
const pickupWindow = 60 * 60_000;

function historyText(kind: string, actor: string, child: string) {
  switch (kind) {
    case "picked_up":
      return `${actor} picked up ${child}`;
    case "awaiting_handoff":
      return `${actor} arrived with ${child}`;
    case "completed":
      return `${actor} met ${child}`;
    default:
      return `${actor} updated ${child}’s trip`;
  }
}

type HandoffQuery = {
  rideId: string;
  revision: number;
  timezone: string;
  focusChild?: string;
  practiceRide?: {
    circleId: string;
    destination: string;
    destinationSummary: string;
    startsAt: string;
    endsAt: string;
  };
};

type HandoffPhase = {
  isDriver: boolean;
  secondary?: boolean;
  cancelled: boolean;
  started: boolean;
  completed: boolean;
};

const HandoffPhaseContext = createContext<HandoffPhase | null>(null);

async function loadHandoffPanel({
  rideId,
  revision,
  timezone,
  focusChild,
  practiceRide,
}: HandoffQuery) {
  const client = await createClient();
  const [user, riders, handoffs, events, driving, statuses] = await Promise.all(
    [
      client.auth.getUser(),
      client
        .from("ride_riders")
        .select("child_id,family_id,display_name")
        .eq("ride_id", rideId)
        .order("display_name"),
      client.from("ride_handoffs").select("*").eq("ride_id", rideId),
      client
        .from("ride_events")
        .select("*")
        .eq("ride_id", rideId)
        .order("occurred_at")
        .order("child_id"),
      client.rpc("driver_status", { p_ride_id: rideId }),
      loadPracticeStatuses([rideId]),
    ],
  );
  if (
    riders.error ||
    handoffs.error ||
    events.error ||
    user.error ||
    driving.error
  )
    throw new Error("Pool couldn’t load this trip. Try again.");
  if (!riders.data.length) return { early: null };
  const guardians = await client
    .from("family_members")
    .select("family_id,user_id")
    .in("family_id", [...new Set(riders.data.map((r) => r.family_id))])
    .is("removed_at", null);
  if (guardians.error)
    throw new Error("Pool couldn’t load this trip. Try again.");
  const profiles = await client
    .from("profiles")
    .select("id,display_name")
    .in("id", [...new Set(guardians.data.map((g) => g.user_id))]);
  if (profiles.error)
    throw new Error("Pool couldn’t load this trip. Try again.");
  const actor = user.data.user?.id;
  const status = driving.data[0];
  const covered = status?.coverage === "confirmed";
  const ownFamilies = new Set(
    guardians.data.filter((g) => g.user_id === actor).map((g) => g.family_id),
  );
  // Another family still has to say who meets their child: name that family.
  // The names are a courtesy, so the card still loads without them.
  const familyNames: Record<string, string> = {};
  if (
    riders.data.some(
      (r) =>
        !ownFamilies.has(r.family_id) &&
        !handoffs.data.some((h) => h.child_id === r.child_id) &&
        !statuses.some(
          (h) => h.child_id === r.child_id && h.arrangement === "ready",
        ),
    )
  ) {
    const circle =
      practiceRide?.circleId ??
      (
        await client
          .from("rides")
          .select("circle_id")
          .eq("id", rideId)
          .maybeSingle()
      ).data?.circle_id;
    const roster = circle
      ? await client.rpc("circle_roster", { p_circle_id: circle })
      : null;
    for (const family of roster?.data ?? [])
      familyNames[family.family_id] = family.family_name;
  }
  const now = Date.now();
  const opens = status ? Date.parse(status.starts_at) - pickupWindow : 0;
  // Keep each child's position stable while steps are saved, with the adult's
  // own family first. Moving a focused child after a step can lose focus.
  const orderedRiders = [...riders.data].sort(
    (a, b) =>
      Number(ownFamilies.has(b.family_id)) -
      Number(ownFamilies.has(a.family_id)),
  );
  return {
    model: {
      rideId,
      revision,
      timezone,
      riders,
      handoffs,
      statuses,
      practiceRide,
      events,
      guardians,
      profiles,
      actor,
      covered,
      driverName: covered
        ? firstName(status.current_driver_name || status.driver_name)
        : "",
      familyNames,
      focusChild,
      // Existing guardian steps retain the UI window. The projection also
      // enforces the practice window using server time.
      open:
        covered &&
        now >= opens &&
        !statuses.some((item) => item.pickup_opens_at),
      opensAt:
        covered && status
          ? rideTimeShort(new Date(opens).toISOString(), timezone)
          : "",
      orderedRiders,
    },
  };
}

type Guardian = { id: string; name: string };

// "the Brooks family", "the Chens": however the family named itself.
function familyLabel(name: string | undefined, child: string) {
  if (!name) return `${child}’s family`;
  const plain = name.trim().replace(/^the\s+/i, "");
  return /famil|s$/i.test(plain) ? `the ${plain}` : `the ${plain} family`;
}

// Someone other than the current choice meets the child. With one other
// guardian that is one tap; with more it is a short select.
function MeetChange({
  child,
  fields,
  others,
  actor,
}: {
  child: string;
  fields: Record<string, string>;
  others: Guardian[];
  actor?: string;
}) {
  if (!others.length) return null;
  if (others.length === 1)
    return (
      <HandoffForm
        command="designateRecipient"
        fields={{ ...fields, recipient_id: others[0].id }}
        label={
          others[0].id === actor
            ? `I’ll meet ${child}`
            : `${firstName(others[0].name)} will meet ${child}`
        }
        emphasis="quiet"
      />
    );
  return (
    <Disclosure title="Someone else">
      <HandoffForm
        command="designateRecipient"
        fields={fields}
        label="Save"
        emphasis="secondary"
      >
        <UI.Label>
          {`Who meets ${child}?`}
          <UI.Select name="recipient_id" defaultValue={others[0].id} required>
            {others.map((g) => (
              <UI.Option key={g.id} value={g.id}>
                {g.id === actor ? "Me" : g.name}
              </UI.Option>
            ))}
          </UI.Select>
        </UI.Label>
      </HandoffForm>
    </Disclosure>
  );
}

function practicePlanMessage(state: string, recipient: string, child: string) {
  switch (state) {
    case "accepted":
      return `${recipient} accepted this practice handoff.`;
    case "pending":
      return `Waiting for ${recipient} to reply. Pickup is blocked until they accept.`;
    case "expired":
      return `${recipient}’s plan expired. Choose a family guardian or change riders.`;
    case "declined":
      return `${recipient} declined. Choose a new meeting plan for ${child}.`;
    case "withdrawn":
      return `${recipient} can’t make it. Choose a new meeting plan for ${child}.`;
    default:
      return `${recipient} is unavailable for this handoff. Choose a new meeting plan for ${child}.`;
  }
}

type HandoffModel = NonNullable<
  Awaited<ReturnType<typeof loadHandoffPanel>>["model"]
>;

function HandoffPanelView({
  rideId,
  revision,
  timezone,
  riders,
  handoffs,
  statuses,
  practiceRide,
  events,
  guardians,
  profiles,
  actor,
  covered,
  driverName,
  familyNames,
  open,
  opensAt,
  orderedRiders,
  focusChild,
}: HandoffModel) {
  const { started, completed, cancelled, isDriver, secondary } =
    useContext(HandoffPhaseContext)!;
  // The panel may see progress before ride detail refreshes. That can lock
  // recipient changes, but only ride detail can grant the started-trip pickup.
  const canDesignate =
    !started &&
    !cancelled &&
    !statuses.some((handoff) => handoff.progress !== "scheduled") &&
    !handoffs.data.some((handoff) => handoff.status !== "scheduled") &&
    events.data.length === 0;
  const rows = orderedRiders.map((rider) => {
    const h = handoffs.data.find((item) => item.child_id === rider.child_id);
    const meeting = statuses.find((item) => item.child_id === rider.child_id);
    const ready =
      meeting &&
      ["ready", "guardian", "accepted"].includes(meeting.arrangement);
    const family = guardians.data
      .filter((g) => g.family_id === rider.family_id)
      .map((g) => ({
        id: g.user_id,
        name:
          profiles.data.find((p) => p.id === g.user_id)?.display_name ??
          "Guardian",
      }));
    const own = family.some((g) => g.id === actor);
    return {
      rider,
      h,
      family,
      own,
      meeting,
      version: meeting?.handoff_version ?? h?.version ?? 0,
      status: meeting?.progress ?? h?.status ?? "scheduled",
      settled: Boolean(
        meeting
          ? ready
          : h?.recipient_id &&
              (!own || family.some((g) => g.id === h?.recipient_id)),
      ),
      receives: Boolean(h) && h?.recipient_id === actor && own,
    };
  });
  // Pickup starts only when every child has someone to meet them.
  const ready = rows.every(
    (row) => row.settled && !row.meeting?.pickup_blocked,
  );
  const steps = rows.map((row) => {
    if (cancelled || completed) return null;
    if (row.receives && row.status === "awaiting_handoff") return "receive";
    if (isDriver && row.status === "picked_up") return "arrive";
    if (isDriver && row.status === "scheduled" && (started || (open && ready)))
      return "pickup";
    if (
      row.own &&
      canDesignate &&
      !row.settled &&
      row.h?.recipient_kind !== "external"
    )
      return "choose";
    return null;
  });
  // Two or more children at the same step get one button for all of them.
  const together = (step: "pickup" | "arrive") =>
    rows
      .filter((_, index) => steps[index] === step)
      .map(({ rider, version }) => ({
        child_id: rider.child_id,
        version,
        name: rider.display_name,
      }));
  const pickups = together("pickup"),
    arrivals = together("arrive");
  const everyone =
    pickups.length > 1
      ? {
          command: "recordPickup" as const,
          label: "Picked up everyone",
          items: pickups,
        }
      : arrivals.length > 1 && !pickups.length
        ? {
            command: "reportArrival" as const,
            label: "Arrived with everyone",
            items: arrivals,
          }
        : null;
  // One primary button in the card: this person's first open step.
  const lead = secondary || everyone
    ? -1
    : steps.findIndex((step) => step && (step !== "choose" || covered));
  const note = !canDesignate
    ? null
    : !covered
      ? "The trip starts once a driver is confirmed."
      : !open
        ? isDriver && opensAt
          ? `You can confirm pickups from ${opensAt}.`
          : opensAt && driverName
            ? `${driverName} can confirm pickups from ${opensAt}.`
            : "Trip steps appear here on the day."
        : !ready
          ? isDriver
            ? "You can start once every child has someone to meet them."
            : null
          : isDriver
            ? "After the first pickup, the ride can’t be changed."
            : `After ${driverName ? `${driverName}’s` : "the"} first pickup, the ride can’t be changed.`;
  return (
    <UI.Section role="region" aria-labelledby="trip-progress">
      <UI.Heading2 id="trip-progress" style={{ marginBottom: spacing.xs }}>
        Trip
      </UI.Heading2>
      {completed && (
        <UI.Paragraph role="status" className="notice">
          Every child was handed off.
        </UI.Paragraph>
      )}
      {note && <UI.Small style={{ color: colors.muted }}>{note}</UI.Small>}
      {everyone && (
        <View style={{ marginTop: spacing.md }}>
          <HandoffAllForm
            key={everyone.command}
            command={everyone.command}
            rideId={rideId}
            revision={String(revision)}
            items={everyone.items}
            label={everyone.label}
            emphasis={secondary ? "secondary" : "primary"}
          />
        </View>
      )}
      <UI.List style={{ marginBottom: 0 }}>
        {rows.map(
          (
            {
              rider,
              h,
              meeting,
              version,
              family,
              own,
              status,
              settled,
              receives,
            },
            index,
          ) => {
            const name = rider.display_name;
            const step = steps[index];
            const emphasis = index === lead ? "primary" : "secondary";
            const fields = {
              ride_id: rideId,
              child_id: rider.child_id,
              revision: String(revision),
              version: String(version),
            };
            const before = status === "scheduled" || status === "picked_up";
            const meets =
              !completed && settled && before
                ? receives || meeting?.request_id
                  ? "You"
                  : (meeting?.recipient_name ?? h?.recipient_name)
                : "";
            const times = [
              h?.picked_up_at &&
                `Picked up ${rideClock(h.picked_up_at, timezone)}`,
              h?.arrived_at && `Arrived ${rideClock(h.arrived_at, timezone)}`,
              h?.completed_at &&
                `Handed off ${rideClock(h.completed_at, timezone)}`,
            ]
              .filter(Boolean)
              .join(" · ");
            const waiting =
              cancelled || completed
                ? null
                : status === "awaiting_handoff" &&
                    !receives &&
                    !meeting?.request_id
                  ? meeting?.recipient_name
                    ? `Waiting for ${meeting.recipient_name} to confirm the handoff`
                    : "Waiting for receipt confirmation"
                  : !settled && !own && status === "scheduled"
                    ? `Waiting for ${familyLabel(familyNames[rider.family_id], name)} to say who meets ${name}`
                    : status === "picked_up" && !isDriver && driverName
                      ? `${name} is with ${driverName}`
                      : status === "scheduled" &&
                          started &&
                          !isDriver &&
                          driverName
                        ? `Waiting for ${driverName} to confirm pickup`
                        : null;
            return (
              <UI.ListItem
                key={rider.child_id}
                style={
                  index === rows.length - 1
                    ? { borderBottomWidth: 0 }
                    : undefined
                }
              >
                <UI.Article aria-label={name} style={{ gap: spacing.sm }}>
                  <View
                    style={[styles.row, { justifyContent: "space-between" }]}
                  >
                    <View style={[styles.row, { flex: 1 }]}>
                      <Avatar name={name} tone={avatarTones[index % 3]} />
                      <ContentAnchor
                        id={childRowId(rideId, rider.child_id)}
                        label={name}
                        focusOnLoad={focusChild === rider.child_id}
                      >
                        <UI.Heading3
                          id={childRowId(rideId, rider.child_id)}
                          tabIndex={-1}
                          style={{ marginTop: 0, marginBottom: 0 }}
                        >
                          {name}
                        </UI.Heading3>
                      </ContentAnchor>
                    </View>
                    {(!completed || status === "completed") && (
                      <View aria-live="polite">
                        <StatusBadge
                          tone={
                            status === "awaiting_handoff"
                              ? "attention"
                              : status === "scheduled"
                                ? "neutral"
                                : "positive"
                          }
                        >
                          {progressLabel(status)}
                        </StatusBadge>
                      </View>
                    )}
                  </View>
                  {meets ? (
                    <View
                      style={[styles.row, { justifyContent: "space-between" }]}
                    >
                      <UI.Small style={{ color: colors.muted }}>
                        {`Who meets ${name}?`}
                      </UI.Small>
                      <UI.Small
                        style={{ fontWeight: "600", textAlign: "right" }}
                      >
                        {meets}
                      </UI.Small>
                    </View>
                  ) : null}
                  {times ? (
                    <UI.Small style={{ color: colors.muted }}>{times}</UI.Small>
                  ) : null}
                  {waiting && (
                    <UI.Small style={{ color: colors.muted }}>
                      {waiting}
                    </UI.Small>
                  )}
                  {own &&
                    h?.recipient_kind === "external" &&
                    canDesignate &&
                    meeting && (
                      <UI.Paragraph
                        role="status"
                        className={settled ? undefined : "notice attention"}
                      >
                        {practicePlanMessage(
                          meeting.arrangement,
                          meeting.recipient_name,
                          name,
                        )}
                      </UI.Paragraph>
                    )}
                  {meeting?.request_id && (
                    <Link
                      className="button quiet"
                      href={`/app/handoffs/${meeting.request_id}`}
                    >
                      {status === "awaiting_handoff"
                        ? `Confirm receipt for ${name}`
                        : meeting.arrangement === "pending"
                          ? "Reply to practice handoff"
                          : "Your practice handoff"}
                    </Link>
                  )}
                  {own &&
                    canDesignate &&
                    meeting?.can_request_external &&
                    practiceRide && (
                      <AskPracticeAdult
                        meeting={{
                          status: meeting,
                          childName: name,
                          familyId: rider.family_id,
                          circleId: practiceRide.circleId,
                          revision,
                          destination: practiceRide.destination,
                          destinationSummary: practiceRide.destinationSummary,
                          dropoff: practiceRide.endsAt,
                          startsAt: practiceRide.startsAt,
                          zone: timezone,
                        }}
                      />
                    )}
                  {step === "choose" && h && (
                    <UI.Paragraph className="notice attention">
                      {`${h.recipient_name} can’t meet ${name} anymore. Choose someone else.`}
                    </UI.Paragraph>
                  )}
                  {step === "choose" && (
                    <HandoffForm
                      key={`meet-${h?.version ?? 0}`}
                      command="designateRecipient"
                      fields={{ ...fields, recipient_id: actor ?? "" }}
                      label={`I’ll meet ${name}`}
                      emphasis={emphasis}
                    />
                  )}
                  {step === "pickup" && (
                    <HandoffForm
                      key={`pickup-${version}`}
                      command="recordPickup"
                      fields={fields}
                      label={`Picked up ${name}`}
                      emphasis={emphasis}
                    />
                  )}
                  {step === "arrive" && (
                    <HandoffForm
                      key={`arrival-${version}`}
                      command="reportArrival"
                      fields={fields}
                      label={`Arrived with ${name}`}
                      emphasis={emphasis}
                    />
                  )}
                  {step === "receive" && (
                    <HandoffForm
                      key={`receipt-${version}`}
                      command="confirmHandoff"
                      fields={fields}
                      label={`I have ${name}`}
                      emphasis={emphasis}
                    />
                  )}
                  {own && canDesignate && (
                    <MeetChange
                      key={`change-${h?.version ?? 0}`}
                      child={name}
                      fields={fields}
                      actor={actor}
                      others={family.filter(
                        (g) =>
                          g.id !==
                          (settled || h?.recipient_kind === "external"
                            ? h?.recipient_id
                            : actor),
                      )}
                    />
                  )}
                </UI.Article>
              </UI.ListItem>
            );
          },
        )}
      </UI.List>
      <Disclosure title="History">
        {events.data.length ? (
          <UI.List className="activity-list">
            {events.data.map((event) => (
              <UI.ListItem key={event.request_id}>
                <UI.Small>
                  <UI.Inline dateTime={event.occurred_at}>
                    {rideClock(event.occurred_at, timezone)}
                  </UI.Inline>
                  {" · "}
                  {historyText(
                    event.kind,
                    event.actor_name,
                    riders.data.find((r) => r.child_id === event.child_id)
                      ?.display_name ?? "a rider",
                  )}
                </UI.Small>
              </UI.ListItem>
            ))}
          </UI.List>
        ) : (
          <UI.Small style={{ color: colors.muted }}>Nothing yet.</UI.Small>
        )}
      </Disclosure>
    </UI.Section>
  );
}

const HandoffDataPanel = createPanel(
  "loadHandoffPanel",
  loadHandoffPanel,
  (model) => <HandoffPanelView {...model} />,
);

export function HandoffPanel({
  rideId,
  revision,
  timezone,
  focusChild,
  practiceRide,
  started,
  completed,
  cancelled,
  isDriver,
  secondary,
}: HandoffQuery & HandoffPhase) {
  const { user } = useSession();
  const hasStarted = started || completed;
  if (cancelled && !hasStarted) return null;
  // The data panel keeps previous rows during query changes. Remount it when
  // the ride or account changes to keep those rows scoped to that identity.
  return (
    <HandoffPhaseContext.Provider
      value={{ started: hasStarted, completed, cancelled, isDriver, secondary }}
    >
      <HandoffDataPanel
        key={`${user?.id ?? "public"}:${rideId}`}
        rideId={rideId}
        revision={revision}
        timezone={timezone}
        focusChild={focusChild}
        practiceRide={practiceRide}
      />
    </HandoffPhaseContext.Provider>
  );
}
