import { useState } from "react";
import { Linking, Platform, useWindowDimensions } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { CONNECTED_AGENTS_PATH } from "@/lib/auth/paths";
import {
  MCP_EXPIRY_OPTIONS,
  type McpConsentContext,
  buildMcpCallbackUrl,
  formatMcpCallbackOrigin,
  mcpIneligibleMessage,
  parseMcpAuthRequestToken,
} from "@/lib/mcp-connections";
import {
  approveMcpAuthorization,
  denyMcpAuthorization,
  useMcpConsentContext,
  useMcpPendingAuthorization,
} from "@/services/mcp-connections";
import { useSession } from "@/services/session";
import * as UI from "@/ui/elements";
import Link from "@/ui/link";
import { spacing, styles } from "@/ui/styles";
import { PageHeading } from "../presentation";

const cardStyle = { maxWidth: styles.form.maxWidth, width: "100%" } as const;

type MembershipSnapshot = {
  familyPeriodId: string | null;
  circlePeriods: Record<string, string>;
};

function buildMembershipSnapshot(context: McpConsentContext): MembershipSnapshot {
  const circlePeriods: Record<string, string> = {};
  for (const circle of context.circles) {
    circlePeriods[circle.circleId] = circle.circlePeriodId;
  }
  return {
    familyPeriodId: context.family?.familyPeriodId ?? null,
    circlePeriods,
  };
}

function serializeSnapshot(snapshot: MembershipSnapshot): string {
  const entries = Object.entries(snapshot.circlePeriods).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return JSON.stringify({
    familyPeriodId: snapshot.familyPeriodId,
    circlePeriods: entries,
  });
}

export default function ConnectedAgentsAuthorizePage() {
  const { user } = useSession();
  const { req } = useLocalSearchParams<{ req?: string }>();
  const requestToken = parseMcpAuthRequestToken(
    typeof req === "string" ? req : undefined,
  );

  if (!user) return null;

  if (!requestToken) {
    return (
      <>
        <PageHeading title="Connect an agent" />
        <UI.Section style={cardStyle}>
          <UI.Paragraph role="alert" style={{ marginTop: 0 }}>
            This connection link is invalid or incomplete. Start again from your
            assistant.
          </UI.Paragraph>
          <Link className="text-link" href={CONNECTED_AGENTS_PATH}>
            Back to connected agents
          </Link>
        </UI.Section>
      </>
    );
  }

  return (
    <AuthorizeView
      key={`${user.id}:${requestToken}`}
      userId={user.id}
      requestToken={requestToken}
    />
  );
}

function AuthorizeView({
  userId,
  requestToken,
}: {
  userId: string;
  requestToken: string;
}) {
  const pendingQuery = useMcpPendingAuthorization(userId, requestToken);
  const contextQuery = useMcpConsentContext(userId);
  const { width } = useWindowDimensions();
  const wide = width <= 650 ? ({ alignSelf: "stretch" } as const) : undefined;

  const [lastSnapshotKey, setLastSnapshotKey] = useState<string | null>(null);
  const [reviewedSnapshot, setReviewedSnapshot] =
    useState<MembershipSnapshot | null>(null);
  const [selectedBindings, setSelectedBindings] = useState<
    Record<string, string>
  >({});
  const [adultConfirmed, setAdultConfirmed] = useState(false);
  const [expiresInDays, setExpiresInDays] = useState<number>(7);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [membershipChangedNotice, setMembershipChangedNotice] = useState("");
  const [staleMembership, setStaleMembership] = useState(false);
  const [callbackUrl, setCallbackUrl] = useState<string | null>(null);
  const [callbackError, setCallbackError] = useState("");
  const [outcome, setOutcome] = useState<"approved" | "denied" | null>(null);

  const pendingAuth = pendingQuery.data;
  const context = contextQuery.data;

  // Detect any membership period change after a background refetch and force
  // explicit re-review before approval can proceed.
  const currentSnapshot = context ? buildMembershipSnapshot(context) : null;
  const currentSnapshotKey = currentSnapshot
    ? serializeSnapshot(currentSnapshot)
    : null;
  if (currentSnapshotKey !== null && currentSnapshotKey !== lastSnapshotKey) {
    if (lastSnapshotKey !== null) {
      setSelectedBindings({});
      setAdultConfirmed(false);
      setMembershipChangedNotice(
        "Your family or circle membership changed while you were reviewing this request. Review the updated circles and confirm again before approving.",
      );
    }
    setLastSnapshotKey(currentSnapshotKey);
    setReviewedSnapshot(currentSnapshot);
  }

  async function openCallbackUrl(url: string) {
    setCallbackError("");
    if (Platform.OS === "web" && typeof window !== "undefined") {
      try {
        window.location.assign(url);
      } catch {
        setCallbackError(
          "Pool couldn’t return to your assistant automatically. Use the button below to continue.",
        );
      }
      return;
    }
    try {
      await Linking.openURL(url);
    } catch {
      setCallbackError(
        "Pool couldn’t open your assistant automatically. Try again or return to your assistant manually.",
      );
    }
  }

  function toggleCircle(
    circleId: string,
    circlePeriodId: string,
    checked: boolean,
  ) {
    setMembershipChangedNotice("");
    setSelectedBindings((prev) => {
      if (checked) {
        return { ...prev, [circleId]: circlePeriodId };
      }
      const next = { ...prev };
      delete next[circleId];
      return next;
    });
  }

  async function handleApprove() {
    if (!context?.family || !reviewedSnapshot?.familyPeriodId) return;
    const liveSnapshot = buildMembershipSnapshot(context);
    if (serializeSnapshot(liveSnapshot) !== serializeSnapshot(reviewedSnapshot)) {
      setSelectedBindings({});
      setAdultConfirmed(false);
      setReviewedSnapshot(liveSnapshot);
      setLastSnapshotKey(serializeSnapshot(liveSnapshot));
      setMembershipChangedNotice(
        "Your family or circle membership changed while you were reviewing this request. Review the updated circles and confirm again before approving.",
      );
      return;
    }
    if (!adultConfirmed) {
      setError(
        "Confirm that you are an adult approving this read-only connection.",
      );
      return;
    }
    const bindings = Object.entries(selectedBindings).map(
      ([circle_id, circle_period_id]) => ({ circle_id, circle_period_id }),
    );
    if (bindings.length === 0) {
      setError("Choose at least one circle to share with this connection.");
      return;
    }
    const bindingMismatch = bindings.some(
      (b) => reviewedSnapshot.circlePeriods[b.circle_id] !== b.circle_period_id,
    );
    if (bindingMismatch) {
      setSelectedBindings({});
      setAdultConfirmed(false);
      setMembershipChangedNotice(
        "Your circle membership changed. Review the updated circles and confirm again before approving.",
      );
      return;
    }

    setBusy(true);
    setError("");
    setStaleMembership(false);
    setMembershipChangedNotice("");
    const result = await approveMcpAuthorization(userId, {
      requestToken,
      familyPeriodId: reviewedSnapshot.familyPeriodId,
      circleBindings: bindings,
      expiresInDays,
      adultConfirmed: true,
    });
    setBusy(false);

    if (result.error || !result.approved) {
      if (result.code === "PT409") {
        setStaleMembership(true);
        setSelectedBindings({});
        setAdultConfirmed(false);
      }
      setError(
        result.error ?? "Pool couldn’t approve this connection. Try again.",
      );
      return;
    }

    const nextUrl = buildMcpCallbackUrl(result.approved.redirectUri, {
      code: result.approved.code,
      state: result.approved.state,
    });
    setCallbackUrl(nextUrl);
    setOutcome("approved");
    void openCallbackUrl(nextUrl);
  }

  async function handleDeny() {
    setBusy(true);
    setError("");
    const result = await denyMcpAuthorization(userId, requestToken);
    setBusy(false);
    if (result.error || !result.denied) {
      setError(
        result.error ??
          "Pool couldn’t cancel this connection request. Try again.",
      );
      return;
    }
    const nextUrl = buildMcpCallbackUrl(result.denied.redirectUri, {
      error: "access_denied",
      state: result.denied.state,
    });
    setCallbackUrl(nextUrl);
    setOutcome("denied");
    void openCallbackUrl(nextUrl);
  }

  const clientName = pendingAuth?.clientName ?? "this assistant";
  const redirectHost = pendingAuth?.redirectUri
    ? formatMcpCallbackOrigin(pendingAuth.redirectUri)
    : "";

  return (
    <>
      <PageHeading
        title={
          redirectHost
            ? `Connect ${redirectHost}`
            : pendingAuth
              ? `Connect ${pendingAuth.clientName}`
              : "Connect an agent"
        }
      />

      {pendingQuery.isPending && !outcome ? (
        <UI.Loading>Checking connection request…</UI.Loading>
      ) : pendingQuery.isError && !pendingAuth && !outcome ? (
        <UI.Section style={cardStyle}>
          <UI.Paragraph role="alert" style={{ marginTop: 0 }}>
            {pendingQuery.error instanceof Error
              ? pendingQuery.error.message
              : "This connection link is invalid or expired. Start again from your assistant."}
          </UI.Paragraph>
          <Link className="text-link" href={CONNECTED_AGENTS_PATH}>
            Back to connected agents
          </Link>
        </UI.Section>
      ) : (
        <>
          {pendingAuth ? (
            <UI.Section style={cardStyle}>
              <UI.Heading2>Client identity</UI.Heading2>
              <UI.Paragraph style={{ marginTop: 0 }}>
                Registered callback origin: <UI.Strong>{redirectHost}</UI.Strong>
              </UI.Paragraph>
              <UI.Paragraph style={{ marginTop: 0 }}>
                Unverified self-reported name:{" "}
                <UI.Strong>{pendingAuth.clientName}</UI.Strong>. Pool has not
                verified this client’s identity or domain ownership. Confirm you
                recognize and trust the registered callback origin above before
                approving.
              </UI.Paragraph>
              <UI.Small>Client ID: {pendingAuth.clientId}</UI.Small>
            </UI.Section>
          ) : null}

          <UI.Section style={cardStyle}>
            <UI.Heading2>Read-only schedule access</UI.Heading2>
            <UI.Paragraph style={{ marginTop: 0 }}>
              This connection can read upcoming planned times, timezone,
              direction, a generated circle label, your own role, and coarse
              coverage or cancellation status for the circles you choose — plus
              a static link into Pool for anything that needs attention.
            </UI.Paragraph>
            <UI.Paragraph style={{ marginTop: 0 }}>
              Never shared: ride IDs, children’s names, rosters, exact
              addresses, pickup/drop-off summaries, contact or vehicle info, free
              text, or live pickup and handoff timing. Removing a circle
              immediately ends its access; rejoining requires fresh consent.
              Issued access tokens expire within 1 hour with no automatic
              refresh.
            </UI.Paragraph>
            {redirectHost ? (
              <UI.Small>Returns to {redirectHost}</UI.Small>
            ) : null}
          </UI.Section>

          {membershipChangedNotice ? (
            <UI.Section style={cardStyle}>
              <UI.Paragraph role="alert" style={{ marginVertical: 0 }}>
                {membershipChangedNotice}
              </UI.Paragraph>
            </UI.Section>
          ) : null}

          {error ? (
            <UI.Section style={cardStyle}>
              <UI.Paragraph role="alert" style={{ marginVertical: 0 }}>
                {error}
              </UI.Paragraph>
              {staleMembership ? (
                <UI.Box style={{ marginTop: spacing.sm }}>
                  <UI.Button
                    className="secondary"
                    style={wide}
                    onPress={() => {
                      setStaleMembership(false);
                      setError("");
                      setMembershipChangedNotice("");
                      setSelectedBindings({});
                      setAdultConfirmed(false);
                      void contextQuery.refetch();
                    }}
                  >
                    Refresh circles
                  </UI.Button>
                </UI.Box>
              ) : null}
            </UI.Section>
          ) : null}

          {callbackError ? (
            <UI.Section style={cardStyle}>
              <UI.Paragraph role="alert" style={{ marginVertical: 0 }}>
                {callbackError}
              </UI.Paragraph>
            </UI.Section>
          ) : null}

          {callbackUrl && outcome ? (
            <UI.Section style={cardStyle}>
              <UI.Paragraph
                role="status"
                style={{ marginTop: 0, fontWeight: "600" }}
              >
                {outcome === "approved"
                  ? `Connection approved for ${clientName}.`
                  : `Connection cancelled. No access was granted to ${clientName}.`}
              </UI.Paragraph>
              <UI.Box
                style={width <= 650 ? { gap: spacing.sm } : styles.actionRow}
              >
                <UI.Button
                  style={wide}
                  onPress={() => void openCallbackUrl(callbackUrl)}
                >
                  Return to {clientName}
                </UI.Button>
                <Link className="text-link" href={CONNECTED_AGENTS_PATH}>
                  Manage connected agents
                </Link>
              </UI.Box>
            </UI.Section>
          ) : contextQuery.isPending ? (
            <UI.Loading>Loading your circles…</UI.Loading>
          ) : contextQuery.isError && !context ? (
            <UI.Section style={cardStyle}>
              <UI.Paragraph role="alert" style={{ marginTop: 0 }}>
                {contextQuery.error instanceof Error
                  ? contextQuery.error.message
                  : "Pool couldn’t load your circles."}
              </UI.Paragraph>
              <UI.Button
                className="secondary"
                style={wide}
                onPress={() => void contextQuery.refetch()}
              >
                Try again
              </UI.Button>
            </UI.Section>
          ) : context && (!context.eligible || context.killSwitchActive) ? (
            <UI.Section style={cardStyle}>
              <UI.Paragraph role="alert" style={{ marginTop: 0 }}>
                {mcpIneligibleMessage(
                  context.killSwitchActive
                    ? "kill_switch_active"
                    : context.ineligibleReason,
                )}
              </UI.Paragraph>
              <UI.Box
                style={width <= 650 ? { gap: spacing.sm } : styles.actionRow}
              >
                <UI.Button
                  className="secondary"
                  style={wide}
                  disabled={busy}
                  onPress={() => void handleDeny()}
                >
                  Cancel
                </UI.Button>
                <Link className="text-link" href={CONNECTED_AGENTS_PATH}>
                  Back to connected agents
                </Link>
              </UI.Box>
            </UI.Section>
          ) : context ? (
            <UI.Section style={cardStyle}>
              <UI.Box style={{ gap: spacing.md }}>
                <UI.Heading2 style={{ marginBottom: 0 }}>
                  Choose circles
                </UI.Heading2>
                <UI.Small>
                  Access is bound to your current membership period in{" "}
                  {context.family?.familyName}.
                </UI.Small>
                <UI.Box style={{ gap: spacing.sm }}>
                  {context.circles.map((circle) => (
                    <UI.Label key={circle.circleId} className="checkbox-label">
                      <UI.Field
                        type="checkbox"
                        name={`circle_${circle.circleId}`}
                        checked={
                          selectedBindings[circle.circleId] ===
                          circle.circlePeriodId
                        }
                        onCheckedChange={(checked) =>
                          toggleCircle(
                            circle.circleId,
                            circle.circlePeriodId,
                            checked,
                          )
                        }
                      />
                      {circle.circleName}
                    </UI.Label>
                  ))}
                </UI.Box>

                <UI.Label>
                  Maximum authorization window
                  <UI.Choice
                    name="expires_in_days"
                    value={String(expiresInDays)}
                    onChange={(event) => {
                      const days = Number(event.target.value);
                      if (days === 7 || days === 14 || days === 30) {
                        setExpiresInDays(days);
                      }
                    }}
                    options={MCP_EXPIRY_OPTIONS.map((days) => ({
                      value: String(days),
                      label: `${days} days`,
                    }))}
                  />
                </UI.Label>

                <UI.Label className="checkbox-label">
                  <UI.Field
                    type="checkbox"
                    name="adult_confirmed"
                    checked={adultConfirmed}
                    onCheckedChange={setAdultConfirmed}
                  />
                  I confirm I am an adult member of this family approving this
                  read-only connection.
                </UI.Label>

                <UI.Box
                  style={width <= 650 ? { gap: spacing.sm } : styles.actionRow}
                >
                  <UI.Button
                    style={wide}
                    disabled={busy}
                    onPress={() => void handleApprove()}
                  >
                    {busy ? "Approving…" : "Approve connection"}
                  </UI.Button>
                  <UI.Button
                    className="secondary"
                    style={wide}
                    disabled={busy}
                    onPress={() => void handleDeny()}
                  >
                    Cancel
                  </UI.Button>
                </UI.Box>
              </UI.Box>
            </UI.Section>
          ) : null}
        </>
      )}
    </>
  );
}
