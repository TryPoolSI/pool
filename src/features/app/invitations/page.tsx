import { useActiveFamily } from "@/services/active-family";
import { PageHeading } from "../presentation";
import { FamilyMembershipStatus } from "../family-membership-status";
import { PersonalCodeCard } from "../personal-code-card";
import { AcceptInvitation, PendingAccountInvitations } from "./accept-form";

export default function InvitationsPage() {
  const membership = useActiveFamily();
  const ready = membership.isSuccess && !membership.isFetching;
  return (
    <>
      <PageHeading title="Accept an invitation" />
      {membership.isError && <FamilyMembershipStatus membership={membership} />}
      <PendingAccountInvitations
        family={membership.data}
        membershipReady={ready}
      />
      <AcceptInvitation family={membership.data} membershipReady={ready} />
      <PersonalCodeCard />
    </>
  );
}
