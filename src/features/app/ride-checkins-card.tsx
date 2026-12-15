import { useState } from "react";
import { View } from "react-native";
import * as UI from "@/ui/elements";
import { colors, radius, spacing, styles } from "@/ui/styles";
import {
  RIDE_CHECKIN_MAX_NOTE_LENGTH,
  checkinAuthorRoleLabel,
  checkinLockMessage,
  checkinPresetLabel,
  formatCheckinTime,
  normalizeCheckinNote,
  quickCheckinPresets,
  validateCheckinDraft,
  type RideCheckinItem,
  type RideCheckinPreset,
} from "@/lib/ride-checkins";
import {
  RideCheckinAccessError,
  usePostRideCheckin,
  useRideCheckins,
} from "@/services/ride-checkins";
import { Icon, StatusBadge } from "./presentation";

const plain = { marginVertical: 0 } as const;
const cardTitle = { marginBottom: 0 } as const;

function presetTone(preset: RideCheckinPreset) {
  return preset === "running_5_late" || preset === "running_10_late"
    ? ("open" as const)
    : preset === "arrived_pickup" || preset === "arrived_dropoff"
      ? ("set" as const)
      : ("neutral" as const);
}

function checkinMeta(item: RideCheckinItem, timezone: string) {
  const who = item.is_you ? `${item.author_name} (You)` : item.author_name;
  const role = checkinAuthorRoleLabel(item.author_role);
  const when = formatCheckinTime(item.created_at, timezone);
  return [who, role, when].filter(Boolean).join(" · ");
}

export function RideCheckinBanner({
  rideId,
  timezone,
  enabled,
}: {
  rideId: string;
  timezone: string;
  enabled: boolean;
}) {
  const query = useRideCheckins(rideId, enabled);
  const latest = query.data?.latest;
  if (!enabled || !latest) return null;

  const late =
    latest.preset === "running_5_late" || latest.preset === "running_10_late";
  return (
    <UI.Section
      role="region"
      aria-label="Latest check-in"
      style={{
        marginTop: 0,
        marginBottom: spacing.md,
        backgroundColor: late ? colors.sunWash : colors.skyWash,
        borderColor: late ? colors.sun : colors.sky,
        borderWidth: 1,
      }}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: spacing.xs,
        }}
      >
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: spacing.xs,
          }}
        >
          <Icon
            name={late ? "clock" : "check"}
            size={16}
            color={late ? colors.sunInk : colors.blue}
          />
          <UI.Strong style={{ color: colors.ink }}>
            {`Latest check-in: ${checkinPresetLabel(latest.preset)}`}
          </UI.Strong>
        </View>
        <UI.Small style={{ color: colors.ink }}>
          {checkinMeta(latest, timezone)}
        </UI.Small>
      </View>
      {latest.note && (
        <UI.Paragraph style={[plain, { color: colors.ink, marginTop: spacing.xs }]}>
          {latest.note}
        </UI.Paragraph>
      )}
    </UI.Section>
  );
}

export function RideCheckinsPanel({
  rideId,
  timezone,
  enabled,
}: {
  rideId: string;
  timezone: string;
  enabled: boolean;
}) {
  const query = useRideCheckins(rideId, enabled);
  const post = usePostRideCheckin(rideId);
  const [note, setNote] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  if (!enabled) return null;
  if (query.error instanceof RideCheckinAccessError) return null;

  const snapshot = query.data;
  const locked = snapshot?.locked ?? false;
  const canPost = Boolean(snapshot?.can_post && !locked);
  const items = snapshot?.items ?? [];
  const trimmedNote = normalizeCheckinNote(note);

  async function submit(preset: RideCheckinPreset) {
    setValidationError(null);
    setStatusMessage(null);
    const checked = validateCheckinDraft(preset, note);
    if (!checked.ok) {
      setValidationError(checked.error);
      return;
    }
    try {
      await post.mutateAsync({ preset: checked.preset, note: checked.note });
      setNote("");
      setStatusMessage(`Posted: ${checkinPresetLabel(checked.preset)}`);
    } catch {
      // Handled via post.error alert below.
    }
  }

  return (
    <UI.Section role="region" aria-label="Day-of check-ins">
      <View style={{ gap: spacing.md }}>
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: spacing.xs,
          }}
        >
          <UI.Heading2 style={cardTitle}>Day-of check-ins</UI.Heading2>
          {locked && (
            <StatusBadge tone="neutral">Locked</StatusBadge>
          )}
        </View>

        {query.isPending ? (
          <UI.Paragraph style={[plain, { color: colors.muted }]}>
            Loading check-ins…
          </UI.Paragraph>
        ) : query.isError ? (
          <View style={{ gap: spacing.sm }}>
            <UI.Paragraph role="alert" style={plain}>
              {query.error.message}
            </UI.Paragraph>
            <View style={styles.actionRow}>
              <UI.Button
                className="secondary"
                onPress={() => void query.refetch()}
              >
                Try loading check-ins again
              </UI.Button>
            </View>
          </View>
        ) : (
          <>
            {locked ? (
              <UI.Paragraph role="status" style={plain}>
                {checkinLockMessage(snapshot?.lock_reason ?? null)}
              </UI.Paragraph>
            ) : canPost ? (
              <View style={{ gap: spacing.sm }}>
                <UI.Paragraph style={[plain, { color: colors.muted }]}>
                  Share a quick day-of update with the driver and joined parents.
                </UI.Paragraph>
                <View style={styles.actionRow}>
                  {quickCheckinPresets.map((preset) => (
                    <UI.Button
                      key={preset}
                      className="secondary"
                      disabled={post.isPending}
                      onPress={() => void submit(preset)}
                    >
                      {checkinPresetLabel(preset)}
                    </UI.Button>
                  ))}
                </View>

                <View style={{ gap: spacing.xs }}>
                  <UI.Label>
                    Short status note (optional)
                    <UI.Field
                      name="checkin_note"
                      value={note}
                      maxLength={RIDE_CHECKIN_MAX_NOTE_LENGTH}
                      placeholder="Add a short note (max 160 characters)"
                      onChange={(event) => {
                        setNote(event.target.value);
                        setValidationError(null);
                      }}
                    />
                  </UI.Label>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: spacing.sm,
                    }}
                  >
                    <UI.Small style={{ color: colors.muted }}>
                      {`${note.length}/${RIDE_CHECKIN_MAX_NOTE_LENGTH} characters`}
                    </UI.Small>
                    <UI.Button
                      className="secondary"
                      disabled={post.isPending || !trimmedNote}
                      onPress={() => void submit("custom_note")}
                    >
                      Post status note
                    </UI.Button>
                  </View>
                </View>

                {validationError && (
                  <UI.Paragraph role="alert" style={plain}>
                    {validationError}
                  </UI.Paragraph>
                )}
                {post.isError && (
                  <UI.Paragraph role="alert" style={plain}>
                    {post.error.message}
                  </UI.Paragraph>
                )}
                {statusMessage && !post.isError && !validationError && (
                  <UI.Paragraph role="status" style={plain}>
                    {statusMessage}
                  </UI.Paragraph>
                )}
              </View>
            ) : null}

            <View style={{ gap: spacing.xs }}>
              <UI.Heading3 style={{ marginBottom: 0 }}>
                Check-in timeline
              </UI.Heading3>
              {items.length === 0 ? (
                <UI.Paragraph style={[plain, { color: colors.muted }]}>
                  No check-ins yet.
                </UI.Paragraph>
              ) : (
                <UI.List
                  aria-label="Check-in timeline"
                  style={{ marginVertical: 0, gap: spacing.sm }}
                >
                  {items.map((item) => (
                    <UI.ListItem
                      key={item.id}
                      style={{
                        borderWidth: 1,
                        borderColor: colors.line,
                        borderRadius: radius.sm,
                        padding: spacing.sm,
                        backgroundColor: colors.surface,
                      }}
                    >
                      <View style={{ gap: 4 }}>
                        <View
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            flexWrap: "wrap",
                            gap: spacing.xs,
                          }}
                        >
                          <StatusBadge tone={presetTone(item.preset)}>
                            {checkinPresetLabel(item.preset)}
                          </StatusBadge>
                          <UI.Small style={{ color: colors.muted }}>
                            {checkinMeta(item, timezone)}
                          </UI.Small>
                        </View>
                        {item.note && (
                          <UI.Paragraph style={[plain, { color: colors.ink }]}>
                            {item.note}
                          </UI.Paragraph>
                        )}
                      </View>
                    </UI.ListItem>
                  ))}
                </UI.List>
              )}
            </View>
          </>
        )}
      </View>
    </UI.Section>
  );
}
