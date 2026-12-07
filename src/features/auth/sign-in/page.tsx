import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";
import { useLocalSearchParams } from "expo-router";
import * as UI from "@/ui/elements";
import Link from "@/ui/link";
import { useSession } from "@/services/session";
import { SessionProblem } from "@/ui/session-problem";
import { AuthForm } from "../auth-form";
import {
  appReturnPath,
  INVITATIONS_PATH,
  INVITATION_SIGN_UP,
} from "@/lib/auth/paths";
import {
  invitationParts,
  onInvitation,
} from "@/services/invitation-link";
import { PasteInvitation } from "./paste-invitation";

function EmailConfirmed() {
  const message = "Email confirmed. Sign in to continue.";
  useEffect(() => {
    AccessibilityInfo.announceForAccessibility(message);
  }, [message]);
  return (
    <>
      <UI.Paragraph role="status">{message}</UI.Paragraph>
      <UI.Paragraph>
        Joining with an invitation on another device? Sign in, then reopen the
        original invitation link or enter its code.
      </UI.Paragraph>
    </>
  );
}

export default function SignIn() {
  const params = useLocalSearchParams<{ next?: string; message?: string }>();
  const { error } = useSession();
  const [pendingKind, setPendingKind] = useState<"email-or-kind" | "shareable" | null>(
    null,
  );
  useEffect(
    () =>
      onInvitation((value) => {
        const parts = invitationParts(value);
        if (!parts) setPendingKind(null);
        else if ("kind" in parts) setPendingKind("email-or-kind");
        else setPendingKind("shareable");
      }),
    [],
  );
  const next =
    params.next === undefined ? undefined : appReturnPath(params.next);
  const joining = next === INVITATIONS_PATH;
  if (error) return <SessionProblem />;
  return (
    <>
      <UI.Heading1>Sign in to Pool</UI.Heading1>
      {params.message === "signed-out" && (
        <UI.Paragraph role="status">You’re signed out.</UI.Paragraph>
      )}
      {params.message === "password-updated" && (
        <UI.Paragraph role="status">
          Password saved. Sign in with your new password.
        </UI.Paragraph>
      )}
      {params.message === "email-confirmed" && <EmailConfirmed />}
      {joining && (
        <UI.Paragraph>
          {pendingKind === "shareable"
            ? "Sign in with your Pool account to open this invitation."
            : "Sign in with the email address on your invitation."}
        </UI.Paragraph>
      )}
      <AuthForm
        mode="sign-in"
        next={next}
        resumeInvitation={params.message === "email-confirmed"}
      />
      <PasteInvitation />
      <UI.Nav aria-label="Account help">
        <Link href="/forgot-password">Forgot password?</Link>
        <Link href={joining ? INVITATION_SIGN_UP : "/sign-up"}>
          Create an adult account
        </Link>
      </UI.Nav>
    </>
  );
}
