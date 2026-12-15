import { useState } from "react";
import { View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { rideWhen } from "@/lib/rides";
import {
  useCancelSeriesRides,
  useRespondToSeries,
  useRideSeries,
  useSeriesFamilyChildren,
} from "@/services/ride-series";
import * as UI from "@/ui/elements";
import Link from "@/ui/link";
import { SessionProblem } from "@/ui/session-problem";
import { useSession } from "@/services/session";
import { spacing, styles } from "@/ui/styles";
import {
  Disclosure,
  EmptyState,
  PageHeading,
  StatusBadge,
} from "../../presentation";
import { AddChildSheet } from "../../ride-form";

function rideTone(ride: {
  cancelled_at: string | null;
  completed: boolean;
  driver_name: string | null;
  offer_status: string;
}) {
  if (ride.cancelled_at) return "neutral" as const;
  if (ride.completed || ride.driver_name) return "positive" as const;
  if (ride.offer_status === "invited") return "attention" as const;
  return "neutral" as const;
}

function rideBadgeLabel(ride: {
  cancelled_at: string | null;
  completed: boolean;
  started: boolean;
  driver_name: string | null;
  offer_status: string;
}) {
  if (ride.cancelled_at) return "Cancelled";
  if (ride.completed) return "Completed";
  if (ride.started) return "In progress";
  if (ride.driver_name) return `Driver: ${ride.driver_name}`;
  if (ride.offer_status === "invited") return "Reply needed";
  return "Needs driver";
}

export default function RideSeriesDetailPage() {
  const { id } = useLocalSearchParams<{ id?: string }>();
  const seriesId = typeof id === "string" ? id : "";
  const { ready, error: sessionError } = useSession();

  const seriesQuery = useRideSeries(seriesId);
  const series = seriesQuery.data;
  const childrenQuery = useSeriesFamilyChildren(series?.family_id);
  const respond = useRespondToSeries();
  const cancelRemaining = useCancelSeriesRides();

  const [selectedChildren, setSelectedChildren] = useState<string[] | null>(
    null,
  );
  const [selectedRideIds, setSelectedRideIds] = useState<string[] | null>(null);
  const [feedback, setFeedback] = useState("");
  const [actionError, setActionError] = useState("");

  if (sessionError) return <SessionProblem />;

  if (!seriesId || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(seriesId)) {
    return (
      <UI.Section>
        <EmptyState
          title="Series unavailable"
          icon="calendar"
          href="/app/schedule"
          action="Go to schedule"
        >
          This ride series link isn’t valid.
        </EmptyState>
      </UI.Section>
    );
  }

  if (!ready || seriesQuery.isPending) {
    return <UI.Loading>Loading ride series…</UI.Loading>;
  }

  if (seriesQuery.isError || !series) {
    return (
      <UI.Section>
        <EmptyState
          title="Series unavailable"
          icon="calendar"
          href="/app/schedule"
          action="Go to schedule"
        >
          {seriesQuery.error?.message ||
            "You can’t open this ride series. It may have been removed."}
        </EmptyState>
      </UI.Section>
    );
  }

  const invitedRides = series.rides.filter(
    (ride) => ride.offer_status === "invited" && !ride.cancelled_at && !ride.started,
  );
  const effectiveSelectedRides = selectedRideIds
    ? invitedRides.filter((ride) => selectedRideIds.includes(ride.id))
    : invitedRides;
  const cancellableRides = series.rides.filter(
    (ride) => !ride.cancelled_at && !ride.started,
  );
  const children = childrenQuery.data ?? [];
  const effectiveSelectedChildren =
    selectedChildren ?? (children.length === 1 ? [children[0].id] : []);

  async function handleBatchRespond(accept: boolean) {
    if (!series) return;
    setFeedback("");
    setActionError("");
    if (accept && !effectiveSelectedChildren.length) {
      setActionError("Choose at least one of your children to join.");
      return;
    }
    if (!effectiveSelectedRides.length) {
      setActionError("Select at least one invited ride to reply to.");
      return;
    }
    try {
      const result = await respond.mutateAsync({
        seriesId: series.id,
        familyId: series.family_id,
        accept,
        childIds: accept ? effectiveSelectedChildren : [],
        rideIds: effectiveSelectedRides.map((r) => r.id),
      });
      setSelectedRideIds(null);
      setFeedback(
        accept
          ? `Joined ${result.updated_count} ${result.updated_count === 1 ? "ride" : "rides"}.`
          : `Declined ${result.updated_count} ${result.updated_count === 1 ? "ride" : "rides"}.`,
      );
    } catch (error) {
      setActionError(
        error instanceof Error
          ? error.message
          : "Pool couldn’t save your series reply. Try again.",
      );
    }
  }

  async function handleCancelRemaining() {
    if (!series) return;
    setFeedback("");
    setActionError("");
    try {
      const result = await cancelRemaining.mutateAsync({
        seriesId: series.id,
        familyId: series.family_id,
      });
      setFeedback(
        `Cancelled ${result.cancelled_count} ${result.cancelled_count === 1 ? "ride" : "rides"}.`,
      );
    } catch (error) {
      setActionError(
        error instanceof Error
          ? error.message
          : "Pool couldn’t cancel the remaining rides. Try again.",
      );
    }
  }

  return (
    <View style={{ gap: spacing.lg }}>
      <PageHeading
        title={series.title}
        action={
          <Link className="button secondary" href="/app/schedule">
            Schedule
          </Link>
        }
      >
        {series.circle_name} ·{" "}
        {series.source_kind === "weekly"
          ? "Weekly series"
          : "Imported schedule"}
      </PageHeading>

      {feedback ? (
        <UI.Section className="panel">
          <UI.Paragraph role="status" style={{ marginVertical: 0 }}>
            {feedback}
          </UI.Paragraph>
        </UI.Section>
      ) : null}

      {invitedRides.length > 0 && (
        <UI.Section className="attention" style={{ gap: spacing.md }}>
          <UI.Heading2 style={{ marginBottom: 0 }}>
            Reply to {invitedRides.length} invited{" "}
            {invitedRides.length === 1 ? "ride" : "rides"}
          </UI.Heading2>
          <UI.Paragraph style={{ marginVertical: 0 }}>
            Choose who’s riding once to join or decline all selected dates in
            this series.
          </UI.Paragraph>
          <UI.Fieldset>
            <UI.Legend>Your children</UI.Legend>
            {children.length ? (
              children.map((child) => (
                <UI.Label className="checkbox-label" key={child.id}>
                  <UI.Field
                    type="checkbox"
                    name="batch_child_ids"
                    value={child.id}
                    checked={effectiveSelectedChildren.includes(child.id)}
                    onCheckedChange={(checked) =>
                      setSelectedChildren((current) => {
                        const base =
                          current ??
                          (children.length === 1 ? [children[0].id] : []);
                        return checked
                          ? [...new Set([...base, child.id])]
                          : base.filter((cid) => cid !== child.id);
                      })
                    }
                  />
                  {child.display_name}
                </UI.Label>
              ))
            ) : (
              <UI.Paragraph style={{ marginVertical: 0 }}>
                Add a child to join these rides.
              </UI.Paragraph>
            )}
          </UI.Fieldset>
          <AddChildSheet
            familyId={series.family_id}
            onSaved={(cid) => {
              void childrenQuery.refetch();
              setSelectedChildren((current) => [
                ...new Set([...(current ?? effectiveSelectedChildren), cid]),
              ]);
            }}
          />
          {invitedRides.length > 1 && (
            <Disclosure title="Choose specific dates">
              <UI.List>
                {invitedRides.map((ride) => {
                  const isChecked = effectiveSelectedRides.some(
                    (r) => r.id === ride.id,
                  );
                  return (
                    <UI.ListItem key={ride.id}>
                      <UI.Label className="checkbox-label">
                        <UI.Field
                          type="checkbox"
                          name={`batch_ride_${ride.id}`}
                          checked={isChecked}
                          onCheckedChange={(checked) => {
                            const base = effectiveSelectedRides.map((r) => r.id);
                            setSelectedRideIds(
                              checked
                                ? [...new Set([...base, ride.id])]
                                : base.filter((rid) => rid !== ride.id),
                            );
                          }}
                        />
                        {rideWhen(ride.starts_at, ride.ends_at, ride.timezone)} ·{" "}
                        {ride.pickup_summary} → {ride.destination_summary}
                      </UI.Label>
                    </UI.ListItem>
                  );
                })}
              </UI.List>
            </Disclosure>
          )}
          {actionError ? (
            <UI.Paragraph role="alert" style={{ marginVertical: 0 }}>
              {actionError}
            </UI.Paragraph>
          ) : null}
          <View style={styles.actionRow}>
            <UI.Button
              className="primary"
              disabled={respond.isPending}
              busy={respond.isPending}
              onPress={() => void handleBatchRespond(true)}
            >
              {respond.isPending
                ? "Joining…"
                : `Join ${effectiveSelectedRides.length} ${effectiveSelectedRides.length === 1 ? "ride" : "rides"}`}
            </UI.Button>
            <UI.Button
              className="secondary"
              disabled={respond.isPending}
              onPress={() => void handleBatchRespond(false)}
            >
              Decline {effectiveSelectedRides.length}
            </UI.Button>
          </View>
        </UI.Section>
      )}

      <UI.Section style={{ gap: spacing.sm }}>
        <UI.Heading2 style={{ marginBottom: 0 }}>
          Rides ({series.rides.length})
        </UI.Heading2>
        <UI.List>
          {series.rides.map((ride) => (
            <UI.ListItem
              key={ride.id}
              style={{
                paddingVertical: spacing.sm,
                gap: spacing.xs,
              }}
            >
              <View
                style={[
                  styles.row,
                  { justifyContent: "space-between", flexWrap: "wrap" },
                ]}
              >
                <UI.Strong>
                  {rideWhen(ride.starts_at, ride.ends_at, ride.timezone)}
                  {ride.direction === "return" ? " · Return" : ""}
                </UI.Strong>
                <StatusBadge tone={rideTone(ride)}>
                  {rideBadgeLabel(ride)}
                </StatusBadge>
              </View>
              <UI.Paragraph style={{ marginVertical: 0 }}>
                {ride.pickup_summary} → {ride.destination_summary}
              </UI.Paragraph>
              <View
                style={[
                  styles.row,
                  { justifyContent: "space-between", flexWrap: "wrap" },
                ]}
              >
                <UI.Small>
                  Your family: {ride.offer_status}
                </UI.Small>
                <Link className="text-link" href={`/app/rides/${ride.id}`}>
                  Open ride →
                </Link>
              </View>
            </UI.ListItem>
          ))}
        </UI.List>
      </UI.Section>

      {series.is_creator && cancellableRides.length > 0 && (
        <UI.Section style={{ gap: spacing.sm }}>
          <Disclosure title="Cancel remaining rides">
            <UI.Paragraph style={{ marginTop: 0 }}>
              Cancels all {cancellableRides.length} unstarted{" "}
              {cancellableRides.length === 1 ? "ride" : "rides"} in this series
              and releases any pending or confirmed driver assignments.
            </UI.Paragraph>
            {actionError && !invitedRides.length ? (
              <UI.Paragraph role="alert">{actionError}</UI.Paragraph>
            ) : null}
            <UI.Button
              className="danger"
              disabled={cancelRemaining.isPending}
              busy={cancelRemaining.isPending}
              onPress={() => void handleCancelRemaining()}
            >
              {cancelRemaining.isPending
                ? "Cancelling…"
                : `Cancel ${cancellableRides.length} remaining ${cancellableRides.length === 1 ? "ride" : "rides"}`}
            </UI.Button>
          </Disclosure>
        </UI.Section>
      )}
    </View>
  );
}
