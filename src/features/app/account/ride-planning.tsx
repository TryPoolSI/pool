import { useState } from "react";
import { returnBuffers, type RidePlanningPreferences } from "@/lib/ride-reuse";
import {
  saveRidePlanningPreferences,
  useRidePlanningPreferences,
} from "@/services/ride-planning-preferences";
import { useSession } from "@/services/session";
import { CommandForm } from "@/ui/command-form";
import * as UI from "@/ui/elements";
import { PageHeading } from "../presentation";

export default function RidePlanning() {
  const { user } = useSession();
  return user && <RidePlanningSettings key={user.id} userId={user.id} />;
}

function RidePlanningSettings({ userId }: { userId: string }) {
  const preferences = useRidePlanningPreferences(userId);
  const [initial, setInitial] = useState<RidePlanningPreferences>();
  if (!initial && preferences.isSuccess && preferences.isFetchedAfterMount)
    setInitial(preferences.data);

  return (
    <>
      <PageHeading title="Ride planning" />
      <UI.Paragraph>
        These preferences apply when you start a new draft from an existing
        ride.
      </UI.Paragraph>
      {preferences.isError && (
        <UI.Box>
          <UI.Paragraph role="alert">
            Pool couldn’t load your ride planning preferences.
          </UI.Paragraph>
          <UI.Button
            className="secondary"
            onPress={() => void preferences.refetch()}
          >
            Try again
          </UI.Button>
        </UI.Box>
      )}
      {initial ? (
        <CommandForm
          action={(values) => saveRidePlanningPreferences(userId, values)}
          label="Save preferences"
          after="inline"
        >
          <UI.Label>
            Time between drop-off and return pickup
            <UI.Choice
              name="return_buffer"
              defaultValue={String(initial.returnBuffer)}
              options={returnBuffers.map((minutes) => ({
                value: String(minutes),
                label: `${minutes} minutes`,
              }))}
            />
          </UI.Label>
          <UI.Label className="checkbox-label">
            <UI.Field
              type="checkbox"
              name="preselect_original_families"
              defaultChecked={initial.preselectOriginalFamilies}
            />
            Preselect families from the original ride
          </UI.Label>
          <UI.Paragraph>
            This includes families who joined or were invited to the original
            ride. You can change the invitations before creating each ride.
          </UI.Paragraph>
        </CommandForm>
      ) : (
        !preferences.isError && (
          <UI.Loading>Loading your ride planning preferences…</UI.Loading>
        )
      )}
    </>
  );
}
