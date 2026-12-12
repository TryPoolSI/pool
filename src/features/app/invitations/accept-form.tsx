import { useEffect, useRef, useState } from "react";
import { useWindowDimensions } from "react-native";
import * as UI from "@/ui/elements";
import Link from "@/ui/link";
import { colors, spacing, styles } from "@/ui/styles";
import { AuthForm } from "@/features/auth/auth-form";
import {
  InvitationLinkField,
  invalidInvitationLink,
  personalCodeNotInvite,
} from "@/features/invitations/link-field";
import { membershipAction } from "@/services/membership-actions";
import { familyPath, type ActiveFamily } from "@/services/active-family";
import { useSession } from "@/services/session";
import {
  useOwnDisplayName,
  usePendingAccountInvitations,
  type PendingAccountInvitation,
} from "@/services/invitations";
import type { MembershipState } from "@/lib/membership";
import { shortDate } from "../invitation-list";
import { MembershipForm, NameField } from "../membership-form";
import { Icon } from "../presentation";
import {
  invitationKey,
  invitationParts,
  looksLikePersonalCode,
  onInvitation,
  rememberInvitation,
  type InvitationParts,
} from "@/services/invitation-link";

// Cards that hold a form are no wider than the form itself.
const card = { maxWidth: styles.form.maxWidth, width: "100%" } as const;

type Check =
  | { state: "checking" }
  | { state: "found"; preview: NonNullable<MembershipState["preview"]> }
  | { state: "failed"; error: string; issue?: MembershipState["issue"] };

function InvitationSummaryHeader({
  kind,
  name,
  inviterName,
  expires,
}: {
  kind: "guardian" | "circle";
  name: string;
  inviterName: string;
  expires: string;
}) {
  return (
    <UI.Box style={[styles.row, { alignItems: "flex-start" }]}>
      <UI.Box className="team-icon">
        <Icon name={kind === "guardian" ? "users" : "car"} />
      </UI.Box>
      <UI.Box style={{ flex: 1 }}>
        <UI.Heading2 style={{ marginBottom: spacing.xs }}>
          {kind === "guardian" ? "Join family" : "Join circle"}: {name}
        </UI.Heading2>
        <UI.Small style={{ color: colors.ink, fontWeight: "600" }}>
          Invited by {inviterName}
        </UI.Small>
        <UI.Small style={{ color: colors.muted }}>
          {kind === "guardian"
            ? "You’ll be a guardian: you can manage this family’s children and rides."
            : "A circle is the group of families you share rides with."}{" "}
          Expires {shortDate(expires)}.
        </UI.Small>
      </UI.Box>
    </UI.Box>
  );
}

function InvitationAcceptanceBody({
  command,
  fields,
  kind,
  name,
  family,
  membershipReady,
  knownName,
  profilePending,
  issue,
  onIssue,
}: {
  command: "accept-invitation" | "accept-invitation-code" | "accept-account-invitation";
  fields: Record<string, string>;
  kind: "guardian" | "circle";
  name: string;
  family: ActiveFamily | null | undefined;
  membershipReady: boolean;
  knownName: string;
  profilePending: boolean;
  issue: MembershipState["issue"];
  onIssue: (issue: MembershipState["issue"]) => void;
}) {
  const circleRequiresOwner = kind === "circle" && family?.role === "guardian";
  return (
    <>
      {circleRequiresOwner ? (
        <UI.Paragraph role="status" className="notice attention">
          Only a family’s owner can add it to a circle. Ask the circle’s
          organizer to invite your family’s owner instead.
        </UI.Paragraph>
      ) : (
        family !== undefined &&
        !profilePending && (
          <MembershipForm
            command={command}
            fields={{
              ...fields,
              effective_kind: kind,
              ...(knownName ? { display_name: knownName } : {}),
              ...(kind === "circle"
                ? { family_choice: family?.id ?? "new" }
                : {}),
            }}
            label={`Join ${name}`}
            disabled={!membershipReady}
            creates
            successMessage={`You joined ${name}`}
            onResult={(result) => onIssue(result.issue)}
          >
            {!knownName && (
              <NameField name="display_name" label="Your name" />
            )}
            {kind === "circle" &&
              (family ? (
                <UI.Paragraph style={{ marginVertical: 0 }}>
                  {family.name} will join this circle.
                </UI.Paragraph>
              ) : (
                <>
                  <NameField placeholder="The Riveras" />
                  <UI.Small style={{ color: colors.muted }}>
                    Your family is the adults and children in your household.
                    It joins this circle.
                  </UI.Small>
                </>
              ))}
          </MembershipForm>
        )
      )}
      {(issue === "active-family" || issue === "retry-membership") && family && (
        <Link href={familyPath(family.id)}>My family</Link>
      )}
    </>
  );
}

export function PendingAccountInvitations({
  family,
  membershipReady,
  target,
}: {
  family: ActiveFamily | null | undefined;
  membershipReady: boolean;
  target?: string;
}) {
  const pending = usePendingAccountInvitations(target);
  const profile = useOwnDisplayName();
  const [issues, setIssues] = useState<
    Record<string, MembershipState["issue"]>
  >({});

  const pinned = pending.data?.pages[0]?.target;
  const invitations = [...(pinned ? [pinned] : []), ...(pending.data?.pages.flatMap((page) => page.items) ?? [])];
  if (!target && !pending.isError && !invitations.length) return null;

  return (
    <UI.Box
      role="region"
      aria-label="Invitations for you"
      style={{ gap: spacing.md, marginBottom: spacing.md }}
    >
      <UI.Heading2 style={{ marginBottom: 0 }}>Invitations for you</UI.Heading2>
      {pending.isPending && <UI.Loading>Loading invitations…</UI.Loading>}
      {pending.isError && (
        <>
          <UI.Paragraph role="alert">{pending.error.message}</UI.Paragraph>
          <UI.Button onPress={() => void pending.refetch()}>Try again</UI.Button>
        </>
      )}
      {target && pending.isSuccess && !pinned && (
        <UI.Paragraph role="status">This invitation is no longer available.</UI.Paragraph>
      )}
      {invitations.map((invite: PendingAccountInvitation) => (
        <UI.Section key={invite.id} style={card}>
          <InvitationSummaryHeader
            kind={invite.kind}
            name={invite.scope_name}
            inviterName={invite.inviter_name}
            expires={invite.expires_at}
          />
          <InvitationAcceptanceBody
            command="accept-account-invitation"
            fields={{ invitation_id: invite.id }}
            kind={invite.kind}
            name={invite.scope_name}
            family={family}
            membershipReady={membershipReady}
            knownName={profile.data ?? ""}
            profilePending={profile.isPending}
            issue={issues[invite.id]}
            onIssue={(issue) =>
              setIssues((prev) => ({ ...prev, [invite.id]: issue }))
            }
          />
          <MembershipForm
            command="decline-invitation"
            fields={{ invitation_id: invite.id }}
            label="Decline"
            tone="quiet"
            secondary
            after="toast"
            successMessage="Invitation declined"
          />
        </UI.Section>
      ))}
      {pending.hasNextPage && (
        <UI.Button disabled={pending.isFetching} busy={pending.isFetchingNextPage} onPress={() => void pending.fetchNextPage()}>
          Show more invitations
        </UI.Button>
      )}
    </UI.Box>
  );
}

export function AcceptInvitation({
  family,
  membershipReady,
}: {
  family: ActiveFamily | null | undefined;
  membershipReady: boolean;
}) {
  const [link, setLink] = useState("");
  const [submittedCode, setSubmittedCode] = useState<string | null>(null);
  // Typed codes are checked on submit rather than per keystroke so failed
  // lookup bounds are never spent on partial input.
  const [invalidMessage, setInvalidMessage] = useState<string | null>(null);
  const [found, setFound] = useState(false);
  const localInteraction = useRef(false);

  useEffect(
    () =>
      onInvitation((value, { initial }) => {
        if (initial && localInteraction.current) return;
        setLink(value);
        const parts = invitationParts(value);
        if (!parts) setFound(false);
        if (parts && "code" in parts) {
          setSubmittedCode(parts.code);
          setInvalidMessage(null);
        } else {
          setSubmittedCode(null);
          setInvalidMessage(
            value && !parts ? invalidInvitationLink : null,
          );
        }
      }),
    [],
  );

  const liveParts = invitationParts(link);
  const activeTarget: InvitationParts | null =
    liveParts && "token" in liveParts
      ? liveParts
      : submittedCode
        ? { code: submittedCode }
        : null;

  function pasteAgain() {
    localInteraction.current = true;
    setFound(false);
    setInvalidMessage(null);
    setSubmittedCode(null);
    setLink("");
    void rememberInvitation("").catch(() => {});
  }

  function checkInput() {
    localInteraction.current = true;
    const trimmed = link.trim();
    if (!trimmed) {
      setInvalidMessage("Enter an invitation code or paste your link first.");
      return;
    }
    if (looksLikePersonalCode(trimmed)) {
      setInvalidMessage(personalCodeNotInvite);
      return;
    }
    const parts = invitationParts(trimmed);
    if (!parts) {
      setInvalidMessage(invalidInvitationLink);
      return;
    }
    if ("code" in parts) {
      setInvalidMessage(null);
      setSubmittedCode(parts.code);
      // Checking can continue without persistence.
      void rememberInvitation(parts.code).catch(() => {});
    }
  }

  return (
    <>
      {!(activeTarget && found) && (
        <UI.Section style={card}>
          <InvitationLinkField
            value={link}
            hint="Enter an invitation code (JOIN-…) or paste the link you were sent. A family invitation adds you to that family; a circle invitation adds your family to that circle."
            onChange={(value) => {
              localInteraction.current = true;
              setInvalidMessage(null);
              setSubmittedCode(null);
              setFound(false);
              setLink(value);
              const parts = invitationParts(value);
              if (parts && "token" in parts)
                void rememberInvitation(value).catch(() => {});
            }}
          />
          {invalidMessage && !activeTarget && (
            <UI.Paragraph role="alert">{invalidMessage}</UI.Paragraph>
          )}
          {!activeTarget && (
            <UI.Button
              className="primary"
              style={{ marginTop: spacing.lg }}
              onPress={checkInput}
            >
              Check invitation
            </UI.Button>
          )}
        </UI.Section>
      )}
      {activeTarget && (
        <InvitationDecision
          key={invitationKey(activeTarget)}
          parsed={activeTarget}
          family={family}
          membershipReady={membershipReady}
          onFound={() => setFound(true)}
          onPasteAgain={pasteAgain}
        />
      )}
    </>
  );
}

function InvitationDecision({
  parsed,
  family,
  membershipReady,
  onFound,
  onPasteAgain,
}: {
  parsed: InvitationParts;
  family: ActiveFamily | null | undefined;
  membershipReady: boolean;
  onFound: () => void;
  onPasteAgain: () => void;
}) {
  const [check, setCheck] = useState<Check>({ state: "checking" });
  const [issue, setIssue] = useState<MembershipState["issue"]>();
  const { user } = useSession();
  const { width } = useWindowDimensions();
  const profile = useOwnDisplayName();
  const targetKey = invitationKey(parsed);

  useEffect(() => {
    let current = true;
    const request =
      "token" in parsed
        ? membershipAction({}, {
            command: "preview-invitation",
            ...(parsed && "kind" in parsed ? { kind: parsed.kind } : {}),
            token: parsed.token,
          })
        : membershipAction({}, {
            command: "preview-invitation-code",
            code: parsed.code,
          });
    request
      .then((result) => {
        if (!current) return;
        if (result.preview) {
          setCheck({ state: "found", preview: result.preview });
          onFound();
        } else {
          setCheck({
            state: "failed",
            error: result.error ?? invalidInvitationLink,
            issue: result.issue,
          });
        }
      })
      .catch(() => {
        if (current) {
          setCheck({
            state: "failed",
            error:
              "Pool couldn’t check this invitation. Check your connection and try again.",
          });
        }
      });
    return () => {
      current = false;
    };
    // One check per invitation capability: this component is keyed by targetKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey]);

  if (check.state === "checking")
    return <UI.Loading>Checking your invitation…</UI.Loading>;

  const stacked = width <= 650 ? ({ alignSelf: "stretch" } as const) : undefined;
  if (check.state === "failed")
    return (
      <UI.Section style={card}>
        <UI.Paragraph role="alert" style={{ marginTop: 0 }}>
          {check.error}
        </UI.Paragraph>
        {check.issue === "invite-unavailable" && "token" in parsed && (
          <UI.Paragraph>You’re signed in as {user?.email}.</UI.Paragraph>
        )}
        <UI.Button style={stacked} onPress={onPasteAgain}>
          Try another code or link
        </UI.Button>
        {check.issue === "invite-unavailable" && "token" in parsed && (
          <AuthForm mode="switch-account" />
        )}
      </UI.Section>
    );

  const { preview } = check;
  const knownName = profile.data ?? "";
  return (
    <UI.Section style={card}>
      <InvitationSummaryHeader
        kind={preview.kind}
        name={preview.name}
        inviterName={preview.inviterName}
        expires={preview.expires}
      />
      <InvitationAcceptanceBody
        command={
          "token" in parsed ? "accept-invitation" : "accept-invitation-code"
        }
        fields={
          "token" in parsed
            ? {
                ...(parsed && "kind" in parsed ? { kind: parsed.kind } : {}),
                token: parsed.token,
              }
            : { code: parsed.code }
        }
        kind={preview.kind}
        name={preview.name}
        family={family}
        membershipReady={membershipReady}
        knownName={knownName}
        profilePending={profile.isPending}
        issue={issue}
        onIssue={setIssue}
      />
      {issue === "invite-unavailable" && "token" in parsed && (
        <>
          <UI.Paragraph>You’re signed in as {user?.email}.</UI.Paragraph>
          <AuthForm mode="switch-account" />
        </>
      )}
      <UI.Button className="quiet" style={stacked} onPress={onPasteAgain}>
        Use a different code or link
      </UI.Button>
    </UI.Section>
  );
}
