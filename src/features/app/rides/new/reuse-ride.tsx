import { useState } from "react";
import { newRequestId } from "@/lib/request-id";
import {
  defaultRidePlanningPreferences,
  isReuseDateEligible,
  reuseChildren,
  reuseInvitations,
  reuseLocations,
  reuseTimes,
  type RidePlanningPreferences,
} from "@/lib/ride-reuse";
import { rideReuseLabels, type RideReuseMode } from "@/lib/ride-reuse-path";
import { deviceTimezone, rideDay } from "@/lib/rides";
import { useActiveFamily } from "@/services/active-family";
import { useRidePlanningPreferences } from "@/services/ride-planning-preferences";
import {
  useRideReuseSource,
  type RideReuseSource,
} from "@/services/ride-reuse";
import * as UI from "@/ui/elements";
import Link from "@/ui/link";
import { styles } from "@/ui/styles";
import { PageHeading } from "../../presentation";
import {
  AddChildSheet,
  ChildChoices,
  RideForm,
  WhenFields,
} from "../../ride-form";
import { RideRouteFields } from "./ride-route-fields";

export function RideReuseUnavailable() {
  return (
    <UI.Box className="ride-plan">
      <PageHeading title="Ride draft unavailable" />
      <UI.Paragraph>
        This ride can’t be reused. The link may be out of date or your family’s
        access may have changed.
      </UI.Paragraph>
      <UI.Box style={styles.actionRow}>
        <Link className="text-link" href="/app/schedule">
          Go to Schedule
        </Link>
        <Link className="text-link" href="/app/rides/new">
          Plan a new ride
        </Link>
      </UI.Box>
    </UI.Box>
  );
}

export function ReuseRide({
  userId,
  sourceId,
  mode,
}: {
  userId: string;
  sourceId: string;
  mode: RideReuseMode;
}) {
  const source = useRideReuseSource(userId, sourceId, mode);
  const preferences = useRidePlanningPreferences(userId);
  const membership = useActiveFamily();
  const [useDefaults, setUseDefaults] = useState(false);
  const [opening, setOpening] = useState<
    | {
        familyId: string;
        preferences: RidePlanningPreferences;
      }
    | "unavailable"
    | null
  >(null);
  const current = source.isFetchedAfterMount ? source.data : undefined;
  const choices = useDefaults
    ? defaultRidePlanningPreferences
    : preferences.isSuccess && preferences.isFetchedAfterMount
      ? preferences.data
      : undefined;

  if (opening === "unavailable") return <RideReuseUnavailable />;
  const familyChanged =
    opening &&
    membership.isSuccess &&
    membership.isFetchedAfterMount &&
    membership.data?.id !== opening.familyId;
  const sourceUnavailable =
    current === null ||
    (current &&
      (opening
        ? current.familyId !== opening.familyId
        : !isReuseDateEligible(mode, current.ride)));
  if (familyChanged || sourceUnavailable) {
    // Once access has been lost, discard the draft even if access returns
    // while this screen is still open.
    setOpening("unavailable");
    return <RideReuseUnavailable />;
  }
  if (!opening && current && source.isSuccess && choices)
    setOpening({ familyId: current.familyId, preferences: choices });

  if (opening && current) {
    return (
      <UI.Box className="ride-plan">
        {source.isError && (
          <UI.Box>
            <UI.Paragraph role="alert">
              Pool couldn’t refresh the ride. Your edits are still here, and the
              rider and family lists may be out of date.
            </UI.Paragraph>
            <UI.Button
              className="secondary"
              onPress={() => void source.refetch()}
            >
              Try again
            </UI.Button>
          </UI.Box>
        )}
        <ReusePlanner
          userId={userId}
          mode={mode}
          source={current}
          preferences={opening.preferences}
        />
      </UI.Box>
    );
  }

  return (
    <UI.Box className="ride-plan">
      <PageHeading title={rideReuseLabels[mode]} />
      {source.isError ? (
        <>
          <UI.Paragraph role="alert">
            Pool couldn’t load the original ride. Check your connection and try
            again.
          </UI.Paragraph>
          <UI.Button
            className="secondary"
            onPress={() => void source.refetch()}
          >
            Try again
          </UI.Button>
        </>
      ) : preferences.isError && !useDefaults ? (
        <>
          <UI.Paragraph role="alert">
            Pool couldn’t load your ride planning preferences.
          </UI.Paragraph>
          <UI.Box style={styles.actionRow}>
            <UI.Button
              className="secondary"
              onPress={() => void preferences.refetch()}
            >
              Try again
            </UI.Button>
            <UI.Button
              className="secondary"
              onPress={() => setUseDefaults(true)}
            >
              Use defaults for this ride
            </UI.Button>
          </UI.Box>
        </>
      ) : (
        <UI.Loading>Loading your ride draft…</UI.Loading>
      )}
      <Link className="text-link" href="/app/schedule">
        Go to Schedule
      </Link>
    </UI.Box>
  );
}

function updateChoice(current: string[], id: string, checked: boolean) {
  if (current.includes(id) === checked) return current;
  return checked ? [...current, id] : current.filter((item) => item !== id);
}

function ReusePlanner({
  userId,
  mode,
  source,
  preferences,
}: {
  userId: string;
  mode: RideReuseMode;
  source: RideReuseSource;
  preferences: RidePlanningPreferences;
}) {
  const [draft] = useState(() => {
    const { ride, locations, circle } = source;
    const times = reuseTimes(mode, ride, preferences.returnBuffer);
    return {
      rideId: newRequestId(),
      circle,
      timezone: ride.timezone,
      direction: mode === "return" ? "return" : ride.direction,
      originalDay: rideDay(ride.starts_at, ride.timezone),
      locations: reuseLocations(mode, { ...ride, ...locations }),
      times,
      passedSuggestion:
        times.suggestedPickup !== undefined &&
        times.suggestedPickup <= Date.now(),
    };
  });
  const currentChildren = new Set(source.children.map(({ id }) => id));
  const currentFamilies = new Set(
    source.others.map(({ family_id }) => family_id),
  );
  const [childIds, setChildIds] = useState(() =>
    reuseChildren(source.sourceChildIds, [...currentChildren]),
  );
  const [familyIds, setFamilyIds] = useState(() =>
    reuseInvitations(
      source.participation,
      [...currentFamilies],
      preferences.preselectOriginalFamilies,
    ),
  );
  const [addedChildren, setAddedChildren] = useState<string[]>([]);
  const [reviewRequired, setReviewRequired] = useState(false);

  const availableChildren = childIds.filter((id) => currentChildren.has(id));
  const availableFamilies = familyIds.filter((id) => currentFamilies.has(id));
  const justAdded = addedChildren.filter((id) => currentChildren.has(id));
  if (
    availableChildren.length !== childIds.length ||
    availableFamilies.length !== familyIds.length
  )
    setReviewRequired(true);
  if (availableChildren.length !== childIds.length || justAdded.length) {
    setChildIds([...new Set([...availableChildren, ...justAdded])]);
    setAddedChildren(addedChildren.filter((id) => !currentChildren.has(id)));
  }
  if (availableFamilies.length !== familyIds.length)
    setFamilyIds(availableFamilies);

  const inviteCount = familyIds.length;
  const solo = inviteCount === 0 && source.others.length > 0;
  return (
    <>
      <PageHeading title={rideReuseLabels[mode]}>
        {draft.circle.name} · From {draft.originalDay}
      </PageHeading>
      <UI.Paragraph>
        This is a new ride. Each family chooses who’s riding, and someone needs
        to agree to drive.
      </UI.Paragraph>
      <RideForm
        command="createRide"
        fields={{
          ride_id: draft.rideId,
          family_id: source.familyId,
          circle_id: draft.circle.id,
          timezone: draft.timezone,
          direction: draft.direction,
        }}
        label={solo ? "Create ride for my family only" : "Create ride"}
        reuseUserId={userId}
        reviewRequired={reviewRequired}
      >
        <UI.Box className="form-section">
          <UI.Heading2>When</UI.Heading2>
          {draft.timezone !== deviceTimezone() && (
            <UI.Paragraph>
              Times are in the original ride’s time zone.
            </UI.Paragraph>
          )}
          {draft.passedSuggestion && (
            <UI.Paragraph>
              The suggested pickup has passed. Choose a later pickup.
            </UI.Paragraph>
          )}
          <WhenFields
            initialDate={draft.times.pickup.date}
            initialTimes={draft.times}
            timezone={draft.timezone}
            repeatedHour
          />
        </UI.Box>
        <RideRouteFields
          familyId={source.familyId}
          initial={draft.locations}
          direction={draft.direction}
        />
        <UI.Box className="form-section">
          <UI.Heading2>Who’s riding</UI.Heading2>
          <ChildChoices
            selected={childIds}
            onSelectedChange={(id, checked) => {
              setChildIds((current) => updateChoice(current, id, checked));
            }}
          >
            {source.children}
          </ChildChoices>
          <AddChildSheet
            familyId={source.familyId}
            onSaved={(id) => {
              setAddedChildren((pending) => [...pending, id]);
            }}
          />
          {source.others.length > 0 && (
            <UI.Fieldset>
              <UI.Legend>Invite from {draft.circle.name}</UI.Legend>
              {source.others.map(({ family_id: id, family_name }) => (
                <UI.Label className="checkbox-label" key={id}>
                  <UI.Field
                    type="checkbox"
                    name="invited_family_ids"
                    value={id}
                    checked={familyIds.includes(id)}
                    onCheckedChange={(checked) =>
                      setFamilyIds((current) =>
                        updateChoice(current, id, checked),
                      )
                    }
                  />
                  {family_name}
                </UI.Label>
              ))}
            </UI.Fieldset>
          )}
        </UI.Box>
        {reviewRequired && (
          <UI.Box>
            <UI.Paragraph role="alert">
              Some selected children or families are no longer available. Check
              who’s riding and who’s invited before creating this ride.
            </UI.Paragraph>
            <UI.Button
              className="secondary"
              onPress={() => setReviewRequired(false)}
            >
              Review changes
            </UI.Button>
          </UI.Box>
        )}
        <UI.Paragraph
          role="status"
          aria-live="polite"
          style={{ marginVertical: 0 }}
        >
          {inviteCount === 0
            ? "Only your family will be on this ride."
            : inviteCount === 1
              ? "1 family will be invited."
              : `${inviteCount} families will be invited.`}
        </UI.Paragraph>
      </RideForm>
      <Link className="text-link" href={`/app/rides/${source.ride.id}`}>
        Back to original ride
      </Link>
    </>
  );
}
