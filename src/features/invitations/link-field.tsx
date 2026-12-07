import * as UI from "@/ui/elements";
import { styles } from "@/ui/styles";

export const invalidInvitationLink =
  "That isn’t a valid Pool invitation code or link. Enter the full code (JOIN-…) or paste the whole link from the message you were sent.";

export const personalCodeNotInvite =
  "That’s a personal code, not an invitation code. Share your personal code with the person inviting you, or enter an invitation code (JOIN-…) or link.";

export function InvitationLinkField({
  value,
  onChange,
  hint,
}: {
  value: string;
  onChange: (value: string) => void;
  hint?: string;
}) {
  return (
    <UI.Label>
      Invitation code or link
      <UI.Field
        name="invitation_link"
        type="text"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect={false}
        placeholder="JOIN-XXXX-XXXX-XXXX or https://..."
      />
      {hint ? <UI.Inline style={styles.hint}>{hint}</UI.Inline> : null}
    </UI.Label>
  );
}
