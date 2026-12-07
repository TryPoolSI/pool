import { useState } from "react";
import * as Clipboard from "expo-clipboard";
import { useWindowDimensions } from "react-native";
import * as UI from "@/ui/elements";
import { spacing, styles } from "@/ui/styles";
import { shareMessage, usePersonalCode } from "@/services/invitations";
import { MembershipForm } from "./membership-form";
import { ActionDialog } from "./presentation";

export function PersonalCodeCard() {
  const codeQuery = usePersonalCode();
  const [copied, setCopied] = useState(false);
  const [shareState, setShareState] = useState<
    "idle" | "shared" | "copied"
  >("idle");
  const { width } = useWindowDimensions();
  const wide = width <= 650 ? ({ alignSelf: "stretch" } as const) : undefined;
  const code = codeQuery.data ?? "";

  return (
    <UI.Section style={{ maxWidth: styles.form.maxWidth, width: "100%" }}>
      <UI.Box className="section-head">
        <UI.Heading2 style={{ marginBottom: 0 }}>Your personal code</UI.Heading2>
        {code ? (
          <ActionDialog
            title="Replace personal code"
            triggerLabel="Replace code"
            tone="quiet"
            compact
          >
            <UI.Paragraph style={{ marginTop: 0 }}>
              Your current code ({code}) will stop working right away. Any
              invitations you already received stay waiting for your reply.
            </UI.Paragraph>
            <MembershipForm
              command="rotate-personal-code"
              label="Replace personal code"
              successMessage="New personal code ready"
              onResult={(result) => {
                if (!result.error) {
                  setCopied(false);
                  setShareState("idle");
                }
              }}
            />
          </ActionDialog>
        ) : null}
      </UI.Box>
      <UI.Paragraph style={{ marginTop: 0 }}>
        Share this code with someone you know so they can invite you to a family
        or circle without your email. It doesn’t let anyone join on its own.
      </UI.Paragraph>
      {codeQuery.isPending ? (
        <UI.Loading>Loading your personal code…</UI.Loading>
      ) : codeQuery.isError || !code ? (
        <UI.Box style={{ gap: spacing.sm }}>
          <UI.Paragraph role="alert" style={{ marginVertical: 0 }}>
            Pool couldn’t load your personal code. Check your connection and try
            again.
          </UI.Paragraph>
          <UI.Button
            className="secondary"
            style={wide}
            onPress={() => void codeQuery.refetch()}
          >
            Try again
          </UI.Button>
        </UI.Box>
      ) : (
        <UI.Box style={{ gap: spacing.md }}>
          <UI.Label>
            Personal code
            <UI.Field readOnly value={code} />
          </UI.Label>
          <UI.Box
            style={width <= 650 ? { gap: spacing.sm } : styles.actionRow}
          >
            <UI.Button
              className="secondary"
              style={wide}
              onPress={async () => {
                try {
                  await Clipboard.setStringAsync(code);
                  setCopied(true);
                  setShareState("idle");
                } catch {
                  setCopied(false);
                }
              }}
            >
              {copied ? "Code copied" : "Copy personal code"}
            </UI.Button>
            <UI.Button
              className="secondary"
              style={wide}
              onPress={async () => {
                const outcome = await shareMessage({
                  title: "My Pool personal code",
                  message: `Invite me on Pool using my personal code: ${code}`,
                  fallbackText: code,
                });
                if (outcome !== "dismissed") {
                  setCopied(false);
                  setShareState(outcome);
                }
              }}
            >
              {shareState === "shared"
                ? "Shared"
                : shareState === "copied"
                  ? "Code copied"
                  : "Share personal code"}
            </UI.Button>
          </UI.Box>
        </UI.Box>
      )}
    </UI.Section>
  );
}
