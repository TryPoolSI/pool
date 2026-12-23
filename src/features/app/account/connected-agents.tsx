import { useState } from "react";
import { useWindowDimensions } from "react-native";
import {
  type McpConnection,
  type McpConnectionStatus,
  formatMcpCallbackOrigin,
  mcpAuditSummary,
  mcpIneligibleMessage,
  mcpStatusLabel,
} from "@/lib/mcp-connections";
import {
  revokeAllMcpConnections,
  revokeMcpConnection,
  useMcpConnectionsOverview,
} from "@/services/mcp-connections";
import { useSession } from "@/services/session";
import * as UI from "@/ui/elements";
import { colors, spacing, styles } from "@/ui/styles";
import { PageHeading, StatusBadge } from "../presentation";

const cardStyle = { maxWidth: styles.form.maxWidth, width: "100%" } as const;

function statusTone(status: McpConnectionStatus) {
  switch (status) {
    case "active":
      return "set" as const;
    case "pending":
    case "reauthorization_required":
      return "attention" as const;
    case "expired":
    case "revoked":
      return "neutral" as const;
  }
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function connectionMetaLine(conn: McpConnection): string {
  switch (conn.status) {
    case "pending":
      return `Code expires ${formatDateTime(conn.effectiveExpiresAt)} · Waiting for assistant`;
    case "active":
      return `Access expires ${formatDateTime(conn.effectiveExpiresAt)}${
        conn.lastUsedAt
          ? ` · Last read ${formatDateTime(conn.lastUsedAt)}`
          : " · Not used yet"
      }`;
    case "reauthorization_required":
      return "Access ended due to membership change";
    case "expired":
      return `Access expired ${formatDateTime(conn.effectiveExpiresAt)}`;
    case "revoked":
      return `Disconnected${conn.revokedAt ? ` ${formatDateTime(conn.revokedAt)}` : ""}`;
  }
}

function isLiveStatus(status: McpConnectionStatus): boolean {
  return (
    status === "active" ||
    status === "pending" ||
    status === "reauthorization_required"
  );
}

export default function ConnectedAgentsPage() {
  const { user } = useSession();
  return user ? <ConnectedAgentsView key={user.id} userId={user.id} /> : null;
}

function ConnectedAgentsView({ userId }: { userId: string }) {
  const overviewQuery = useMcpConnectionsOverview(userId);
  const { width } = useWindowDimensions();
  const wide = width <= 650 ? ({ alignSelf: "stretch" } as const) : undefined;
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const overview = overviewQuery.data;
  const activeCount =
    overview?.connections.filter((c) => isLiveStatus(c.status)).length ?? 0;

  async function handleDisconnect(grantId: string, clientName: string) {
    setBusyId(grantId);
    setError("");
    setNotice("");
    const result = await revokeMcpConnection(userId, grantId);
    setBusyId(null);
    if (result.error) {
      setError(result.error);
      return;
    }
    setNotice(`${clientName} disconnected.`);
  }

  async function handleDisconnectAll() {
    setBusyId("all");
    setError("");
    setNotice("");
    const result = await revokeAllMcpConnections(userId, "user_revoked");
    setBusyId(null);
    if (result.error) {
      setError(result.error);
      return;
    }
    setNotice("All connected agents disconnected.");
  }

  return (
    <>
      <PageHeading title="Connected agents" />

      <UI.Section style={cardStyle}>
        <UI.Heading2>Read-only schedule access</UI.Heading2>
        <UI.Paragraph style={{ marginTop: 0 }}>
          Connected assistants can only read upcoming planned times, timezone,
          direction, a generated circle label (such as Circle 1), your own role,
          and coarse coverage or cancellation status — plus a static link into
          Pool for anything that needs attention.
        </UI.Paragraph>
        <UI.Paragraph style={{ marginTop: 0 }}>
          Ride IDs, children’s names, rosters, exact addresses, pickup/drop-off
          summaries, contact and vehicle details, free text, and live pickup or
          handoff timing stay in Pool. Issued access tokens are short-lived (up
          to 1 hour) with no automatic refresh. Ride changes always remain human
          actions.
        </UI.Paragraph>
      </UI.Section>

      {notice ? (
        <UI.Paragraph role="status" style={[cardStyle, { fontWeight: "600" }]}>
          {notice}
        </UI.Paragraph>
      ) : null}
      {error ? (
        <UI.Paragraph role="alert" style={[cardStyle, { fontWeight: "600" }]}>
          {error}
        </UI.Paragraph>
      ) : null}

      {overviewQuery.isPending ? (
        <UI.Loading>Loading your connected agents…</UI.Loading>
      ) : overviewQuery.isError && !overview ? (
        <UI.Section style={cardStyle}>
          <UI.Paragraph role="alert" style={{ marginTop: 0 }}>
            {overviewQuery.error instanceof Error
              ? overviewQuery.error.message
              : "Pool couldn’t load your connected agents."}
          </UI.Paragraph>
          <UI.Button
            className="secondary"
            style={wide}
            onPress={() => void overviewQuery.refetch()}
          >
            Try again
          </UI.Button>
        </UI.Section>
      ) : overview ? (
        <>
          {overview.killSwitchActive ? (
            <UI.Section style={cardStyle}>
              <UI.Paragraph role="alert" style={{ marginVertical: 0 }}>
                Connected agent access is temporarily turned off across Pool.
                {overview.killSwitchReason
                  ? ` Reason: ${overview.killSwitchReason}`
                  : ""}
              </UI.Paragraph>
            </UI.Section>
          ) : !overview.eligible ? (
            <UI.Section style={cardStyle}>
              <UI.Paragraph role="status" style={{ marginVertical: 0 }}>
                {mcpIneligibleMessage(overview.ineligibleReason)}
              </UI.Paragraph>
            </UI.Section>
          ) : null}

          <UI.Section style={cardStyle}>
            <UI.Box className="section-head">
              <UI.Heading2 style={{ marginBottom: 0 }}>Connections</UI.Heading2>
              {activeCount > 1 ? (
                <UI.Button
                  className="secondary"
                  disabled={busyId !== null}
                  onPress={() => void handleDisconnectAll()}
                >
                  Disconnect all
                </UI.Button>
              ) : null}
            </UI.Box>

            {overview.connections.length === 0 ? (
              <UI.Paragraph style={{ marginBottom: 0 }}>
                No agents are connected. Start a connection from a supported
                assistant to choose circles and approve expiring access.
              </UI.Paragraph>
            ) : (
              <UI.Box style={{ gap: spacing.md }}>
                {overview.connections.map((conn) => (
                  <UI.Box
                    key={conn.grantId}
                    style={{
                      paddingTop: spacing.md,
                      borderTopWidth: 1,
                      borderTopColor: colors.line,
                      gap: spacing.xs,
                    }}
                  >
                    <UI.Box
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: spacing.sm,
                      }}
                    >
                      <UI.Strong>
                        Registered callback origin:{" "}
                        {formatMcpCallbackOrigin(conn.redirectUri)}
                      </UI.Strong>
                      <StatusBadge tone={statusTone(conn.status)}>
                        {mcpStatusLabel(conn.status)}
                      </StatusBadge>
                    </UI.Box>
                    <UI.Small>
                      Unverified self-reported name: {conn.clientName} · Pool has not
                      verified this client’s identity or domain ownership · Client ID:{" "}
                      {conn.clientId}
                    </UI.Small>
                    <UI.Small>{connectionMetaLine(conn)}</UI.Small>
                    {conn.status === "reauthorization_required" ? (
                      <UI.Small style={{ color: colors.sunInk }}>
                        Your family or circle membership changed. Reconnect from
                        your assistant to grant fresh consent.
                      </UI.Small>
                    ) : null}
                    <UI.Box style={{ gap: 2, marginTop: spacing.xs }}>
                      {conn.circles.map((circle) => (
                        <UI.Small key={circle.circleId}>
                          {circle.circleLabel}
                          {circle.circleName ? ` — ${circle.circleName}` : ""}
                          {circle.active ? "" : " (access ended)"}
                        </UI.Small>
                      ))}
                    </UI.Box>
                    {isLiveStatus(conn.status) ? (
                      <UI.Box style={{ marginTop: spacing.xs }}>
                        <UI.Button
                          className="secondary"
                          style={wide}
                          disabled={busyId !== null}
                          onPress={() =>
                            void handleDisconnect(conn.grantId, conn.clientName)
                          }
                        >
                          {busyId === conn.grantId
                            ? "Disconnecting…"
                            : "Disconnect"}
                        </UI.Button>
                      </UI.Box>
                    ) : null}
                  </UI.Box>
                ))}
                {overview.historyTruncated ? (
                  <UI.Small>
                    Showing the 50 most recent expired or disconnected entries.
                    All active and pending connections are always shown.
                  </UI.Small>
                ) : null}
              </UI.Box>
            )}
          </UI.Section>

          <UI.Section style={cardStyle}>
            <UI.Heading2>Recent activity</UI.Heading2>
            <UI.Paragraph style={{ marginTop: 0 }}>
              Minimal records only — never child names, addresses, or ride
              details.
            </UI.Paragraph>
            {overview.auditEvents.length === 0 ? (
              <UI.Paragraph style={{ marginBottom: 0 }}>
                No connection activity yet.
              </UI.Paragraph>
            ) : (
              <UI.Box style={{ gap: spacing.sm }}>
                {overview.auditEvents.map((event) => (
                  <UI.Box
                    key={event.id}
                    style={{
                      paddingTop: spacing.sm,
                      borderTopWidth: 1,
                      borderTopColor: colors.line,
                      gap: 2,
                    }}
                  >
                    <UI.Small style={{ fontWeight: "600", color: colors.ink }}>
                      {mcpAuditSummary(event)}
                    </UI.Small>
                    <UI.Small>{formatDateTime(event.occurredAt)}</UI.Small>
                  </UI.Box>
                ))}
              </UI.Box>
            )}
          </UI.Section>
        </>
      ) : null}
    </>
  );
}
