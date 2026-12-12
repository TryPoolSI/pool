import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { newRequestId } from "@/lib/request-id";
import { createClient } from "@/lib/supabase/client";
import type { Database } from "@/lib/supabase/database.types";
import { useSession } from "@/services/session";
import * as UI from "@/ui/elements";
import { styles } from "@/ui/styles";
import { AddVehicleForm, DriverForm } from "./driver-form";
import type { OfferCar } from "./home-driver-offer";

export type DriverOption =
  Database["public"]["Functions"]["driver_options"]["Returns"][number];
const plain = { marginVertical: 0 } as const;
const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;
const optionKey = (option: DriverOption) =>
  [option.driver_id, option.driver_family_id, option.vehicle_id].join("|");
type DriverSelection =
  | { status: "uninitialized" }
  | { status: "selected"; key: string }
  | { status: "lost" };

// "Ask Alex to drive": one choice of person and car, one button. The same form
// asks for a first driver and asks someone to take over from the current one.
export function AskDriverForm(props: {
  command: "proposeDriver" | "requestReplacement";
  fields: Record<string, string>;
  options: DriverOption[];
  // What happens next, in one sentence, given the chosen driver's first name.
  outcome: (name: string) => string;
}) {
  // Each request gets its own id, so the sheet can be used again.
  const [attempt, setAttempt] = useState(0);
  return (
    <AskDriverFields
      key={attempt}
      {...props}
      onSent={() => setAttempt((count) => count + 1)}
    />
  );
}

function AskDriverFields({
  command,
  fields,
  options,
  outcome,
  onSent,
}: Parameters<typeof AskDriverForm>[0] & { onSent: () => void }) {
  const [requestId] = useState(newRequestId);
  const [selection, setSelection] = useState<DriverSelection>({
    status: "uninitialized",
  });
  const [hasShownPicker, setHasShownPicker] = useState(false);
  const chosen =
    selection.status === "uninitialized"
      ? options[0]
      : selection.status === "selected"
        ? options.find((option) => optionKey(option) === selection.key)
        : undefined;
  // Adopt the first available default once. Losing it requires a new choice,
  // even if the same car becomes available again.
  if (selection.status === "uninitialized" && chosen)
    setSelection({ status: "selected", key: optionKey(chosen) });
  if (selection.status === "selected" && !chosen)
    setSelection({ status: "lost" });

  const showPicker =
    options.length > 0 && (options.length > 1 || !chosen || hasShownPicker);
  if (showPicker && !hasShownPicker) setHasShownPicker(true);
  const name = chosen ? firstName(chosen.display_name) : "";
  return (
    <DriverForm
      command={command}
      fields={{
        ...fields,
        proposal_id: requestId,
        ...(chosen && {
          driver_vehicle: `${optionKey(chosen)}|${chosen.vehicle_version}`,
        }),
      }}
      label={chosen ? `Ask ${name} to drive` : "Ask to drive"}
      submitState={chosen ? undefined : showPicker ? "disabled" : "hidden"}
      after="close"
      onResult={(result) => {
        if (!result.error) onSent();
      }}
    >
      {showPicker ? (
        <UI.Label>
          Driver and car
          <UI.Select
            name="driver_choice"
            value={chosen ? optionKey(chosen) : ""}
            onChange={({ target }) => {
              if (target.value)
                setSelection({ status: "selected", key: target.value });
            }}
          >
            {!chosen && (
              <UI.Option value="" disabled>
                Choose a driver and car
              </UI.Option>
            )}
            {options.map((option) => (
              <UI.Option key={optionKey(option)} value={optionKey(option)}>
                {`${option.display_name} · ${option.vehicle_label} · ${option.passenger_seats} seats`}
              </UI.Option>
            ))}
          </UI.Select>
        </UI.Label>
      ) : chosen ? (
        <UI.Paragraph style={plain}>
          {`${chosen.display_name} would drive the ${chosen.vehicle_label}.`}
        </UI.Paragraph>
      ) : (
        <UI.Paragraph style={plain}>
          Nobody else in this circle has a car with a seat for every rider yet.
        </UI.Paragraph>
      )}
      {chosen ? (
        <UI.Paragraph style={[plain, styles.small]}>{outcome(name)}</UI.Paragraph>
      ) : showPicker ? (
        <UI.Paragraph aria-live="polite" style={[plain, styles.small]}>
          That driver and car are no longer available. Choose a driver and car
          to continue.
        </UI.Paragraph>
      ) : null}
    </DriverForm>
  );
}

// The driver switches to another of their own cars. Their yes goes with the
// request, so the switch is done in one step and the families are told.
export function RideVehicleChange({
  rideId,
  proposalId,
  revision,
  riderCount,
  proposedVehicleId,
  assignedVehicleId,
  needs = [],
  first = false,
}: {
  rideId: string;
  proposalId: string;
  revision: number;
  riderCount: number;
  proposedVehicleId: string;
  assignedVehicleId?: string;
  // Boosters and child seats these riders need, in words.
  needs?: string[];
  // The person was asked to drive and has not said yes: choosing a car is
  // their yes.
  first?: boolean;
}) {
  const { user } = useSession();
  const [selection, setSelection] = useState("");
  const [adding, setAdding] = useState(false);
  const [tooSmall, setTooSmall] = useState(false);
  const vehicles = useQuery({
    queryKey: ["account", user?.id, "active-driver-vehicles"],
    enabled: Boolean(user),
    queryFn: async ({ signal }) => {
      const { data, error } = await createClient()
        .from("vehicles")
        .select("id,label,passenger_seats,version")
        .eq("driver_id", user!.id)
        .is("retired_at", null)
        .order("label")
        .abortSignal(signal);
      if (error) throw new Error("Pool couldn’t load your cars.");
      return data;
    },
  });
  if (vehicles.isPending) return <UI.Loading />;
  const loadError = vehicles.isError && (
    <>
      <UI.Paragraph role="alert">
        Pool couldn’t load your cars. Check your connection and try again.
      </UI.Paragraph>
      <UI.Button onPress={() => void vehicles.refetch()}>Try again</UI.Button>
    </>
  );
  if (vehicles.isLoadingError) return loadError;
  const eligible = vehicles.data.filter(
    (vehicle) =>
      vehicle.passenger_seats >= riderCount &&
      vehicle.id !== proposedVehicleId &&
      vehicle.id !== assignedVehicleId,
  );
  const chosen =
    eligible.find((vehicle) => vehicle.id === selection) ?? eligible[0];

  return (
    <>
      {loadError}
      {chosen ? (
        <>
          {eligible.length > 1 && (
            <UI.Label>
              Car
              <UI.Select
                name="car_choice"
                value={chosen.id}
                onChange={(event) => setSelection(event.target.value)}
              >
                {eligible.map((vehicle) => (
                  <UI.Option key={vehicle.id} value={vehicle.id}>
                    {`${vehicle.label} · ${vehicle.passenger_seats} seats`}
                  </UI.Option>
                ))}
              </UI.Select>
            </UI.Label>
          )}
          <VehicleChangeSubmit
            key={[
              rideId,
              proposalId,
              revision,
              chosen.id,
              chosen.version,
              chosen.passenger_seats,
              riderCount,
              ...needs,
              first,
            ].join("|")}
            rideId={rideId}
            proposalId={proposalId}
            revision={revision}
            car={chosen}
            needs={needs}
            first={first}
          />
        </>
      ) : (
        <UI.Paragraph style={plain}>
          {tooSmall
            ? "That car doesn’t have a seat for every rider. Add a bigger one to switch."
            : "You don’t have another car with a seat for every rider. Add one to switch."}
        </UI.Paragraph>
      )}
      {adding ? (
        <>
          <AddVehicleForm
            after="inline"
            onVehicleSaved={({ id, passengerSeats }) => {
              setAdding(false);
              setTooSmall(passengerSeats < riderCount);
              if (passengerSeats >= riderCount) setSelection(id);
            }}
          />
          <UI.Button className="quiet" onPress={() => setAdding(false)}>
            Never mind
          </UI.Button>
        </>
      ) : (
        <UI.Button className="quiet" onPress={() => setAdding(true)}>
          Add another car
        </UI.Button>
      )}
    </>
  );
}

function VehicleChangeSubmit({
  rideId,
  proposalId,
  revision,
  car,
  needs,
  first,
}: {
  rideId: string;
  proposalId: string;
  revision: number;
  car: OfferCar;
  needs: string[];
  first: boolean;
}) {
  const [requestId] = useState(newRequestId);
  return (
    <DriverForm
      command="requestRideVehicleChange"
      fields={{
        request_id: requestId,
        ride_id: rideId,
        proposal_id: proposalId,
        revision: String(revision),
        vehicle_selection: `${car.id}|${car.version}|${car.passenger_seats}`,
        // With no boosters or child seats needed there is nothing to confirm.
        ...(needs.length ? {} : { restraints: "yes" }),
        ...(first ? { first: "yes" } : {}),
      }}
      label={`Use the ${car.label}`}
      after="close"
    >
      {needs.length > 0 && (
        <UI.Label className="checkbox-label">
          <UI.Field type="checkbox" name="restraints" value="yes" required />
          {`I have ${needs.join(" and ")} in this car`}
        </UI.Label>
      )}
      <UI.Paragraph style={[plain, styles.small]}>
        {first
          ? "You’re the driver as soon as you tap. The families on this ride are told."
          : "The families on this ride will see the new car."}
      </UI.Paragraph>
    </DriverForm>
  );
}
