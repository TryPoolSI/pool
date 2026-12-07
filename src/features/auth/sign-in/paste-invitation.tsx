import { useState } from "react";
import { router } from "expo-router";
import { INVITATIONS_PATH } from "@/lib/auth/paths";
import {
  invitationParts,
  looksLikePersonalCode,
  rememberInvitation,
} from "@/services/invitation-link";
import { CommandForm } from "@/ui/command-form";
import * as UI from "@/ui/elements";
import {
  InvitationLinkField,
  invalidInvitationLink,
} from "@/features/invitations/link-field";

export function PasteInvitation() {
  const [open, setOpen] = useState(false);
  const [link, setLink] = useState("");
  return (
    <>
      <UI.Button
        className="quiet"
        style={{ paddingHorizontal: 0 }}
        onPress={() => setOpen(!open)}
      >
        Have an invitation code or link?
      </UI.Button>
      {open && (
        <CommandForm
          label="Use invitation"
          secondary
          action={async () => {
            if (looksLikePersonalCode(link)) {
              return {
                error:
                  "That’s a personal code, not an invitation code. Sign in first, then share your personal code with the person inviting you.",
              };
            }
            const valid = invitationParts(link);
            try {
              await rememberInvitation(link);
            } catch {
              return {
                error:
                  "Pool couldn’t keep that invitation. Try again, or sign in first and enter it under Invitations.",
              };
            }
            if (!valid) return { error: invalidInvitationLink };
            router.setParams({ next: INVITATIONS_PATH });
            setLink("");
            setOpen(false);
          }}
        >
          <InvitationLinkField value={link} onChange={setLink} />
        </CommandForm>
      )}
    </>
  );
}
