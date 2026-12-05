import { useRef, useState } from "react";
import { useWindowDimensions } from "react-native";
import * as UI from "@/ui/elements";
import { CommandForm } from "@/ui/command-form";
import { spacing } from "@/ui/styles";
import { OutcomeFocus } from "./outcome-focus";
import type { MembershipState } from "@/lib/membership";
import { membershipAction } from "@/services/membership-actions";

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

export function InviteForm({
  kind,
  scopeId,
}: {
  kind: "guardian" | "circle";
  scopeId: string;
}) {
  const [sent, setSent] = useState<MembershipState>();
  const { width } = useWindowDimensions();
  if (sent?.email) {
    const message = sent.alreadyPending
      ? sent.message
      : `Pool emailed ${sent.email}. The invitation is pending until they accept.`;
    return (
      <UI.Box style={{ gap: spacing.lg, paddingBottom: spacing.sm }}>
        <OutcomeFocus state={{ message }}>
          <UI.Heading3>
            {sent.alreadyPending ? "Invitation pending" : "Invitation sent"}
          </UI.Heading3>
          <UI.Paragraph role="status" style={{ marginVertical: 0 }}>
            {message}
          </UI.Paragraph>
        </OutcomeFocus>
        <UI.Button
          className="quiet"
          style={width <= 650 ? { alignSelf: "stretch" } : undefined}
          onPress={() => setSent(undefined)}
        >
          Invite someone else
        </UI.Button>
      </UI.Box>
    );
  }
  return (
    <CommandForm
      action={(values) => membershipAction({}, values)}
      fields={{ command: "create-invitation", kind, scope_id: scopeId }}
      onResult={(result) => {
        if (!result.error && result.email) setSent(result);
      }}
      label="Send invitation"
      pendingLabel="Sending…"
      after="inline"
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
  );
}
