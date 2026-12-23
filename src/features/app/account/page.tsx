import { useWindowDimensions } from "react-native";
import {
  CALENDAR_SYNC_PATH,
  CONNECTED_AGENTS_PATH,
  RIDE_PLANNING_PATH,
} from "@/lib/auth/paths";
import * as UI from "@/ui/elements";
import { CommandForm, Fields } from "@/ui/command-form";
import Link from "@/ui/link";
import { colors, spacing, styles } from "@/ui/styles";
import { useActiveFamily } from "@/services/active-family";
import {
  ACCOUNT_DETAIL_LIMITS,
  saveAccountDetails,
  useAccountDetails,
} from "@/services/account-details";
import { requestEmailChange } from "@/services/auth";
import { notificationSettingsPath } from "@/lib/notifications";
import { useSession } from "@/services/session";
import { FamilyMembershipStatus } from "../family-membership-status";
import { PersonalCodeCard } from "../personal-code-card";
import { ActionDialog, PageHeading } from "../presentation";
import { PendingInvitationsBanner } from "../pending-invitations-banner";

const cardStyle = { maxWidth: styles.form.maxWidth, width: "100%" } as const;

function DetailRow({
  label,
  value,
  emptyLabel,
}: {
  label: string;
  value: string;
  emptyLabel: string;
}) {
  return (
    <UI.Box
      style={{
        paddingVertical: spacing.md,
        borderTopWidth: 1,
        borderTopColor: colors.line,
        gap: 2,
      }}
    >
      <UI.Small style={{ color: colors.muted, fontWeight: "600" }}>
        {label}
      </UI.Small>
      {value ? (
        <UI.Strong>{value}</UI.Strong>
      ) : (
        <UI.Paragraph style={{ marginVertical: 0 }}>{emptyLabel}</UI.Paragraph>
      )}
    </UI.Box>
  );
}

export default function Account() {
  const membership = useActiveFamily();
  const details = useAccountDetails();
  const { user } = useSession();
  const { width } = useWindowDimensions();
  const family = membership.data;
  const wide = width <= 650 ? ({ alignSelf: "stretch" } as const) : undefined;
  if (!user) return null;

  return (
    <>
      <PageHeading title="Account" />
      {!family && <FamilyMembershipStatus membership={membership} />}
      <PendingInvitationsBanner />

      <UI.Section style={cardStyle}>
        <UI.Heading2>Ride planning</UI.Heading2>
        <UI.Paragraph style={{ marginTop: 0 }}>
          Set your suggested return pickup time and who to preselect when you reuse a ride.
        </UI.Paragraph>
        <Link className="text-link" href={RIDE_PLANNING_PATH}>
          Ride planning preferences
        </Link>
      </UI.Section>

      <UI.Section style={cardStyle}>
        <UI.Heading2>Calendar sync</UI.Heading2>
        <UI.Paragraph style={{ marginTop: 0 }}>
          Subscribe from Google, Apple, or Outlook using coarse, privacy-safe carpool summaries.
        </UI.Paragraph>
        <Link className="text-link" href={CALENDAR_SYNC_PATH}>
          Calendar sync settings
        </Link>
      </UI.Section>

      <UI.Section style={cardStyle}>
        <UI.Heading2>Connected agents</UI.Heading2>
        <UI.Paragraph style={{ marginTop: 0 }}>
          Manage expiring, read-only schedule connections and review recent access.
        </UI.Paragraph>
        <Link className="text-link" href={CONNECTED_AGENTS_PATH}>
          Connected agents
        </Link>
      </UI.Section>

      <UI.Section style={cardStyle}>
        <UI.Box className="section-head">
          <UI.Heading2 style={{ marginBottom: 0 }}>Your details</UI.Heading2>
          {details.data ? (
            <ActionDialog
              key={user.id}
              title="Edit details"
              tone="secondary"
              compact
              resetOnOpen
            >
              <CommandForm
                action={(values) => saveAccountDetails(user.id, values)}
                label="Save details"
              >
                <UI.Label>
                  Name
                  <UI.Field
                    name="display_name"
                    required
                    maxLength={ACCOUNT_DETAIL_LIMITS.displayName}
                    autoComplete="name"
                    defaultValue={details.data.displayName}
                  />
                </UI.Label>
                <UI.Label>
                  Phone number (optional)
                  <UI.Field
                    type="tel"
                    name="phone"
                    maxLength={ACCOUNT_DETAIL_LIMITS.phone}
                    autoComplete="tel"
                    defaultValue={details.data.phone}
                  />
                </UI.Label>
                <UI.Label>
                  Home address (optional)
                  <UI.Field
                    name="home_address"
                    maxLength={ACCOUNT_DETAIL_LIMITS.homeAddress}
                    autoComplete="street-address"
                    multiline
                    numberOfLines={3}
                    defaultValue={details.data.homeAddress}
                  />
                </UI.Label>
              </CommandForm>
            </ActionDialog>
          ) : null}
        </UI.Box>
        <UI.Paragraph style={{ marginTop: 0 }}>
          Your name identifies you in Pool. Your phone number and home address
          are private to your account.
        </UI.Paragraph>
        {details.isPending ? (
          <UI.Loading>Loading your details…</UI.Loading>
        ) : null}
        {details.isError ? (
          <UI.Box
            style={{
              gap: spacing.sm,
              marginBottom: details.data ? spacing.md : 0,
            }}
          >
            <UI.Paragraph role="alert" style={{ marginVertical: 0 }}>
              {details.data
                ? "Pool couldn’t refresh your details right now, so what’s shown may be out of date."
                : "Pool couldn’t load your details. Check your connection and try again."}
            </UI.Paragraph>
            <UI.Button
              className="secondary"
              style={wide}
              onPress={() => void details.refetch()}
            >
              Try again
            </UI.Button>
          </UI.Box>
        ) : null}
        {details.data ? (
          <>
            <DetailRow
              label="Name"
              value={details.data.displayName}
              emptyLabel="Not set"
            />
            <DetailRow
              label="Phone number"
              value={details.data.phone}
              emptyLabel="Not added"
            />
            <DetailRow
              label="Home address"
              value={details.data.homeAddress}
              emptyLabel="Not added"
            />
          </>
        ) : null}
      </UI.Section>

      <UI.Section style={cardStyle}>
        <UI.Box className="section-head">
          <UI.Heading2 style={{ marginBottom: 0 }}>Sign-in email</UI.Heading2>
          <ActionDialog
            key={user.id}
            title="Change email"
            tone="secondary"
            compact
            resetOnOpen
          >
            <UI.Paragraph style={{ marginTop: 0 }}>
              Pool sends confirmation links to both your current email and your
              new email.
            </UI.Paragraph>
            <CommandForm
              action={(values) => requestEmailChange(user.id, new Fields(values))}
              label="Send confirmation"
              after="inline"
              resetOnSuccess
            >
              <UI.Label>
                New email address
                <UI.Field
                  type="email"
                  name="email"
                  autoComplete="email"
                  maxLength={254}
                  required
                />
              </UI.Label>
            </CommandForm>
          </ActionDialog>
        </UI.Box>
        <UI.Strong>{user.email}</UI.Strong>
      </UI.Section>

      {membership.isSuccess && family === null ? (
        <UI.Section style={cardStyle}>
          <UI.Heading2>Your family</UI.Heading2>
          <UI.Paragraph style={{ marginTop: 0 }}>
            You haven’t set up or joined a family yet.
          </UI.Paragraph>
          <Link className="button secondary" style={wide} href="/app/welcome">
            Set up family
          </Link>
        </UI.Section>
      ) : null}

      <UI.Section style={cardStyle}>
        <UI.Heading2>Notifications</UI.Heading2>
        <Link className="text-link" href={notificationSettingsPath}>Notification settings</Link>
      </UI.Section>

      <PersonalCodeCard />
    </>
  );
}
