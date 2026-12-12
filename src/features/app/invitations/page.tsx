import { useLocalSearchParams } from "expo-router";
import { useActiveFamily } from "@/services/active-family";
import { PageHeading } from "../presentation";
import { FamilyMembershipStatus } from "../family-membership-status";
import { PersonalCodeCard } from "../personal-code-card";
import { AcceptInvitation, PendingAccountInvitations } from "./accept-form";

export default function InvitationsPage() {
  const membership = useActiveFamily();
  const { invitation } = useLocalSearchParams<{ invitation?: string }>();
  const target = typeof invitation === "string" && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(invitation)
    ? invitation : undefined;
  const ready = membership.isSuccess && !membership.isFetching;
  return (
    <>
      <PageHeading title="Accept an invitation" />
      {membership.isError && <FamilyMembershipStatus membership={membership} />}
      <PendingAccountInvitations
        target={target}
        family={membership.data}
        membershipReady={ready}
      />
      <AcceptInvitation family={membership.data} membershipReady={ready} />
      <PersonalCodeCard />
    </>
  );
}
