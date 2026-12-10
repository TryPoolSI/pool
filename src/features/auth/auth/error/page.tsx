import { useLocalSearchParams } from "expo-router";
import { ACCOUNT_PATH } from "@/lib/auth/paths";
import { useSession } from "@/services/session";
import * as UI from "@/ui/elements";
import Link from "@/ui/link";

export default function AuthError() {
  const { type } = useLocalSearchParams<{ type?: string }>();
  const { user } = useSession();
  const signup = type === "signup";
  const emailChange = type === "email_change";
  return (
    <>
      <UI.Heading1>This link could not be used</UI.Heading1>
      <UI.Paragraph>
        {signup
          ? "This confirmation link has expired or was already used. Ask for a new one, or sign in if you’ve already confirmed your email."
          : emailChange
            ? "This email-change link has expired or was already used. Request a new email change from your account, or sign in if your email is already updated."
            : "This link has expired, was already used, or was opened in a different browser. Ask for a new one and try again."}
      </UI.Paragraph>
      <UI.Nav aria-label="Try again">
        {!signup && !emailChange && (
          <Link href="/forgot-password">Request a new password reset link</Link>
        )}
        {!emailChange && (
          <Link href="/resend-confirmation">Resend confirmation email</Link>
        )}
        {emailChange && user && (
          <Link href={ACCOUNT_PATH}>Back to Account</Link>
        )}
        <Link href="/sign-in">
          {emailChange && !user ? "Sign in" : "Back to sign in"}
        </Link>
      </UI.Nav>
    </>
  );
}
