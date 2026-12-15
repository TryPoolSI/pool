import { useState } from "react";
import { View } from "react-native";
import {
  applySuggestedOrder,
  formatDriveMinutes,
  moveStop,
  STOP_LIMITS,
  stopsForKind,
  type RideStop,
  type StopKind,
} from "@/lib/ride-stops";
import { useAccountDetails } from "@/services/account-details";
import {
  removeRideStop,
  reorderRideStops,
  saveRideStopAction,
  suggestFastestStopOrder,
  type StopOrderSuggestion,
} from "@/services/ride-stops";
import { CommandForm } from "@/ui/command-form";
import * as UI from "@/ui/elements";
import { colors, radius, spacing, styles } from "@/ui/styles";
import { ActionDialog } from "./presentation";

const plain = { marginVertical: 0 } as const;
const stack = { gap: spacing.md } as const;

function FamilyStopForm({
  rideId,
  familyId,
  defaultKind,
  defaultLabel,
  ownRiders,
  existingStops,
}: {
  rideId: string;
  familyId: string;
  defaultKind: StopKind;
  defaultLabel: string;
  ownRiders: { child_id: string; display_name: string }[];
  existingStops: RideStop[];
}) {
  const details = useAccountDetails();
  const homeAddress = details.data?.homeAddress?.trim() ?? "";

  const [kind, setKind] = useState<StopKind>(defaultKind);
  const [childId, setChildId] = useState("");
  const matching = existingStops.find(
    (stop) =>
      stop.kind === kind &&
      (childId ? stop.child_id === childId : stop.child_id === null),
  );
  const [label, setLabel] = useState(matching?.label ?? defaultLabel);
  const [address, setAddress] = useState(matching?.address ?? "");

  function selectTarget(nextKind: StopKind, nextChildId: string) {
    setKind(nextKind);
    setChildId(nextChildId);
    const found = existingStops.find(
      (stop) =>
        stop.kind === nextKind &&
        (nextChildId ? stop.child_id === nextChildId : stop.child_id === null),
    );
    setLabel(found?.label ?? defaultLabel);
    setAddress(found?.address ?? "");
  }

  return (
    <CommandForm
      action={saveRideStopAction}
      fields={{
        ride_id: rideId,
        family_id: familyId,
        enable_multi_stop: "yes",
      }}
      label="Save stop"
    >
      <UI.Label>
        Stop type
        <UI.Choice
          name="kind"
          value={kind}
          onChange={({ target }) =>
            selectTarget(target.value === "dropoff" ? "dropoff" : "pickup", childId)
          }
          options={[
            { value: "pickup", label: "Pickup" },
            { value: "dropoff", label: "Drop-off" },
          ]}
        />
      </UI.Label>
      {ownRiders.length > 0 && (
        <UI.Label>
          Applies to
          <UI.Select
            name="child_id"
            value={childId}
            onChange={({ target }) => selectTarget(kind, target.value)}
          >
            <UI.Option value="">All my riding children</UI.Option>
            {ownRiders.map((rider) => (
              <UI.Option key={rider.child_id} value={rider.child_id}>
                {rider.display_name}
              </UI.Option>
            ))}
          </UI.Select>
        </UI.Label>
      )}
      <UI.Label>
        Stop label
        <UI.Field
          name="stop_label"
          value={label}
          onChange={({ target }) => setLabel(target.value)}
          required
          maxLength={STOP_LIMITS.label}
          placeholder="e.g. Chen home"
          autoComplete="off"
        />
      </UI.Label>
      <UI.Label>
        Street address
        <UI.Field
          name="stop_address"
          value={address}
          onChange={({ target }) => setAddress(target.value)}
          required
          maxLength={STOP_LIMITS.address}
          placeholder="123 Maple St, Denver, CO"
          autoComplete="off"
        />
      </UI.Label>
      {homeAddress ? (
        <UI.Button
          className="secondary"
          onPress={() => setAddress(homeAddress)}
          style={{ alignSelf: "flex-start" }}
        >
          Use my home address
        </UI.Button>
      ) : null}
      <UI.Paragraph style={[plain, styles.small]}>
        Only joined families and the confirmed driver see this address.
      </UI.Paragraph>
    </CommandForm>
  );
}

function suggestionFallbackText(
  suggestion: Exclude<StopOrderSuggestion, { status: "ready" }>,
  kind: StopKind,
): string {
  switch (suggestion.status) {
    case "not-configured":
      return "Fastest-order suggestions aren’t configured on this server. You can still reorder stops manually with Move up and Move down.";
    case "addresses-unavailable":
      return "Enter complete street addresses for every stop to get a fastest-order suggestion. You can still reorder stops manually.";
    case "anchor-unavailable":
      return `Add a complete street address for the ride’s ${kind === "pickup" ? "drop-off destination" : "pickup location"} to compare two stops, or reorder them manually.`;
    case "rate-limited":
      return `Wait ${suggestion.retryAfterSeconds} seconds before requesting another route suggestion.`;
    case "too-many-stops":
      return "Route suggestions support up to 11 stops per leg. Reorder stops manually instead.";
    case "not-enough-stops":
      return "Add at least two stops to compare stop order.";
    default:
      return (
        suggestion.message ??
        "Route suggestions aren’t available right now. You can still reorder stops manually."
      );
  }
}

export function RideStopsPanel({
  rideId,
  stops,
  multiStopPickup,
  multiStopDropoff,
  familyId,
  familyName,
  ownRiders = [],
  familyNames,
  riderNames,
  canEditOwnStops,
  canReorder,
}: {
  rideId: string;
  stops: RideStop[];
  multiStopPickup: boolean;
  multiStopDropoff: boolean;
  familyId?: string;
  familyName?: string;
  ownRiders?: { child_id: string; display_name: string }[];
  familyNames: Map<string, string>;
  riderNames: Map<string, string>;
  canEditOwnStops: boolean;
  canReorder: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [statusMessage, setStatusMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const [suggestingKind, setSuggestingKind] = useState<StopKind | null>(null);
  const [suggestions, setSuggestions] = useState<
    Partial<Record<StopKind, StopOrderSuggestion>>
  >({});

  const pickupStops = stopsForKind(stops, "pickup");
  const dropoffStops = stopsForKind(stops, "dropoff");
  const ownStops = familyId
    ? stops.filter((stop) => stop.family_id === familyId)
    : [];

  const showPickup = multiStopPickup || pickupStops.length > 0;
  const showDropoff = multiStopDropoff || dropoffStops.length > 0;
  const hasAnySection = showPickup || showDropoff;

  if (!hasAnySection && !canEditOwnStops) return null;

  async function handleMove(
    kind: StopKind,
    kindStops: RideStop[],
    stopId: string,
    direction: "up" | "down",
  ) {
    const nextIds = moveStop(kindStops, stopId, direction);
    if (!nextIds || busy) return;
    setBusy(true);
    setErrorMessage("");
    setStatusMessage("");
    try {
      const result = await reorderRideStops(rideId, kind, nextIds);
      if (result.error) {
        setErrorMessage(result.error);
      } else {
        setSuggestions((current) => ({ ...current, [kind]: undefined }));
        setStatusMessage("Stop order updated.");
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleRemove(stopId: string) {
    if (busy) return;
    setBusy(true);
    setErrorMessage("");
    setStatusMessage("");
    try {
      const result = await removeRideStop(rideId, stopId);
      if (result.error) setErrorMessage(result.error);
      else setStatusMessage("Stop removed.");
    } finally {
      setBusy(false);
    }
  }

  async function handleSuggest(kind: StopKind) {
    if (busy || suggestingKind) return;
    setSuggestingKind(kind);
    setErrorMessage("");
    setStatusMessage("");
    try {
      const result = await suggestFastestStopOrder(rideId, kind);
      setSuggestions((current) => ({ ...current, [kind]: result }));
    } finally {
      setSuggestingKind(null);
    }
  }

  async function handleApplySuggestion(kind: StopKind, stopIds: string[]) {
    if (busy) return;
    setBusy(true);
    setErrorMessage("");
    setStatusMessage("");
    try {
      const result = await reorderRideStops(rideId, kind, stopIds);
      if (result.error) {
        setErrorMessage(result.error);
      } else {
        setSuggestions((current) => ({ ...current, [kind]: undefined }));
        setStatusMessage("Suggested stop order applied.");
      }
    } finally {
      setBusy(false);
    }
  }

  const sections: { kind: StopKind; title: string; list: RideStop[] }[] = [];
  if (showPickup) {
    sections.push({ kind: "pickup", title: "Pickup stops", list: pickupStops });
  }
  if (showDropoff) {
    sections.push({
      kind: "dropoff",
      title: "Drop-off stops",
      list: dropoffStops,
    });
  }

  const defaultKind: StopKind = showPickup
    ? "pickup"
    : showDropoff
      ? "dropoff"
      : "pickup";

  return (
    <UI.Section role="region" aria-label="Stops">
      <View style={stack}>
        <UI.Heading2 style={{ marginBottom: 0 }}>Stops</UI.Heading2>
        {!hasAnySection && canEditOwnStops && (
          <UI.Paragraph style={[plain, styles.small]}>
            Need separate addresses for families? Add your family’s pickup or drop-off stop to enable multi-stop for this ride.
          </UI.Paragraph>
        )}
        {errorMessage ? (
          <UI.Paragraph role="alert" style={plain}>
            {errorMessage}
          </UI.Paragraph>
        ) : null}
        {statusMessage ? (
          <UI.Paragraph role="status" aria-live="polite" style={plain}>
            {statusMessage}
          </UI.Paragraph>
        ) : null}

        {sections.map(({ kind, title, list }) => {
          const suggestion = suggestions[kind];
          const previewStops =
            suggestion?.status === "ready" && !suggestion.alreadyOptimal
              ? applySuggestedOrder(list, suggestion.suggestedStopIds)
              : null;
          const driveMinutes =
            suggestion?.status === "ready"
              ? formatDriveMinutes(suggestion.durationSeconds)
              : null;
          return (
            <View key={kind} style={{ gap: spacing.sm }}>
              <UI.Heading3 style={{ marginBottom: 0 }}>{title}</UI.Heading3>
              {list.length === 0 ? (
                <UI.Paragraph style={[plain, styles.small]}>
                  No {kind === "pickup" ? "pickup" : "drop-off"} stops added yet.
                  Joined families can add their own address.
                </UI.Paragraph>
              ) : (
                <UI.List style={{ marginVertical: 0 }}>
                  {list.map((stop, index) => {
                    const stopFamily =
                      familyNames.get(stop.family_id) ?? "Joined family";
                    const stopChild = stop.child_id
                      ? riderNames.get(stop.child_id)
                      : undefined;
                    const ownsStop = Boolean(
                      canEditOwnStops && familyId && stop.family_id === familyId,
                    );
                    return (
                      <UI.ListItem
                        key={stop.id}
                        style={{
                          paddingVertical: spacing.sm,
                          borderBottomWidth: index < list.length - 1 ? 1 : 0,
                          borderBottomColor: colors.line,
                          gap: spacing.xs,
                        }}
                      >
                        <UI.Strong>{`${index + 1}. ${stop.label}`}</UI.Strong>
                        <UI.Small style={{ color: colors.muted }}>
                          {stopChild
                            ? `${stopFamily} · ${stopChild}`
                            : stopFamily}
                        </UI.Small>
                        <UI.Paragraph style={plain}>{stop.address}</UI.Paragraph>
                        {(canReorder && list.length >= 2) || ownsStop ? (
                          <View style={[styles.actionRow, { marginTop: spacing.xs }]}>
                            {canReorder && list.length >= 2 && (
                              <>
                                <UI.Button
                                  className="secondary"
                                  disabled={busy || index === 0}
                                  aria-label={`Move ${stop.label} up`}
                                  onPress={() =>
                                    void handleMove(kind, list, stop.id, "up")
                                  }
                                >
                                  Move up
                                </UI.Button>
                                <UI.Button
                                  className="secondary"
                                  disabled={busy || index === list.length - 1}
                                  aria-label={`Move ${stop.label} down`}
                                  onPress={() =>
                                    void handleMove(kind, list, stop.id, "down")
                                  }
                                >
                                  Move down
                                </UI.Button>
                              </>
                            )}
                            {ownsStop && (
                              <UI.Button
                                className="quiet"
                                disabled={busy}
                                aria-label={`Remove ${stop.label}`}
                                onPress={() => void handleRemove(stop.id)}
                              >
                                Remove
                              </UI.Button>
                            )}
                          </View>
                        ) : null}
                      </UI.ListItem>
                    );
                  })}
                </UI.List>
              )}

              {canReorder && list.length >= 2 && (
                <View style={{ gap: spacing.sm }}>
                  <UI.Button
                    className="secondary"
                    disabled={busy || suggestingKind === kind}
                    aria-label={`Suggest fastest ${kind === "pickup" ? "pickup" : "drop-off"} order`}
                    onPress={() => void handleSuggest(kind)}
                    style={{ alignSelf: "flex-start" }}
                  >
                    {suggestingKind === kind
                      ? "Checking fastest order…"
                      : "Suggest fastest order"}
                  </UI.Button>

                  {suggestion && suggestion.status !== "ready" ? (
                    <UI.Paragraph role="status" aria-live="polite" style={plain}>
                      {suggestionFallbackText(suggestion, kind)}
                    </UI.Paragraph>
                  ) : null}

                  {suggestion?.status === "ready" && suggestion.alreadyOptimal ? (
                    <UI.Paragraph role="status" aria-live="polite" style={plain}>
                      {driveMinutes
                        ? `Stops are already in the fastest order (${driveMinutes}).`
                        : "Stops are already in the fastest order."}
                    </UI.Paragraph>
                  ) : null}

                  {previewStops ? (
                    <View
                      role="region"
                      aria-label="Suggested stop order"
                      style={{
                        padding: spacing.md,
                        borderRadius: radius.md,
                        borderWidth: 1,
                        borderColor: colors.line,
                        backgroundColor: colors.tint,
                        gap: spacing.sm,
                      }}
                    >
                      <UI.Strong>
                        {driveMinutes
                          ? `Suggested fastest order (${driveMinutes})`
                          : "Suggested fastest order"}
                      </UI.Strong>
                      <UI.Paragraph style={[plain, styles.small]}>
                        Review this order before applying. Nothing changes until you confirm.
                      </UI.Paragraph>
                      <UI.List style={{ marginVertical: 0 }}>
                        {previewStops.map((stop, idx) => (
                          <UI.ListItem key={stop.id} style={{ paddingVertical: 2 }}>
                            <UI.Paragraph style={plain}>
                              {`${idx + 1}. ${stop.label} — ${stop.address}`}
                            </UI.Paragraph>
                          </UI.ListItem>
                        ))}
                      </UI.List>
                      <View style={styles.actionRow}>
                        <UI.Button
                          disabled={busy}
                          onPress={() =>
                            void handleApplySuggestion(
                              kind,
                              previewStops.map((stop) => stop.id),
                            )
                          }
                        >
                          Apply suggested order
                        </UI.Button>
                        <UI.Button
                          className="secondary"
                          disabled={busy}
                          onPress={() =>
                            setSuggestions((current) => ({
                              ...current,
                              [kind]: undefined,
                            }))
                          }
                        >
                          Keep current order
                        </UI.Button>
                      </View>
                    </View>
                  ) : null}
                </View>
              )}
            </View>
          );
        })}

        {canEditOwnStops && familyId && (
          <View style={styles.actionRow}>
            <ActionDialog
              title={ownStops.length ? "Edit my stop" : "Add my stop"}
              triggerLabel={ownStops.length ? "Add or edit my stop" : "Add my stop"}
              tone="quiet"
              triggerStyle={{ paddingHorizontal: 0 }}
            >
              <FamilyStopForm
                key={`${rideId}|${familyId}|${stops.length}`}
                rideId={rideId}
                familyId={familyId}
                defaultKind={defaultKind}
                defaultLabel={familyName ?? ""}
                ownRiders={ownRiders}
                existingStops={ownStops}
              />
            </ActionDialog>
          </View>
        )}
      </View>
    </UI.Section>
  );
}
