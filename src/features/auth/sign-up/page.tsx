import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { INVITATIONS_PATH, INVITATION_SIGN_IN } from "@/lib/auth/paths";
import { signupConfirmationCopy } from "@/services/auth";
import * as UI from "@/ui/elements";
import Link from "@/ui/link";
import { AuthForm, ResendConfirmation } from "../auth-form";
import { usePendingInvitationKind } from "../use-pending-invitation";

// Shown in place of the form once the account is requested: where to look,
// and what to do if nothing arrives.
function CheckInbox({
  email,
  signInPath,
  hasInvitation,
  onBack,
}: {
  email: string;
  signInPath: string;
  hasInvitation: boolean;
  onBack: () => void;
}) {
  const message = `Check your email at ${email} for a confirmation link.`;
  const [, signInLabel, conjunction, resetLabel, punctuation] =
    signupConfirmationCopy;
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(message);
  }, [message]);
  return (
    <>
      <UI.Heading1>Check your inbox</UI.Heading1>
      <UI.Paragraph role="status">{message}</UI.Paragraph>
      <UI.Paragraph>
        Open the link to finish, then sign in. If you already have an account,{" "}
        <Link href={signInPath}>{signInLabel}</Link>
        {conjunction}
        <Link href="/forgot-password">{resetLabel}</Link>
        {punctuation}
      </UI.Paragraph>
      {hasInvitation && (
        <UI.Paragraph className="notice">
          Your invitation is saved. Confirm your email, then sign in to return
          to your invitation.
        </UI.Paragraph>
      )}
      <ResendConfirmation email={email} />
      <UI.Nav aria-label="Account help">
        <UI.Button
          className="quiet"
          style={{ paddingHorizontal: 0 }}
          onPress={onBack}
        >
          Use a different email
        </UI.Button>
      </UI.Nav>
    </>
  );
}

export default function SignUp() {
  const { next } = useLocalSearchParams<{ next?: string }>();
  const pendingKind = usePendingInvitationKind();
  const hasInvitation = pendingKind !== null;
  const joining = next === INVITATIONS_PATH || hasInvitation;
  const signInPath = joining ? INVITATION_SIGN_IN : "/sign-in";
  const [sentTo, setSentTo] = useState("");
  const invitationNotice =
    pendingKind === "email-or-kind"
      ? "Invitation saved. Create your account with the invited email address, confirm your email, then sign in to return to your invitation."
      : pendingKind === "shareable"
        ? "Invitation saved. Create your account, confirm your email, then sign in to return to your invitation."
        : "";
  useEffect(() => {
    if (!sentTo && invitationNotice) {
      AccessibilityInfo.announceForAccessibility(invitationNotice);
    }
  }, [sentTo, invitationNotice]);
  if (sentTo)
    return (
      <CheckInbox
        email={sentTo}
        signInPath={signInPath}
        hasInvitation={hasInvitation}
        onBack={() => setSentTo("")}
      />
    );
  return (
    <>
      <UI.Heading1>Create your Pool account</UI.Heading1>
      <UI.Paragraph>For adults who share the driving.</UI.Paragraph>
      {invitationNotice ? (
        <UI.Paragraph role="status">{invitationNotice}</UI.Paragraph>
      ) : null}
      <AuthForm
        mode="sign-up"
        next={joining ? INVITATIONS_PATH : undefined}
        onConfirmationSent={setSentTo}
      />
      <UI.Nav aria-label="Account help">
        <Link href={signInPath}>Already have an account? Sign in</Link>
      </UI.Nav>
    </>
  );
}
