import { useEffect, useRef, useState } from "react";
import { Redirect } from "expo-router";
import * as UI from "@/ui/elements";
import { SessionProblem } from "@/ui/session-problem";
import Link from "@/ui/link";
import { createClient } from "@/lib/supabase/client";
import { verifiedUser } from "@/lib/auth/identity";
import {
  clearPendingRecoveryIdentity,
  getPendingRecoveryIdentity,
  type RecoveryIdentity,
} from "@/services/recovery-context";
import { useSession } from "@/services/session";
import { AuthForm } from "../auth-form";

export default function ResetPassword() {
  const { user, ready, ended, error } = useSession();
  const [boundRecovery, setBoundRecovery] = useState<RecoveryIdentity | null>(
    null,
  );
  const [invalid, setInvalid] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const boundRef = useRef<RecoveryIdentity | null>(null);

  useEffect(() => {
    if (!ready || error || boundRef.current) return;
    if (
      !user &&
      (ended === "password-reset-pending" ||
        ended === "password-updated" ||
        ended === "password-updated-agents-unconfirmed" ||
        ended === "password-updated-signout-unconfirmed")
    ) {
      return;
    }
    let active = true;
    void (async () => {
      try {
        const client = await createClient();
        const pending = getPendingRecoveryIdentity();
        const verified = await verifiedUser(client);
        if (!active || boundRef.current) return;
        if (!verified || (pending && pending.userId !== verified.id)) {
          clearPendingRecoveryIdentity();
          setInvalid(true);
          return;
        }
        let accessToken =
          pending?.userId === verified.id ? pending.accessToken : undefined;
        let refreshToken =
          pending?.userId === verified.id ? pending.refreshToken : undefined;
        if (
          (!accessToken || !refreshToken) &&
          typeof client.auth.getSession === "function"
        ) {
          const {
            data: { session },
          } = await client.auth.getSession();
          if (!active || boundRef.current) return;
          if (session?.user?.id === verified.id) {
            accessToken = accessToken ?? session.access_token;
            refreshToken = refreshToken ?? session.refresh_token;
          }
        }
        const identity: RecoveryIdentity = {
          userId: verified.id,
          accessToken,
          refreshToken,
        };
        boundRef.current = identity;
        setBoundRecovery(identity);
      } catch {
        if (!active || boundRef.current) return;
        setLoadError(
          "Pool couldn’t verify your reset session. Check your connection and try again.",
        );
      }
    })();
    return () => {
      active = false;
    };
  }, [ready, error, user, ended, attempt]);

  if (!user && ended === "password-reset-pending") {
    return <UI.Loading />;
  }
  if (
    !user &&
    (ended === "password-updated" ||
      ended === "password-updated-agents-unconfirmed" ||
      ended === "password-updated-signout-unconfirmed")
  ) {
    return (
      <Redirect
        href={{
          pathname: "/sign-in",
          params: { message: ended },
        }}
      />
    );
  }
  if (error) {
    return <SessionProblem />;
  }
  if (invalid) {
    return <Redirect href="/auth/error" />;
  }
  if (loadError) {
    return (
      <UI.Box>
        <UI.Paragraph role="alert">{loadError}</UI.Paragraph>
        <UI.Button
          onPress={() => {
            setLoadError(null);
            setAttempt((count) => count + 1);
          }}
        >
          Try again
        </UI.Button>
      </UI.Box>
    );
  }
  if (!boundRecovery) {
    return <UI.Loading />;
  }
  return (
    <>
      <UI.Heading1>Choose a new password</UI.Heading1>
      <UI.Paragraph>
        Saving signs you out everywhere. Sign in again with your new password.
      </UI.Paragraph>
      <AuthForm mode="reset" expectedUserId={boundRecovery.userId} />
      <Link href="/app">Back to your account</Link>
    </>
  );
}
