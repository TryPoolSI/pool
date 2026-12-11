import { useState } from "react";
import { Redirect } from "expo-router";
import * as UI from "@/ui/elements";
import Link from "@/ui/link";
import { spacing, styles } from "@/ui/styles";
import { familyPath, useActiveFamily } from "@/services/active-family";
import { useOwnDisplayName } from "@/services/invitations";
import { INVITATIONS_PATH } from "@/lib/auth/paths";
import { PendingInvitationsBanner } from "../pending-invitations-banner";
import { FamilyMembershipStatus } from "../family-membership-status";
import { MembershipForm, NameField } from "../membership-form";
import { PersonalCodeCard } from "../personal-code-card";
import { PageHeading } from "../presentation";

export default function Welcome() {
  const membership = useActiveFamily();
  const ownName = useOwnDisplayName();
  const family = membership.data;
  const membershipLoaded = membership.isSuccess && !membership.isFetching;
  // Once the welcome is on screen it stays until the new family opens, so the
  // form is still there to finish the hand-off when the family appears.
  const [welcome, setWelcome] = useState(false);
  if (!welcome && membershipLoaded && family === null) setWelcome(true);

  if (!welcome) {
    if (membershipLoaded && family) return <Redirect href="/app" />;
    return <FamilyMembershipStatus membership={membership} />;
  }

  const knownName = ownName.data?.trim() ?? "";

  return (
    <>
      <PageHeading title="Welcome to Pool">
        Start with your family: the adults and children in your household.
      </PageHeading>
      {membership.isError && <FamilyMembershipStatus membership={membership} />}
      <PendingInvitationsBanner />
      <UI.Section style={{ maxWidth: styles.form.maxWidth, width: "100%" }}>
        {ownName.isPending ? (
          <UI.Loading />
        ) : (
          <MembershipForm
            command="create-family"
            fields={knownName ? { display_name: knownName } : undefined}
            label="Create family"
            creates
            disabled={membership.isFetching || Boolean(family)}
          >
            {!knownName && <NameField label="Your name" name="display_name" />}
            <NameField placeholder="The Riveras" />
          </MembershipForm>
        )}
      </UI.Section>
      {family ? (
        <Link href={familyPath(family.id)}>Open My family</Link>
      ) : (
        <UI.Box style={{ gap: spacing.xs }}>
          <UI.Paragraph style={{ marginBottom: 0 }}>
            Invited to a family or a circle that already exists?
          </UI.Paragraph>
          <Link href={INVITATIONS_PATH}>
            Join with an invitation code or link
          </Link>
        </UI.Box>
      )}
      <PersonalCodeCard />
    </>
  );
}
