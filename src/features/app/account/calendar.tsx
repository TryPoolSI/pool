import * as Clipboard from "expo-clipboard";
import { useState } from "react";
import { Linking, useWindowDimensions } from "react-native";
import {
  calendarWebcalUrl,
  googleCalendarSubscribeUrl,
} from "@/lib/calendar-sync";
import {
  revokeCalendarFeed,
  rotateCalendarFeed,
  updateCalendarFeedPreferences,
  useCalendarFeedStatus,
} from "@/services/calendar-sync";
import { useSession } from "@/services/session";
import * as UI from "@/ui/elements";
import { spacing, styles } from "@/ui/styles";
import { PageHeading } from "../presentation";

const cardStyle = { maxWidth: styles.form.maxWidth, width: "100%" } as const;

export default function CalendarSyncPage() {
  const { user } = useSession();
  return user ? <CalendarSyncSettings key={user.id} userId={user.id} /> : null;
}

function CalendarSyncSettings({ userId }: { userId: string }) {
  const statusQuery = useCalendarFeedStatus(userId);
  const { width } = useWindowDimensions();
  const wide = width <= 650 ? ({ alignSelf: "stretch" } as const) : undefined;

  const [pendingIncludeInvited, setPendingIncludeInvited] = useState<
    boolean | null
  >(null);
  const [freshUrl, setFreshUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const status = statusQuery.data;
  const includeInvited =
    pendingIncludeInvited ?? status?.includeInvited ?? false;

  async function handleCreateOrRotate(kind: "create" | "rotate") {
    setBusy(true);
    setError("");
    setNotice("");
    setCopied(false);
    const result = await rotateCalendarFeed(userId, includeInvited);
    setBusy(false);
    if (result.error || !result.feedUrl) {
      setError(result.error ?? "Pool couldn’t create your calendar link.");
      return;
    }
    setFreshUrl(result.feedUrl);
    setPendingIncludeInvited(result.feed?.includeInvited ?? includeInvited);
    setNotice(
      kind === "create"
        ? "Calendar link created. Add it to your calendar app below."
        : "New calendar link ready. Your previous link stopped working.",
    );
  }

  async function handleSavePreference() {
    setBusy(true);
    setError("");
    setNotice("");
    const result = await updateCalendarFeedPreferences(userId, includeInvited);
    setBusy(false);
    if (result.error) {
      setError(result.error);
      return;
    }
    setNotice("Calendar sync preference saved.");
  }

  async function handleRevoke() {
    setBusy(true);
    setError("");
    setNotice("");
    setCopied(false);
    const result = await revokeCalendarFeed(userId);
    setBusy(false);
    if (result.error) {
      setError(result.error);
      return;
    }
    setFreshUrl(null);
    setPendingIncludeInvited(false);
    setNotice("Calendar link turned off.");
  }

  return (
    <>
      <PageHeading title="Calendar sync" />
      <UI.Section style={cardStyle}>
        <UI.Heading2>Subscribe from your calendar app</UI.Heading2>
        <UI.Paragraph style={{ marginTop: 0 }}>
          Keep your Google, Apple, or Outlook calendar updated with your upcoming
          Pool carpools (one-way from Pool).
        </UI.Paragraph>
        <UI.Paragraph style={{ marginTop: 0 }}>
          For your family’s safety, calendar events include coarse area labels,
          circle name, and whether a driver is confirmed — never exact street
          addresses or children’s names.
        </UI.Paragraph>

        {notice ? (
          <UI.Paragraph role="status" style={{ fontWeight: "600" }}>
            {notice}
          </UI.Paragraph>
        ) : null}
        {error ? (
          <UI.Paragraph role="alert" style={{ fontWeight: "600" }}>
            {error}
          </UI.Paragraph>
        ) : null}

        {statusQuery.isPending ? (
          <UI.Loading>Loading your calendar sync settings…</UI.Loading>
        ) : statusQuery.isError && !status ? (
          <UI.Box style={{ gap: spacing.sm }}>
            <UI.Paragraph role="alert" style={{ marginVertical: 0 }}>
              Pool couldn’t load your calendar sync settings.
            </UI.Paragraph>
            <UI.Button
              className="secondary"
              style={wide}
              onPress={() => void statusQuery.refetch()}
            >
              Try again
            </UI.Button>
          </UI.Box>
        ) : status ? (
          <UI.Box style={{ gap: spacing.md }}>
            <UI.Label className="checkbox-label">
              <UI.Field
                type="checkbox"
                name="include_invited"
                checked={includeInvited}
                onCheckedChange={(checked) => setPendingIncludeInvited(checked)}
              />
              Include rides you haven’t replied to yet
            </UI.Label>

            {!status.active ? (
              <UI.Box style={width <= 650 ? { gap: spacing.sm } : styles.actionRow}>
                <UI.Button
                  style={wide}
                  disabled={busy}
                  onPress={() => void handleCreateOrRotate("create")}
                >
                  Create calendar link
                </UI.Button>
              </UI.Box>
            ) : (
              <>
                <UI.Paragraph style={{ marginVertical: 0 }}>
                  {status.tokenLast4
                    ? `Active calendar link ending in …${status.tokenLast4}.`
                    : "Active calendar link enabled."}
                </UI.Paragraph>

                {freshUrl ? (
                  <UI.Box style={{ gap: spacing.sm }}>
                    <UI.Label>
                      Calendar subscription link
                      <UI.Field readOnly value={freshUrl} />
                    </UI.Label>
                    <UI.Small>
                      Shown once after creating or replacing your link. Treat it
                      like a private key.
                    </UI.Small>
                    <UI.Box
                      style={
                        width <= 650 ? { gap: spacing.sm } : styles.actionRow
                      }
                    >
                      <UI.Button
                        className="secondary"
                        style={wide}
                        onPress={async () => {
                          try {
                            await Clipboard.setStringAsync(freshUrl);
                            setCopied(true);
                          } catch {
                            setCopied(false);
                          }
                        }}
                      >
                        {copied ? "Link copied" : "Copy calendar link"}
                      </UI.Button>
                      <UI.Button
                        className="secondary"
                        style={wide}
                        onPress={() =>
                          void Linking.openURL(calendarWebcalUrl(freshUrl))
                        }
                      >
                        Open in Apple / Outlook
                      </UI.Button>
                      <UI.Button
                        className="secondary"
                        style={wide}
                        onPress={() =>
                          void Linking.openURL(
                            googleCalendarSubscribeUrl(freshUrl),
                          )
                        }
                      >
                        Add to Google Calendar
                      </UI.Button>
                    </UI.Box>
                  </UI.Box>
                ) : null}

                <UI.Box
                  style={width <= 650 ? { gap: spacing.sm } : styles.actionRow}
                >
                  <UI.Button
                    className="secondary"
                    style={wide}
                    disabled={busy}
                    onPress={() => void handleSavePreference()}
                  >
                    Save preference
                  </UI.Button>
                  <UI.Button
                    className="secondary"
                    style={wide}
                    disabled={busy}
                    onPress={() => void handleCreateOrRotate("rotate")}
                  >
                    Replace link
                  </UI.Button>
                  <UI.Button
                    className="secondary"
                    style={wide}
                    disabled={busy}
                    onPress={() => void handleRevoke()}
                  >
                    Turn off calendar link
                  </UI.Button>
                </UI.Box>
              </>
            )}
          </UI.Box>
        ) : null}
      </UI.Section>
    </>
  );
}
