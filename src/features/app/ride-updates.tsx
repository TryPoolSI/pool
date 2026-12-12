import { View } from "react-native";
import * as UI from "@/ui/elements";
import Link from "@/ui/link";
import { rideTimeShort } from "@/lib/rides";
import {
  notificationDestination,
  notificationPath,
  notificationUpdateWords,
} from "@/lib/notifications";
import {
  useNotificationSummary,
  useReadNotifications,
} from "@/services/notifications";
import { colors, spacing, styles } from "@/ui/styles";
import { Icon } from "./presentation";

const windowInDays = 3;

export function RideUpdates() {
  const updates = useNotificationSummary()?.home_updates ?? [];
  const read = useReadNotifications();
  if (!updates.length) return null;
  return (
    <>
      <UI.Box
        role="region"
        aria-label="What changed"
        style={{ marginTop: spacing.md }}
      >
        <UI.Box className="section-head">
          <UI.Box>
            <UI.Heading2 style={{ marginBottom: 0 }}>What changed</UI.Heading2>
            <UI.Small className="section-caption">{`Last ${windowInDays} days`}</UI.Small>
          </UI.Box>
        </UI.Box>
        <UI.Section className="panel" style={{ marginTop: 0 }}>
          <UI.List className="link-list" style={{ marginVertical: 0 }}>
            {updates.map((item) => {
              const change = notificationUpdateWords(item);
              const destination = notificationDestination(item);
              if (!destination || !item.starts_at || !item.timezone)
                return null;
              const ride = `${rideTimeShort(item.starts_at, item.timezone)} · ${item.pickup_summary} → ${item.destination_summary}`;
              return (
                <UI.ListItem key={item.key}>
                  <Link
                    href={destination}
                    onClick={() => {
                      if (item.unread) read.mutate({ p_keys: [item.version] });
                    }}
                    aria-label={`${change.text}. ${ride}`}
                    style={{ alignSelf: "stretch" }}
                  >
                    <UI.Box className={change.open ? "task-icon" : "team-icon"}>
                      <Icon
                        name={change.icon}
                        color={change.open ? colors.sunInk : colors.ink}
                      />
                    </UI.Box>
                    <View style={{ flex: 1 }}>
                      <UI.Strong>{change.text}</UI.Strong>
                      <UI.Small style={[styles.small, { color: colors.muted }]}>
                        {ride}
                      </UI.Small>
                    </View>
                    <Icon name="chevron-right" size={18} color={colors.muted} />
                  </Link>
                </UI.ListItem>
              );
            })}
          </UI.List>
        </UI.Section>
      </UI.Box>
      <Link className="text-link" href={notificationPath}>
        View notifications
        <Icon name="arrow-right" size={16} color={colors.blue} />
      </Link>
      {read.isError && read.variables && (
        <>
          <UI.Paragraph role="alert">{read.error.message}</UI.Paragraph>
          <UI.Button
            onPress={() => {
              if (read.variables) read.mutate(read.variables);
            }}
          >
            Try marking read again
          </UI.Button>
        </>
      )}
    </>
  );
}
