import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import * as UI from "@/ui/elements";
import { CommandForm } from "@/ui/command-form";
import Link from "@/ui/link";
import { rideTime } from "@/lib/rides";
import { createClient } from "@/lib/supabase/client";
import { newRequestId } from "@/lib/request-id";
import { useSession } from "@/services/session";
import {
  practiceCommandResult,
  type PracticeStatus,
} from "@/services/practice-handoffs";
import type { Database } from "@/lib/supabase/database.types";
import { ActionDialog } from "../presentation";
import { childRowId } from "../handoff-form";

type Candidate =
  Database["public"]["Functions"]["handoff_candidates"]["Returns"][number];
type Meeting = {
  status: PracticeStatus;
  childName: string;
  familyId: string;
  circleId: string;
  revision: number;
  destination: string;
  destinationSummary: string;
  dropoff: string;
  startsAt: string;
  zone: string;
};

function Send({ meeting, adult }: { meeting: Meeting; adult: Candidate }) {
  const [id] = useState(newRequestId);
  const {
    status,
    revision,
    childName,
    destination,
    destinationSummary,
    dropoff,
    startsAt,
    zone,
  } = meeting;
  const deadline = new Date(Date.parse(startsAt) - 15 * 60_000).toISOString();
  return (
    <>
      <UI.Paragraph>
        {adult.adult_name} · {adult.family_name}
      </UI.Paragraph>
      <UI.Paragraph>
        Meet {childName} at {destinationSummary}
        {destination && destination !== destinationSummary
          ? ` (${destination})`
          : ""}
        .
      </UI.Paragraph>
      <UI.Paragraph>
        Drop-off {rideTime(dropoff, zone)}. Reply by {rideTime(deadline, zone)}.
      </UI.Paragraph>
      <UI.Paragraph>
        This replaces the current meeting plan. Pickup must wait for{" "}
        {adult.adult_name} to say yes.
      </UI.Paragraph>
      <CommandForm
        label={`Ask ${adult.adult_name}`}
        focusTarget={childRowId(status.ride_id, status.child_id)}
        action={async () => {
          const result = await createClient().rpc("request_handoff", {
            p_request_id: id,
            p_ride_id: status.ride_id,
            p_child_id: status.child_id,
            p_enrollment_id: status.enrollment_id,
            p_revision: revision,
            p_version: status.handoff_version ?? 0,
            p_adult_id: adult.adult_id,
            p_adult_family_id: adult.adult_family_id,
          });
          return practiceCommandResult(
            result.error,
            `Asked ${adult.adult_name}`,
          );
        }}
      />
    </>
  );
}

function Choose({ meeting }: { meeting: Meeting }) {
  const { user } = useSession();
  const { status, revision, familyId, circleId, childName } = meeting;
  const [selectedId, setSelectedId] = useState<string>();
  const candidates = useQuery({
    queryKey: [
      "account",
      user?.id,
      "practice-candidates",
      status.ride_id,
      status.child_id,
      revision,
      status.handoff_version,
    ],
    queryFn: async () => {
      const result = await createClient().rpc("handoff_candidates", {
        p_ride_id: status.ride_id,
        p_child_id: status.child_id,
      });
      if (result.error) throw new Error("Pool couldn’t load trusted adults.");
      return result.data;
    },
    enabled: Boolean(user),
  });
  const adult = candidates.data?.find((item) => item.adult_id === selectedId);
  return (
    <>
      <UI.Paragraph>{`Who can meet ${childName} at practice?`}</UI.Paragraph>
      {candidates.isPending && <UI.Loading />}
      {candidates.isError && (
        <UI.Paragraph role="alert">{candidates.error.message}</UI.Paragraph>
      )}
      {candidates.data?.length === 0 && (
        <UI.Paragraph>
          No approved adults are available for this child and circle. You can
          choose a family guardian, or add an adult who has offered to help.
        </UI.Paragraph>
      )}
      {candidates.data?.map((person) => (
        <UI.Button
          key={person.adult_id}
          className={selectedId === person.adult_id ? "secondary" : "quiet"}
          aria-label={`Choose ${person.adult_name}, ${person.family_name}`}
          onPress={() => setSelectedId(person.adult_id)}
        >
          {person.adult_name} · {person.family_name}
          {selectedId === person.adult_id ? " · Selected" : ""}
        </UI.Button>
      ))}
      {adult && (
        <Send
          key={`${adult.adult_id}:${status.enrollment_id}:${status.handoff_version}:${revision}`}
          meeting={meeting}
          adult={adult}
        />
      )}
      <Link
        className="button quiet"
        href={`/app/families/${familyId}/handoffs?child=${status.child_id}&circle=${circleId}&ride=${status.ride_id}`}
      >
        Manage trusted adults
      </Link>
    </>
  );
}

export function AskPracticeAdult({ meeting }: { meeting: Meeting }) {
  return (
    <ActionDialog title="Ask someone from my circle" tone="quiet" resetOnOpen>
      <Choose meeting={meeting} />
    </ActionDialog>
  );
}
