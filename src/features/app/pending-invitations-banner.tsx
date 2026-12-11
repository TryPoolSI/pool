import * as UI from "@/ui/elements";
import Link from "@/ui/link";
import { styles } from "@/ui/styles";
import { usePendingAccountInvitations } from "@/services/invitations";
import { INVITATIONS_PATH } from "@/lib/auth/paths";

/** Surfaces pending account-level invitations on Account and Welcome. */
export function PendingInvitationsBanner() {
  const pending = usePendingAccountInvitations();
  const count = pending.data?.length ?? 0;
  if (!count) return null;
  return (
    <UI.Section style={{ maxWidth: styles.form.maxWidth, width: "100%" }}>
      <UI.Paragraph
        role="status"
        className="notice attention"
        style={{ marginTop: 0 }}
      >
        {count === 1
          ? "You have 1 invitation waiting in Pool."
          : `You have ${count} invitations waiting in Pool.`}
      </UI.Paragraph>
      <Link className="button primary" href={INVITATIONS_PATH}>
        Review {count === 1 ? "invitation" : "invitations"}
      </Link>
    </UI.Section>
  );
}
