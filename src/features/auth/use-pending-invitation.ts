import { useEffect, useState } from "react";
import { invitationParts, onInvitation } from "@/services/invitation-link";

export type PendingInvitationKind = "email-or-kind" | "shareable" | null;

/** Track whether a valid invitation is currently saved in local storage. */
export function usePendingInvitationKind(): PendingInvitationKind {
  const [pendingKind, setPendingKind] = useState<PendingInvitationKind>(null);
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
  return pendingKind;
}
