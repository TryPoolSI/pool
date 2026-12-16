import { useState } from "react";
import { useRouter } from "expo-router";
import { View, useWindowDimensions } from "react-native";
import {
  isNotificationMode,
  isReminderLead,
  notificationGroups,
  notificationPath,
  type NotificationMode,
  type PreRideReminderSettings,
  type ReminderLead,
  type Topic,
} from "@/lib/notifications";
import { reconcileDevicePushState } from "@/lib/push";
import {
  useNotificationPreferences,
  useSaveNotificationPreferences,
} from "@/services/notifications";
import {
  useDevicePushState,
  useDisableDevicePush,
  useEnableDevicePush,
  usePushDevices,
  useRemovePushDevice,
} from "@/services/push";
import { useSession } from "@/services/session";
import * as UI from "@/ui/elements";
import { colors, spacing, styles } from "@/ui/styles";
import { PageHeading } from "../presentation";

const options = [
  { value: "on", label: "On" },
  { value: "quiet", label: "Quiet" },
  { value: "off", label: "Off" },
];

const reminderOptions = [
  { value: "off", label: "Off" },
  { value: "15m", label: "15 min" },
  { value: "30m", label: "30 min" },
  { value: "60m", label: "60 min" },
];

const reminderControls = [
  {
    id: "driver",
    field: "driver_reminder",
    name: "When I’m driving",
    example:
      "Default 30 min before pickup when you’re the confirmed driver.",
  },
  {
    id: "family",
    field: "family_reminder",
    name: "When my family is riding",
    example: "Opt in for a reminder before rides your family has joined.",
  },
] as const;

function ReminderControl({
  control,
  value,
  disabled,
  onChange,
}: {
  control: (typeof reminderControls)[number];
  value: ReminderLead;
  disabled: boolean;
  onChange: (lead: ReminderLead) => void;
}) {
  const { fontScale } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  return (
    <View
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={{ gap: spacing.xs }}
    >
      <UI.Strong>{control.name}</UI.Strong>
      <UI.Small>{control.example}</UI.Small>
      <UI.Choice
        name={control.field}
        aria-label={control.name}
        options={reminderOptions}
        value={value}
        stacked={width < 260 * fontScale}
        announceGroup
        disabled={disabled}
        onChange={({ target }) => {
          if (isReminderLead(target.value)) onChange(target.value);
        }}
      />
    </View>
  );
}

function TopicControl({
  topic,
  value,
  disabled,
  onChange,
}: {
  topic: { id: Topic; name: string; example: string; note?: string };
  value: NotificationMode;
  disabled: boolean;
  onChange: (mode: NotificationMode) => void;
}) {
  const { fontScale } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  return (
    <View
      onLayout={(event) => setWidth(event.nativeEvent.layout.width)}
      style={{ gap: spacing.xs }}
    >
      <UI.Strong>{topic.name}</UI.Strong>
      <UI.Small>{topic.example}</UI.Small>
      <UI.Choice
        name={topic.id}
        aria-label={topic.name}
        options={options}
        value={value}
        stacked={width < 180 * fontScale}
        announceGroup
        disabled={disabled}
        onChange={({ target }) => {
          if (isNotificationMode(target.value)) onChange(target.value);
        }}
      />
      {topic.note && <UI.Small>{topic.note}</UI.Small>}
    </View>
  );
}

function PushDevicesSection() {
  const devices = usePushDevices();
  const deviceState = useDevicePushState();
  const enablePush = useEnableDevicePush();
  const disablePush = useDisableDevicePush();
  const removeDevice = useRemovePushDevice();
  const [statusMessage, setStatusMessage] = useState("");
  const [errorMessage, setErrorMessage] = useState("");
  const effectiveDeviceState = reconcileDevicePushState(
    deviceState.data,
    devices.data,
  );
  const busy =
    enablePush.isPending || disablePush.isPending || removeDevice.isPending;

  return (
    <UI.Section
      aria-label="Push alerts on your devices"
      style={{ maxWidth: styles.form.maxWidth, gap: spacing.sm }}
    >
      <UI.Heading2 style={{ marginBottom: 0 }}>
        Push alerts on your devices
      </UI.Heading2>
      <UI.Paragraph style={{ marginVertical: 0 }}>
        Push alerts follow your On topics below. Quiet and Off topics stay
        inside Pool. Alerts never include child names or exact addresses.
      </UI.Paragraph>
      {effectiveDeviceState?.status === "available" && (
        <UI.Button
          className="secondary"
          disabled={busy}
          busy={enablePush.isPending}
          onPress={async () => {
            setStatusMessage("");
            setErrorMessage("");
            try {
              const saved = await enablePush.mutateAsync();
              setStatusMessage(
                `Push alerts turned on for ${saved.device_label}.`,
              );
            } catch (error) {
              setErrorMessage(
                error instanceof Error
                  ? error.message
                  : "Pool couldn’t turn on push alerts on this device.",
              );
            }
          }}
        >
          {enablePush.isPending
            ? "Turning on…"
            : "Turn on push on this device"}
        </UI.Button>
      )}
      {effectiveDeviceState?.status === "enabled" && (
        <UI.Box style={{ gap: spacing.xs }}>
          <UI.Small style={{ color: colors.blue }}>
            Push alerts are on for this device.
          </UI.Small>
          <UI.Button
            className="secondary"
            disabled={busy}
            busy={disablePush.isPending}
            onPress={async () => {
              setStatusMessage("");
              setErrorMessage("");
              try {
                await disablePush.mutateAsync();
                setStatusMessage("Push alerts turned off on this device.");
              } catch (error) {
                setErrorMessage(
                  error instanceof Error
                    ? error.message
                    : "Pool couldn’t turn off push alerts on this device.",
                );
              }
            }}
          >
            {disablePush.isPending
              ? "Turning off…"
              : "Turn off push on this device"}
          </UI.Button>
        </UI.Box>
      )}
      {effectiveDeviceState?.status === "denied" && (
        <UI.Small>
          Notifications are blocked for Pool in your browser settings. Allow
          notifications there, then reload this page to turn them on.
        </UI.Small>
      )}
      {effectiveDeviceState?.status === "not-configured" && (
        <UI.Small>
          Web push alerts aren’t configured for this Pool site yet.
        </UI.Small>
      )}
      {effectiveDeviceState?.status === "unsupported" && (
        <UI.Small>
          Push alerts aren’t supported in this browser. You’ll still see
          everything in Notifications.
        </UI.Small>
      )}
      {effectiveDeviceState?.status === "native-build-required" && (
        <UI.Small>
          Push alerts on iPhone require a signed TestFlight or App Store build.
        </UI.Small>
      )}
      {statusMessage ? (
        <UI.Paragraph role="status" style={{ marginVertical: 0 }}>
          {statusMessage}
        </UI.Paragraph>
      ) : null}
      {errorMessage ? (
        <UI.Small style={{ color: colors.coralInk }}>{errorMessage}</UI.Small>
      ) : null}
      {devices.isPending && <UI.Small>Checking your registered devices…</UI.Small>}
      {devices.isError && (
        <UI.Small style={{ color: colors.coralInk }}>
          {devices.error.message}
        </UI.Small>
      )}
      {devices.data && devices.data.length > 0 && (
        <UI.Box style={{ gap: spacing.xs, marginTop: spacing.xs }}>
          <UI.Strong>Registered devices</UI.Strong>
          <UI.List>
            {devices.data.map((device) => (
              <UI.ListItem
                key={device.id}
                style={[
                  styles.row,
                  {
                    justifyContent: "space-between",
                    flexWrap: "wrap",
                    paddingVertical: spacing.xs,
                  },
                ]}
              >
                <UI.Box>
                  <UI.Strong>{device.device_label}</UI.Strong>
                  <UI.Small>
                    {device.platform === "ios" ? "iOS" : "Web"}
                  </UI.Small>
                </UI.Box>
                <UI.Button
                  className="quiet"
                  aria-label={`Remove ${device.device_label}`}
                  disabled={busy}
                  onPress={async () => {
                    setStatusMessage("");
                    setErrorMessage("");
                    try {
                      await removeDevice.mutateAsync(device.id);
                      setStatusMessage(`Removed ${device.device_label}.`);
                    } catch (error) {
                      setErrorMessage(
                        error instanceof Error
                          ? error.message
                          : "Pool couldn’t remove that device.",
                      );
                    }
                  }}
                >
                  Remove
                </UI.Button>
              </UI.ListItem>
            ))}
          </UI.List>
        </UI.Box>
      )}
    </UI.Section>
  );
}

function NotificationSettingsForm() {
  const preferences = useNotificationPreferences();
  const save = useSaveNotificationPreferences();
  const router = useRouter();
  const [edits, setEdits] = useState<Partial<Record<Topic, NotificationMode>>>(
    {},
  );
  const [reminderEdits, setReminderEdits] = useState<
    Partial<PreRideReminderSettings>
  >({});
  const [baseVersion, setBaseVersion] = useState<number>();
  const [confirmation, setConfirmation] = useState("");
  const [conflict, setConflict] = useState(false);
  const data = preferences.data;
  const settings = data ? { ...data.settings, ...edits } : undefined;
  const reminders = data ? { ...data.reminders, ...reminderEdits } : undefined;
  const hasEdits =
    Object.keys(edits).length > 0 || Object.keys(reminderEdits).length > 0;

  return (
    <>
      <PageHeading title="Notification settings">
        Your settings follow this account across devices and control
        notifications inside Pool.
      </PageHeading>
      <UI.Section style={{ maxWidth: styles.form.maxWidth }}>
        <UI.Paragraph style={{ marginTop: 0 }}>
          <UI.Strong>On</UI.Strong> shows in Notifications, the bell and
          relevant previews.
        </UI.Paragraph>
        <UI.Paragraph>
          <UI.Strong>Quiet</UI.Strong> shows only in Notifications.
        </UI.Paragraph>
        <UI.Paragraph style={{ marginBottom: 0 }}>
          <UI.Strong>Off</UI.Strong> hides these notifications. You can still
          act on the ride or invitation.
        </UI.Paragraph>
      </UI.Section>
      <PushDevicesSection />
      {preferences.isPending && (
        <UI.Loading>Loading notification settings…</UI.Loading>
      )}
      {preferences.isError && (
        <UI.Section>
          <UI.Paragraph role="alert">{preferences.error.message}</UI.Paragraph>
          <UI.Button onPress={() => void preferences.refetch()}>
            Try again
          </UI.Button>
        </UI.Section>
      )}
      {data && settings && reminders && (
        <>
          <UI.Section
            style={{ maxWidth: styles.form.maxWidth, gap: spacing.md }}
          >
            <UI.Heading2 style={{ marginBottom: 0 }}>
              Pre-ride reminders
            </UI.Heading2>
            <UI.Small>
              Reminders only name the general route, never street addresses or
              child names.
            </UI.Small>
            {reminderControls.map((control) => (
              <ReminderControl
                key={control.id}
                control={control}
                value={reminders[control.id]}
                disabled={save.isPending}
                onChange={(lead) => {
                  setConfirmation("");
                  setBaseVersion((previous) => previous ?? data.version);
                  setReminderEdits((previous) => ({
                    ...previous,
                    [control.id]: lead,
                  }));
                }}
              />
            ))}
          </UI.Section>
          {notificationGroups.map((group) => (
            <UI.Section
              key={group.title}
              style={{ maxWidth: styles.form.maxWidth, gap: spacing.md }}
            >
              <UI.Heading2 style={{ marginBottom: 0 }}>
                {group.title}
              </UI.Heading2>
              {group.topics.map((topic) => (
                <TopicControl
                  key={topic.id}
                  topic={topic}
                  value={settings[topic.id]}
                  disabled={save.isPending}
                  onChange={(mode) => {
                    setConfirmation("");
                    setBaseVersion((previous) => previous ?? data.version);
                    setEdits((previous) => ({ ...previous, [topic.id]: mode }));
                  }}
                />
              ))}
            </UI.Section>
          ))}
          <UI.Section
            style={{ maxWidth: styles.form.maxWidth, gap: spacing.sm }}
          >
            {conflict && (
              <UI.Paragraph role="alert">
                Your settings changed on another device. Your choices are still
                here. Review them and save again.
              </UI.Paragraph>
            )}
            {save.isError && (
              <UI.Paragraph role="alert">{save.error.message}</UI.Paragraph>
            )}
            {confirmation && (
              <UI.Paragraph role="status">{confirmation}</UI.Paragraph>
            )}
            <UI.Button
              className="quiet"
              disabled={save.isPending}
              onPress={() => {
                setConfirmation("");
                setBaseVersion((previous) => previous ?? data.version);
                setEdits(data.defaults);
                setReminderEdits(data.reminder_defaults);
              }}
            >
              Restore recommended settings
            </UI.Button>
            <UI.Box style={[styles.row, { flexWrap: "wrap" }]}>
              <UI.Button
                className="primary"
                disabled={!hasEdits || save.isPending}
                busy={save.isPending}
                onPress={async () => {
                  setConfirmation("");
                  try {
                    const result = await save.mutateAsync({
                      settings,
                      reminders,
                      version: baseVersion ?? data.version,
                    });
                    setConflict(result.conflict);
                    setBaseVersion(
                      result.conflict ? result.version : undefined,
                    );
                    if (!result.conflict) {
                      setEdits({});
                      setReminderEdits({});
                      setConfirmation("Notification settings saved.");
                    }
                  } catch {
                    // The mutation displays the failure beside Save and keeps the draft.
                  }
                }}
              >
                {save.isPending ? "Saving…" : "Save"}
              </UI.Button>
              <UI.Button
                disabled={save.isPending}
                onPress={() =>
                  router.canGoBack()
                    ? router.back()
                    : router.replace(notificationPath)
                }
              >
                Cancel
              </UI.Button>
            </UI.Box>
          </UI.Section>
        </>
      )}
    </>
  );
}

export default function NotificationSettingsPage() {
  const { user } = useSession();
  return <NotificationSettingsForm key={user?.id} />;
}
