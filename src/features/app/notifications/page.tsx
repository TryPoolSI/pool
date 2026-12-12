import { useSession } from "@/services/session";
import {
  useNotificationSection,
  useReadNotifications,
} from "@/services/notifications";
import {
  actionCopy,
  notificationDestination,
  notificationSettingsPath,
  notificationUpdateWords,
  type ActionCard,
  type UpdateCard,
} from "@/lib/notifications";
import { deviceTimezone, rideTimeShort, rideWhen } from "@/lib/rides";
import Link from "@/ui/link";
import * as UI from "@/ui/elements";
import { colors, spacing, styles } from "@/ui/styles";
import { Icon, PageHeading } from "../presentation";

function RideContext({ card }: { card: ActionCard | UpdateCard }) {
  if (!(card.starts_at && card.ends_at && card.timezone)) return null;
  return (
    <>
      <UI.Strong>
        {card.pickup_summary} → {card.destination_summary}
      </UI.Strong>
      <UI.Small>
        {rideWhen(card.starts_at, card.ends_at, card.timezone)}
      </UI.Small>
      {card.circle_name && <UI.Small>{card.circle_name}</UI.Small>}
    </>
  );
}

function ResponsibilityCard({ card }: { card: ActionCard }) {
  const destination = notificationDestination(card);
  return (
    <UI.ListItem style={{ paddingVertical: spacing.md }}>
      <UI.Box style={{ gap: spacing.xs, width: "100%" }}>
        <RideContext card={card} />
        {card.invitation_id && (
          <UI.Strong>
            {card.invitation_kind === "circle" ? "Join circle" : "Join family"}{" "}
            · {card.scope_name}
          </UI.Strong>
        )}
        {card.who && <UI.Small>Invited by {card.who}</UI.Small>}
        {card.responsibilities.map(({ kind, quantity }) => (
          <UI.Inline key={kind}>
            {actionCopy[kind]}
            {quantity > 1 ? ` (${quantity} children)` : ""}
          </UI.Inline>
        ))}
        {destination && (
          <Link className="text-link" href={destination}>
            {card.invitation_id ? "Review invitation" : "Open ride"}
            <Icon name="arrow-right" size={16} color={colors.blue} />
          </Link>
        )}
      </UI.Box>
    </UI.ListItem>
  );
}

function UpdatesCard({
  card,
  onRead,
  busy,
}: {
  card: UpdateCard;
  onRead: (version: string) => void;
  busy: boolean;
}) {
  const destination = notificationDestination(card);
  const change = notificationUpdateWords(card);
  return (
    <UI.ListItem style={{ paddingVertical: spacing.md }}>
      <UI.Box style={{ gap: spacing.xs, width: "100%" }}>
        <UI.Box style={styles.row}>
          <Icon name={change.icon} />
          <UI.Strong style={{ flex: 1 }}>{change.text}</UI.Strong>
          {card.unread && (
            <UI.Small style={{ color: colors.blue }}>Unread</UI.Small>
          )}
        </UI.Box>
        <UI.Small>{rideTimeShort(card.occurred_at, deviceTimezone())}</UI.Small>
        <RideContext card={card} />
        {destination ? (
          <Link
            className="text-link"
            href={destination}
            onClick={() => {
              if (card.unread && !busy) onRead(card.version);
            }}
          >
            {card.ride_id
              ? "Open ride"
              : card.circle_id
                ? "Open circle"
                : "Open family"}
            <Icon name="arrow-right" size={16} color={colors.blue} />
          </Link>
        ) : (
          card.unread && (
            <UI.Button
              className="quiet"
              disabled={busy}
              onPress={() => onRead(card.version)}
            >
              Mark read
            </UI.Button>
          )
        )}
      </UI.Box>
    </UI.ListItem>
  );
}

function InboxSection({ section }: { section: "actions" | "updates" }) {
  const query = useNotificationSection(section);
  const read = useReadNotifications();
  const updates = section === "updates";
  const title = updates ? "Updates" : "Needs you";
  const first = query.pages?.[0];
  const last = query.pages?.at(-1);
  const items = query.pages?.flatMap((page) => page.items) ?? [];
  return (
    <UI.Section role="region" aria-label={title}>
      <UI.Box className="section-head">
        <UI.Heading2 style={{ marginBottom: 0 }}>{title}</UI.Heading2>
        {first && (
          <UI.Small>
            {first.total}{" "}
            {first.total === 1
              ? updates
                ? "update"
                : "action"
              : updates
                ? "updates"
                : "actions"}
          </UI.Small>
        )}
      </UI.Box>
      {query.isPending && (
        <UI.Loading>
          {updates ? "Loading updates…" : "Loading actions…"}
        </UI.Loading>
      )}
      {query.isError && (
        <>
          <UI.Paragraph role="alert">{query.error.message}</UI.Paragraph>
          <UI.Button onPress={() => void query.refetch()}>Try again</UI.Button>
        </>
      )}
      {updates && first?.snapshot && (
        <UI.Button
          className="quiet"
          disabled={read.isPending}
          busy={
            read.isPending &&
            Boolean(read.variables && "p_snapshot" in read.variables)
          }
          onPress={() => read.mutate({ p_snapshot: first.snapshot! })}
        >
          Mark all updates read
        </UI.Button>
      )}
      {read.isError && (
        <>
          <UI.Paragraph role="alert">{read.error.message}</UI.Paragraph>
          <UI.Button
            onPress={() => {
              if (read.variables && "p_keys" in read.variables)
                read.mutate(read.variables);
              else {
                read.reset();
                void query.refetch();
              }
            }}
          >
            {read.variables && "p_keys" in read.variables
              ? "Try marking read again"
              : "Reload updates"}
          </UI.Button>
        </>
      )}
      {first && !items.length && (
        <UI.Paragraph>
          {updates ? "There are no recent updates." : "You’re all caught up."}
        </UI.Paragraph>
      )}
      {items.length > 0 && (
        <UI.List className="link-list">
          {items.map((card) =>
            "responsibilities" in card ? (
              <ResponsibilityCard key={card.key} card={card} />
            ) : (
              <UpdatesCard
                key={card.key}
                card={card}
                busy={read.isPending}
                onRead={(version) => read.mutate({ p_keys: [version] })}
              />
            ),
          )}
        </UI.List>
      )}
      {last?.next_cursor && (
        <UI.Button
          aria-label={updates ? "Show more updates" : "Show more actions"}
          disabled={query.isFetching}
          busy={query.isFetchingNextPage}
          onPress={() => void query.fetchNextPage()}
        >
          Show more
        </UI.Button>
      )}
    </UI.Section>
  );
}

export default function NotificationsPage() {
  const { user } = useSession();
  return (
    <UI.Box key={user?.id}>
      <PageHeading
        title="Notifications"
        action={
          <Link className="text-link" href={notificationSettingsPath}>
            Notification settings
            <Icon name="arrow-right" size={16} color={colors.blue} />
          </Link>
        }
      />
      <InboxSection section="actions" />
      <InboxSection section="updates" />
    </UI.Box>
  );
}
