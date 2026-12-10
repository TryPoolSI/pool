import { useEffect, useState } from "react";
import { AccessibilityInfo, Platform } from "react-native";
import { Redirect, useLocalSearchParams } from "expo-router";
import * as Linking from "expo-linking";
import * as UI from "@/ui/elements";
import { ACCOUNT_PATH, emailLinkType, validTokenHash } from "@/lib/auth/paths";
import { useSession } from "@/services/session";
import { confirmEmail } from "@/services/auth";
import { CommandForm, Fields } from "@/ui/command-form";
import Link from "@/ui/link";

type EmailChangeOutcome = {
  status: "partial" | "confirmed";
  message: string;
  userId?: string;
};

function EmailChangeResult({
  outcome,
  signedInUserId,
}: {
  outcome: EmailChangeOutcome;
  signedInUserId?: string;
}) {
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(outcome.message);
  }, [outcome.message]);

  const sameAccount =
    Boolean(signedInUserId) && signedInUserId === outcome.userId;

  if (outcome.status === "partial") {
    return (
      <>
        <UI.Heading1>One email confirmed</UI.Heading1>
        <UI.Paragraph role="status">{outcome.message}</UI.Paragraph>
        <UI.Nav aria-label="Next steps">
          <Link href={signedInUserId ? ACCOUNT_PATH : "/sign-in"}>
            {signedInUserId ? "Back to Account" : "Back to sign in"}
          </Link>
        </UI.Nav>
      </>
    );
  }

  return (
    <>
      <UI.Heading1>Email confirmed</UI.Heading1>
      <UI.Paragraph role="status">{outcome.message}</UI.Paragraph>
      {sameAccount ? (
        <Link className="button primary" href={ACCOUNT_PATH}>
          Back to Account
        </Link>
      ) : signedInUserId ? (
        <>
          <UI.Paragraph>
            This browser is signed in to a different account.
          </UI.Paragraph>
          <UI.Nav aria-label="Next steps">
            <Link href="/sign-in">Sign in</Link>
            <Link href={ACCOUNT_PATH}>Back to Account</Link>
          </UI.Nav>
        </>
      ) : (
        <Link className="button primary" href="/sign-in">
          Sign in
        </Link>
      )}
    </>
  );
}

export default function Confirm() {
  const { token_hash: tokenHash, type: linkType } = useLocalSearchParams<{
    token_hash: string;
    type: string;
  }>();
  const type = emailLinkType(linkType);
  if (!validTokenHash(tokenHash) || !type) {
    if (type === "signup" || type === "email_change")
      return <Redirect href={`/auth/error?type=${type}`} />;
    return (
      <>
        <UI.Heading1>This link could not be used</UI.Heading1>
        <Link href="/auth/error">Request another link</Link>
      </>
    );
  }
  return <ConfirmationForm key={`${type}:${tokenHash}`} type={type} tokenHash={tokenHash} />;
}

function ConfirmationForm({
  type,
  tokenHash,
}: {
  type: NonNullable<ReturnType<typeof emailLinkType>>;
  tokenHash: string;
}) {
  const { user, ready, retry } = useSession();
  const [outcome, setOutcome] = useState<EmailChangeOutcome | null>(null);
  if (type === "email_change" && outcome)
    return <EmailChangeResult outcome={outcome} signedInUserId={user?.id} />;

  const heading =
    type === "recovery"
      ? "Reset your Pool password"
      : type === "email_change"
        ? "Confirm your email change"
        : "Confirm your email";
  const body =
    type === "recovery"
      ? "Continue to choose a new password. This link works once."
      : type === "email_change"
        ? "Both your current and new email addresses must be confirmed before your sign-in email changes. This link works once."
        : "One more tap finishes setting up your account. This link works once.";
  const label =
    type === "recovery"
      ? "Choose a new password"
      : type === "email_change"
        ? "Confirm email change"
        : "Confirm email";

  return (
    <>
      <UI.Heading1>{heading}</UI.Heading1>
      <UI.Paragraph>{body}</UI.Paragraph>
      <CommandForm
        fields={{
          token_hash: tokenHash,
          type,
        }}
        action={async (values) => {
          const result = await confirmEmail(new Fields(values));
          if (result.emailChange && result.message) {
            if (result.emailChange === "confirmed" && (!ready || user?.id === result.confirmedUserId))
              retry();
            setOutcome({
              status: result.emailChange,
              message: result.message,
              userId: result.confirmedUserId,
            });
          }
          return result;
        }}
        label={label}
      />
      {Platform.OS === "web" && (
        <UI.Button
          onPress={() =>
            Linking.openURL(
              `pool:///auth/confirm?${new URLSearchParams({ token_hash: tokenHash, type })}`,
            )
          }
        >
          Open in Pool for iOS
        </UI.Button>
      )}
    </>
  );
}
