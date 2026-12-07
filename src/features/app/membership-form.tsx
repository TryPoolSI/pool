import { useRef, useState } from "react";
import * as Clipboard from "expo-clipboard";
import Constants from "expo-constants";
import { Platform, useWindowDimensions } from "react-native";
import * as UI from "@/ui/elements";
import { CommandForm } from "@/ui/command-form";
import { spacing, styles } from "@/ui/styles";
import type { MembershipState } from "@/lib/membership";
import { membershipAction } from "@/services/membership-actions";
import { shareMessage } from "@/services/invitations";

export function MembershipForm({
  command,
  fields = {},
  label,
  children,
  onResult,
  creates,
  disabled,
  tone,
  secondary,
  after,
  successMessage,
}: {
  command: string;
  fields?: Record<string, string>;
  label: string;
  children?: React.ReactNode;
  onResult?: (result: MembershipState) => void;
  creates?: boolean;
  disabled?: boolean;
  tone?: "danger" | "quiet";
  secondary?: boolean;
  after?: "open" | "close" | "toast" | "inline";
  // Names the person or thing in the confirmation ("You joined Oak Street").
  successMessage?: string;
}) {
  const previous = useRef<MembershipState>({});
  return (
    <CommandForm
      action={async (values) => {
        const result = await membershipAction(previous.current, values);
        return successMessage && !result.error
          ? { ...result, message: successMessage }
          : result;
      }}
      fields={{ command, ...fields }}
      label={label}
      onResult={(result) => {
        previous.current = result;
        onResult?.(result);
      }}
      creates={creates}
      disabled={disabled}
      tone={tone}
      secondary={secondary}
      after={after}
    >
      {children}
    </CommandForm>
  );
}

export function NameField({
  label = "Family name",
  name = "name",
  placeholder,
  defaultValue,
}: {
  label?: string;
  name?: string;
  placeholder?: string;
  defaultValue?: string;
}) {
  return (
    <UI.Label>
      {label}
      <UI.Field
        name={name}
        required
        maxLength={80}
        placeholder={placeholder}
        defaultValue={defaultValue}
        autoComplete={name === "display_name" ? "nickname" : "off"}
      />
    </UI.Label>
  );
}

// A destructive action keeps one plain confirmation ("Remove Sam from the
// family"). The service refuses the command without it.
export function ConfirmRemoval({ children }: { children: React.ReactNode }) {
  return (
    <UI.Label className="checkbox-label">
      <UI.Field type="checkbox" name="confirm" value="yes" required />
      {children}
    </UI.Label>
  );
}

function webOrigin() {
  const origin =
    Platform.OS === "web"
      ? globalThis.location?.origin
      : process.env.EXPO_PUBLIC_WEB_ORIGIN ||
        Constants.expoConfig?.extra?.webOrigin;
  return origin || "http://localhost:3000";
}

function invitationLink(kind: string, token: string) {
  return `${webOrigin()}/app/invitations#kind=${kind}&token=${token}`;
}

function shareableInvitationLink(token: string) {
  return `${webOrigin()}/app/invitations#token=${token}`;
}

type InviteMethod = "shareable" | "personal" | "email";

// Creating an invitation replaces the form with its outcome, so the same
// invite cannot be created twice by pressing the button again.
export function InviteForm({
  kind,
  scopeId,
}: {
  kind: "guardian" | "circle";
  scopeId: string;
}) {
  const [method, setMethod] = useState<InviteMethod>("shareable");
  const [createdShareable, setCreatedShareable] = useState<{
    code: string;
    link: string;
  }>();
  const [createdPersonal, setCreatedPersonal] = useState(false);
  const [createdEmail, setCreatedEmail] = useState<{
    email: string;
    link: string;
  }>();
  const [copiedTarget, setCopiedTarget] = useState<"code" | "link" | null>(
    null,
  );
  const [shareState, setShareState] = useState<"idle" | "shared" | "copied">(
    "idle",
  );
  const { width } = useWindowDimensions();
  // Like a form's own button, these span the sheet on a phone.
  const wide = width <= 650 ? ({ alignSelf: "stretch" } as const) : undefined;

  function resetCreated() {
    setCreatedShareable(undefined);
    setCreatedPersonal(false);
    setCreatedEmail(undefined);
    setCopiedTarget(null);
    setShareState("idle");
  }

  if (createdShareable) {
    const shareBody =
      kind === "guardian"
        ? `Join my family on Pool.\nOpen this link: ${createdShareable.link}\nOr enter code: ${createdShareable.code}`
        : `Join my carpool circle on Pool.\nOpen this link: ${createdShareable.link}\nOr enter code: ${createdShareable.code}`;
    return (
      <UI.Box style={{ gap: spacing.lg, paddingBottom: spacing.sm }}>
        <UI.Paragraph role="status" style={{ marginVertical: 0 }}>
          Send this code or link yourself. It works once for 7 days, and you can
          revoke it anytime.
        </UI.Paragraph>
        <UI.Label>
          Invitation code
          <UI.Field readOnly value={createdShareable.code} />
        </UI.Label>
        <UI.Label>
          Invitation link
          <UI.Field readOnly value={createdShareable.link} />
        </UI.Label>
        <UI.Box style={width <= 650 ? { gap: spacing.sm } : styles.actionRow}>
          <UI.Button
            className="primary"
            style={wide}
            onPress={async () => {
              try {
                await Clipboard.setStringAsync(createdShareable.code);
                setCopiedTarget("code");
                setShareState("idle");
              } catch {
                setCopiedTarget(null);
              }
            }}
          >
            {copiedTarget === "code" ? "Code copied" : "Copy code"}
          </UI.Button>
          <UI.Button
            className="secondary"
            style={wide}
            onPress={async () => {
              try {
                await Clipboard.setStringAsync(createdShareable.link);
                setCopiedTarget("link");
                setShareState("idle");
              } catch {
                setCopiedTarget(null);
              }
            }}
          >
            {copiedTarget === "link" ? "Link copied" : "Copy link"}
          </UI.Button>
          <UI.Button
            className="secondary"
            style={wide}
            onPress={async () => {
              const outcome = await shareMessage({
                title:
                  kind === "guardian"
                    ? "Pool family invitation"
                    : "Pool circle invitation",
                message: shareBody,
              });
              if (outcome !== "dismissed") {
                setCopiedTarget(null);
                setShareState(outcome);
              }
            }}
          >
            {shareState === "shared"
              ? "Shared"
              : shareState === "copied"
                ? "Invite text copied"
                : "Share"}
          </UI.Button>
          <UI.Button className="quiet" style={wide} onPress={resetCreated}>
            Invite someone else
          </UI.Button>
        </UI.Box>
      </UI.Box>
    );
  }

  if (createdPersonal) {
    return (
      <UI.Box style={{ gap: spacing.lg, paddingBottom: spacing.sm }}>
        <UI.Paragraph role="status" style={{ marginVertical: 0 }}>
          Invitation sent. They’ll see it next time they open Pool, and it
          expires in 7 days.
        </UI.Paragraph>
        <UI.Box style={width <= 650 ? { gap: spacing.sm } : styles.actionRow}>
          <UI.Button className="quiet" style={wide} onPress={resetCreated}>
            Invite someone else
          </UI.Button>
        </UI.Box>
      </UI.Box>
    );
  }

  if (createdEmail) {
    return (
      <UI.Box style={{ gap: spacing.lg, paddingBottom: spacing.sm }}>
        <UI.Paragraph role="status" style={{ marginVertical: 0 }}>
          Send this link yourself. Only {createdEmail.email} can use it, and it
          works for 7 days.
        </UI.Paragraph>
        <UI.Label>
          Invitation link
          <UI.Field readOnly value={createdEmail.link} />
        </UI.Label>
        <UI.Box style={width <= 650 ? { gap: spacing.sm } : styles.actionRow}>
          <UI.Button
            className="primary"
            style={wide}
            onPress={async () => {
              try {
                await Clipboard.setStringAsync(createdEmail.link);
                setCopiedTarget("link");
                setShareState("idle");
              } catch {
                setCopiedTarget(null);
              }
            }}
          >
            {copiedTarget === "link" ? "Copied" : "Copy invitation link"}
          </UI.Button>
          <UI.Button
            className="secondary"
            style={wide}
            onPress={async () => {
              const outcome = await shareMessage({
                title:
                  kind === "guardian"
                    ? "Pool family invitation"
                    : "Pool circle invitation",
                message: `Join me on Pool: ${createdEmail.link}`,
                fallbackText: createdEmail.link,
              });
              if (outcome !== "dismissed") {
                setCopiedTarget(null);
                setShareState(outcome);
              }
            }}
          >
            {shareState === "shared"
              ? "Shared"
              : shareState === "copied"
                ? "Link copied"
                : "Share"}
          </UI.Button>
          <UI.Button className="quiet" style={wide} onPress={resetCreated}>
            Invite someone else
          </UI.Button>
        </UI.Box>
      </UI.Box>
    );
  }

  return (
    <UI.Box style={{ gap: spacing.md }}>
      <UI.Choice
        aria-label="Invitation method"
        value={method}
        onChange={(event) => {
          setMethod(event.target.value as InviteMethod);
          resetCreated();
        }}
        options={[
          { value: "shareable", label: "Code & link" },
          { value: "personal", label: "Personal code" },
          { value: "email", label: "Email" },
        ]}
      />
      {method === "shareable" ? (
        <CommandForm
          key="shareable"
          action={async () => {
            const result = await membershipAction(
              {},
              {
                command: "create-shareable-invitation",
                kind,
                scope_id: scopeId,
              },
            );
            if (result.error || !result.token || !result.code) return result;
            setCreatedShareable({
              code: result.code,
              link: shareableInvitationLink(result.token),
            });
          }}
          label="Create code & link"
        >
          <UI.Paragraph style={{ marginVertical: 0 }}>
            {kind === "guardian"
              ? "Create a single-use code and link to invite a guardian without their email."
              : "Create a single-use code and link to invite another family’s owner without their email."}
          </UI.Paragraph>
        </CommandForm>
      ) : method === "personal" ? (
        <CommandForm
          key="personal"
          action={async (values) => {
            const result = await membershipAction(
              {},
              {
                ...values,
                command: "create-personal-code-invitation",
                kind,
                scope_id: scopeId,
              },
            );
            if (result.error) return result;
            setCreatedPersonal(true);
          }}
          label="Send invitation"
        >
          <UI.Paragraph style={{ marginVertical: 0 }}>
            Enter their personal Pool code (POOL-…). They’ll see your invitation
            in Pool and can choose to accept it.
          </UI.Paragraph>
          <UI.Label>
            Their personal code
            <UI.Field
              name="personal_code"
              required
              maxLength={24}
              autoComplete="off"
              autoCapitalize="characters"
              autoCorrect={false}
              placeholder="POOL-XXXX-XXXX-XXXX"
            />
          </UI.Label>
        </CommandForm>
      ) : (
        <CommandForm
          key="email"
          action={async (values) => {
            const result = await membershipAction(
              {},
              {
                ...values,
                command: "create-invitation",
                kind,
                scope_id: scopeId,
              },
            );
            if (result.error || !result.token) return result;
            setCreatedEmail({
              email: String(values.email ?? "")
                .trim()
                .toLowerCase(),
              link: invitationLink(kind, result.token),
            });
          }}
          label="Create invitation"
        >
          <UI.Label>
            Their email
            <UI.Field
              type="email"
              name="email"
              required
              maxLength={254}
              autoComplete="off"
              placeholder="name@example.com"
            />
          </UI.Label>
        </CommandForm>
      )}
    </UI.Box>
  );
}
