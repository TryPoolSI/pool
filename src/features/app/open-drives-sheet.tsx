import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import * as UI from "@/ui/elements";
import { Icon } from "@/ui/icon";
import { useToast } from "@/ui/toast";
import { colors, compactHeight, radius, spacing, styles } from "@/ui/styles";
import { rideWhen, type RideOffer } from "@/lib/rides";
import {
  MAX_BATCH_CLAIM_RIDES,
  batchSeatNeeds,
  carFitsRide,
  skipReasonLabel,
  summarizeBatchClaim,
  type ClaimOpenDriveResult,
  type OpenDriveCandidate,
} from "@/lib/driving-balance";
import {
  claimOpenDrivesAction,
  loadOpenDrives,
} from "@/services/driving-balance";
import { useSession } from "@/services/session";
import { ActionDialog, useSheet } from "./action-dialog";
import type { OfferCar } from "./home-driver-offer";

export function OpenDrivesSheet({
  circleId,
  rideIds,
  offers,
  tone = "secondary",
}: {
  circleId?: string;
  rideIds?: ReadonlySet<string>;
  offers?: RideOffer[];
  tone?: "primary" | "secondary" | "quiet";
}) {
  const { user, ready } = useSession();
  const rideScopeKey = useMemo(
    () => (rideIds ? [...rideIds].sort().join(",") : "all"),
    [rideIds],
  );
  const offersKey = useMemo(
    () =>
      offers
        ? offers.map((offer) => `${offer.id}:${offer.revision}:${offer.status}`).join(",")
        : "fetch",
    [offers],
  );

  const hasJoinedOffers =
    offers === undefined ||
    offers.some((offer) => !offer.cancelled_at && offer.status === "joined");

  const openDrives = useQuery({
    queryKey: [
      "account",
      user?.id ?? "public",
      "open-drives",
      circleId ?? "all",
      rideScopeKey,
      offersKey,
    ],
    queryFn: () => loadOpenDrives({ circleId, rideIds, offers }),
    enabled: ready && hasJoinedOffers,
    retry: false,
  });

  const [open, setOpen] = useState(false);
  const [sessionVersion, setSessionVersion] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    candidates: OpenDriveCandidate[];
    cars: OfferCar[];
  } | null>(null);

  const candidates = openDrives.data?.candidates ?? [];
  const cars = openDrives.data?.cars ?? [];
  const hasTrigger = candidates.length > 0 && cars.length > 0;
  if (!open && !hasTrigger) return null;

  const dialogCandidates = snapshot?.candidates ?? candidates;
  const dialogCars = snapshot?.cars ?? cars;

  function handleClose() {
    setOpen(false);
    setSnapshot(null);
  }

  return (
    <>
      {hasTrigger && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Open drives (${candidates.length})`}
          aria-expanded={open}
          accessibilityState={{ expanded: open }}
          onPress={() => {
            setSnapshot({ candidates, cars });
            setSessionVersion((version) => version + 1);
            setOpen(true);
          }}
          style={({ pressed }) => [
            styles.button,
            tone === "primary" ? styles.primary : undefined,
            tone === "quiet" ? styles.quiet : undefined,
            pressed ? styles.pressed : undefined,
          ]}
        >
          <UI.Inline
            style={[
              styles.buttonText,
              tone === "primary" ? styles.primaryText : undefined,
              tone === "quiet" ? styles.quietText : undefined,
            ]}
          >
            {`Open drives (${candidates.length})`}
          </UI.Inline>
        </Pressable>
      )}
      <ActionDialog
        title="Open drives"
        controlledOpen={open}
        onClose={handleClose}
      >
        <OpenDrivesForm
          key={sessionVersion}
          candidates={dialogCandidates}
          cars={dialogCars}
        />
      </ActionDialog>
    </>
  );
}

export function OpenDrivesForm({
  candidates,
  cars,
  onCompleted,
}: {
  candidates: OpenDriveCandidate[];
  cars: OfferCar[];
  onCompleted?: (results: ClaimOpenDriveResult[]) => void;
}) {
  const sheet = useSheet();
  const toast = useToast();
  const [selectedCarId, setSelectedCarId] = useState(cars[0]?.id ?? "");
  const car = cars.find((option) => option.id === selectedCarId) ?? cars[0];

  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    candidates
      .filter((ride) => car && carFitsRide(car, ride))
      .slice(0, MAX_BATCH_CLAIM_RIDES)
      .map((r) => r.ride_id),
  );
  const [confirmedRestraintsKey, setConfirmedRestraintsKey] = useState<
    string | null
  >(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<{
    rows: ClaimOpenDriveResult[];
    rides: Map<string, OpenDriveCandidate>;
  } | null>(null);

  if (!car) return null;

  const fittingRides = candidates.filter((ride) => carFitsRide(car, ride));
  const activeSelectedIds = selectedIds
    .filter((id) => fittingRides.some((ride) => ride.ride_id === id))
    .slice(0, MAX_BATCH_CLAIM_RIDES);
  const selectedRides = fittingRides.filter((ride) =>
    activeSelectedIds.includes(ride.ride_id),
  );
  const needs = batchSeatNeeds(selectedRides);
  const needsRestraints = needs.labels.length > 0;
  const restraintsKey = needsRestraints
    ? `${car.id}:${car.version}:${needs.maxBoosters}:${needs.maxChildSeats}`
    : null;
  const restraintsConfirmed =
    restraintsKey !== null && confirmedRestraintsKey === restraintsKey;
  const maxSelectable = Math.min(fittingRides.length, MAX_BATCH_CLAIM_RIDES);
  const exceedsBatchLimit = fittingRides.length > MAX_BATCH_CLAIM_RIDES;
  const atBatchLimit = activeSelectedIds.length >= MAX_BATCH_CLAIM_RIDES;
  const allFittingSelected =
    maxSelectable > 0 && activeSelectedIds.length === maxSelectable;

  function toggleRide(rideId: string) {
    setError(null);
    setResults(null);
    setSelectedIds((current) => {
      if (current.includes(rideId)) {
        return current.filter((id) => id !== rideId);
      }
      if (activeSelectedIds.length >= MAX_BATCH_CLAIM_RIDES) {
        return current;
      }
      return [...current, rideId];
    });
  }

  function handleCarChange(nextCarId: string) {
    const nextCar = cars.find((option) => option.id === nextCarId);
    setSelectedCarId(nextCarId);
    setConfirmedRestraintsKey(null);
    setError(null);
    setResults(null);
    if (nextCar) {
      setSelectedIds((current) =>
        current.filter((id) => {
          const ride = candidates.find((item) => item.ride_id === id);
          return ride ? carFitsRide(nextCar, ride) : false;
        }),
      );
    }
  }

  async function handleConfirm() {
    if (!activeSelectedIds.length || submitting) return;
    if (needsRestraints && !restraintsConfirmed) {
      setError("Confirm the boosters or child seats needed before signing up.");
      return;
    }
    const submittedRides = new Map(
      selectedRides.map((ride) => [ride.ride_id, ride]),
    );
    setSubmitting(true);
    setError(null);
    setResults(null);
    try {
      const outcome = await claimOpenDrivesAction({
        rideIds: selectedRides.map((ride) => ride.ride_id),
        rideRevisions: selectedRides.map((ride) => ride.ride_revision),
        vehicleId: car.id,
        vehicleVersion: car.version,
        restraints: needsRestraints ? restraintsConfirmed : true,
      });
      if (outcome.error) {
        setError(outcome.error);
        return;
      }
      const rows = outcome.results ?? [];
      onCompleted?.(rows);
      const summary = summarizeBatchClaim(rows);
      if (summary.skippedCount === 0 && summary.claimedCount > 0) {
        toast(summary.headline);
        sheet?.close();
        return;
      }
      if (summary.claimedCount > 0) {
        toast(
          summary.claimedCount === 1
            ? "You’re driving 1 ride"
            : `You’re driving ${summary.claimedCount} rides`,
        );
      }
      setResults({ rows, rides: submittedRides });
    } finally {
      setSubmitting(false);
    }
  }

  const candidateById = new Map(candidates.map((ride) => [ride.ride_id, ride]));
  const confirmLabel =
    activeSelectedIds.length === 0
      ? "Choose rides to drive"
      : activeSelectedIds.length === 1
        ? "Confirm 1 drive"
        : `Confirm ${activeSelectedIds.length} drives`;

  return (
    <View style={{ gap: spacing.md }}>
      <UI.Paragraph style={{ marginVertical: 0 }}>
        Pick the rides you can drive. You’re the driver as soon as you confirm,
        and the families on each ride are told.
      </UI.Paragraph>

      {cars.length > 1 ? (
        <UI.Label>
          Car
          <UI.Select
            name="batch_car_choice"
            value={car.id}
            onChange={(event) => handleCarChange(event.target.value)}
          >
            {cars.map((option) => (
              <UI.Option key={option.id} value={option.id}>
                {`${option.label} · ${option.passenger_seats} seats`}
              </UI.Option>
            ))}
          </UI.Select>
        </UI.Label>
      ) : (
        <UI.Paragraph style={{ marginVertical: 0 }}>
          {`You’ll drive the ${car.label} (${car.passenger_seats} seats).`}
        </UI.Paragraph>
      )}

      {exceedsBatchLimit && (
        <UI.Small style={{ color: colors.muted }}>
          {`You can confirm up to ${MAX_BATCH_CLAIM_RIDES} rides at a time. ${activeSelectedIds.length} of ${fittingRides.length} open rides selected.`}
        </UI.Small>
      )}

      {fittingRides.length > 1 && (
        <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              setError(null);
              setResults(null);
              setSelectedIds(
                allFittingSelected
                  ? []
                  : fittingRides
                      .slice(0, MAX_BATCH_CLAIM_RIDES)
                      .map((r) => r.ride_id),
              );
            }}
            style={[
              styles.button,
              styles.quiet,
              {
                minHeight: compactHeight,
                paddingHorizontal: spacing.md,
                paddingVertical: spacing.xs,
              },
            ]}
          >
            <UI.Inline style={[styles.buttonText, styles.quietText]}>
              {allFittingSelected
                ? "Clear selection"
                : exceedsBatchLimit
                  ? `Select first ${MAX_BATCH_CLAIM_RIDES}`
                  : "Select all"}
            </UI.Inline>
          </Pressable>
        </View>
      )}

      <UI.Box
        role="list"
        aria-label="Open rides"
        style={{ gap: spacing.sm }}
      >
        {candidates.map((ride) => {
          const fits = carFitsRide(car, ride);
          const checked = fits && activeSelectedIds.includes(ride.ride_id);
          const limitBlocked = fits && !checked && atBatchLimit;
          const rowDisabled = !fits || limitBlocked;
          const rideNeeds = batchSeatNeeds([ride]).labels;
          const when = rideWhen(ride.starts_at, ride.ends_at, ride.timezone);
          const route = `${ride.pickup_summary} to ${ride.destination_summary}`;
          return (
            <UI.Box key={ride.ride_id} role="listitem">
              <Pressable
                accessibilityRole="checkbox"
                aria-checked={checked}
                aria-disabled={rowDisabled}
                accessibilityState={{ checked, disabled: rowDisabled }}
                disabled={rowDisabled}
                accessibilityLabel={`${when}, ${route}, ${ride.rider_count} ${ride.rider_count === 1 ? "rider" : "riders"}${rideNeeds.length ? `, needs ${rideNeeds.join(" and ")}` : ""}${!fits ? `, needs ${ride.rider_count} seats` : limitBlocked ? `, limit of ${MAX_BATCH_CLAIM_RIDES} rides reached` : ""}`}
                onPress={() => toggleRide(ride.ride_id)}
                style={({ pressed }) => [
                  {
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: spacing.md,
                    padding: spacing.md,
                    minHeight: 48,
                    borderRadius: radius.md,
                    borderWidth: 1,
                    borderColor: checked ? colors.sky : colors.line,
                    backgroundColor: checked ? colors.skyWash : colors.surface,
                  },
                  rowDisabled ? styles.disabled : undefined,
                  pressed ? styles.pressed : undefined,
                ]}
              >
              <View
                aria-hidden
                style={{
                  width: 22,
                  height: 22,
                  marginTop: 2,
                  borderRadius: radius.sm,
                  borderWidth: 1.5,
                  borderColor: checked ? colors.blue : colors.outline,
                  backgroundColor: checked ? colors.blue : colors.surface,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                {checked && (
                  <Icon name="check" size={14} color={colors.surface} />
                )}
              </View>
              <View style={{ flex: 1, gap: 2 }}>
                <UI.Strong>{when}</UI.Strong>
                <UI.Inline>{route}</UI.Inline>
                <UI.Small style={{ color: colors.muted }}>
                  {`${ride.rider_count} ${ride.rider_count === 1 ? "rider" : "riders"}`}
                  {rideNeeds.length ? ` · needs ${rideNeeds.join(" and ")}` : ""}
                  {!fits
                    ? ` · needs ${ride.rider_count} seats (this car has ${car.passenger_seats})`
                    : ""}
                </UI.Small>
              </View>
            </Pressable>
            </UI.Box>
          );
        })}
      </UI.Box>

      {needsRestraints && (
        <Pressable
          accessibilityRole="checkbox"
          aria-checked={restraintsConfirmed}
          accessibilityState={{ checked: restraintsConfirmed }}
          accessibilityLabel={`I have ${needs.labels.join(" and ")}`}
          onPress={() => {
            setError(null);
            setConfirmedRestraintsKey((current) =>
              current === restraintsKey ? null : restraintsKey,
            );
          }}
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: spacing.md,
            minHeight: compactHeight,
            paddingVertical: spacing.xs,
          }}
        >
          <View
            aria-hidden
            style={{
              width: 22,
              height: 22,
              borderRadius: radius.sm,
              borderWidth: 1.5,
              borderColor: restraintsConfirmed ? colors.blue : colors.outline,
              backgroundColor: restraintsConfirmed
                ? colors.blue
                : colors.surface,
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            {restraintsConfirmed && (
              <Icon name="check" size={14} color={colors.surface} />
            )}
          </View>
          <UI.Inline style={{ flex: 1 }}>
            {`I have ${needs.labels.join(" and ")}`}
          </UI.Inline>
        </Pressable>
      )}

      {error && (
        <UI.Paragraph
          role="alert"
          style={{ marginVertical: 0, color: colors.coralInk }}
        >
          {error}
        </UI.Paragraph>
      )}

      {results && (
        <UI.Box
          role="status"
          aria-live="polite"
          style={{
            padding: spacing.md,
            borderRadius: radius.md,
            borderWidth: 1,
            borderColor: colors.line,
            backgroundColor: colors.tint,
            gap: spacing.xs,
          }}
        >
          <UI.Strong>{summarizeBatchClaim(results.rows).headline}</UI.Strong>
          {results.rows
            .filter((row) => row.status === "skipped")
            .map((row) => {
              const ride =
                results.rides.get(row.ride_id) ?? candidateById.get(row.ride_id);
              const label = ride
                ? `${rideWhen(ride.starts_at, ride.ends_at, ride.timezone)} · ${ride.pickup_summary} to ${ride.destination_summary}`
                : row.ride_id;
              return (
                <UI.Small key={row.ride_id} style={{ color: colors.muted }}>
                  {`${label}: ${skipReasonLabel(row.reason)}`}
                </UI.Small>
              );
            })}
        </UI.Box>
      )}

      <UI.Button
        className="primary"
        disabled={
          submitting ||
          activeSelectedIds.length === 0 ||
          (needsRestraints && !restraintsConfirmed)
        }
        onPress={() => void handleConfirm()}
      >
        {submitting ? "Confirming…" : confirmLabel}
      </UI.Button>
    </View>
  );
}
