import { useEffect, useState } from "react";
import { AccessibilityInfo } from "react-native";
import { router } from "expo-router";
import { INVITATIONS_PATH } from "@/lib/auth/paths";
import {
  invitationParts,
  isCurrentInvitationGeneration,
  looksLikePersonalCode,
  onInvitation,
  rememberInvitation,
} from "@/services/invitation-link";
import { CommandForm } from "@/ui/command-form";
import * as UI from "@/ui/elements";
import {
  InvitationLinkField,
  invalidInvitationLink,
} from "@/features/invitations/link-field";

export const invitationReadyMessage =
  "Invitation ready. Sign in or create an account to open it.";

export function PasteInvitation() {
  const [open, setOpen] = useState(false);
  const [link, setLink] = useState("");
  const [savedCount, setSavedCount] = useState(0);
  useEffect(
    () =>
      onInvitation((value) => {
        if (!invitationParts(value)) setSavedCount(0);
      }),
    [],
  );
  useEffect(() => {
    if (savedCount > 0) {
      AccessibilityInfo.announceForAccessibility(invitationReadyMessage);
    }
  }, [savedCount]);
  return (
    <>
      <UI.Button
        className="quiet"
        style={{ paddingHorizontal: 0 }}
        onPress={() => setOpen(!open)}
      >
        Have an invitation code or link?
      </UI.Button>
      {savedCount > 0 && (
        <UI.Paragraph role="status">{invitationReadyMessage}</UI.Paragraph>
      )}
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
            let savedGeneration: number;
            try {
              savedGeneration = await rememberInvitation(link, {
                rollbackOnError: true,
              });
            } catch {
              setSavedCount(0);
              return {
                error:
                  "Pool couldn’t keep that invitation. Try again, or sign in first and enter it under Invitations.",
              };
            }
            if (!valid) {
              setSavedCount(0);
              return { error: invalidInvitationLink };
            }
            if (!isCurrentInvitationGeneration(savedGeneration)) return {};
            router.setParams({ next: INVITATIONS_PATH });
            setLink("");
            setOpen(false);
            setSavedCount((count) => count + 1);
          }}
        >
          <InvitationLinkField value={link} onChange={setLink} />
        </CommandForm>
      )}
    </>
  );
}
