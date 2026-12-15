import { useState } from "react";
import { View } from "react-native";
import { STOP_LIMITS } from "@/lib/ride-stops";
import { useAccountDetails } from "@/services/account-details";
import * as UI from "@/ui/elements";
import { spacing, styles } from "@/ui/styles";

const plain = { marginVertical: 0 } as const;

export function MultiStopSetupFields({
  initialPickupEnabled = false,
  initialDropoffEnabled = false,
  initialPickupLabel = "",
  initialPickupAddress = "",
  initialDropoffLabel = "",
  initialDropoffAddress = "",
  defaultStopLabel = "",
  lockEnabledPickup = false,
  lockEnabledDropoff = false,
  includePresenceMarker = false,
}: {
  initialPickupEnabled?: boolean;
  initialDropoffEnabled?: boolean;
  initialPickupLabel?: string;
  initialPickupAddress?: string;
  initialDropoffLabel?: string;
  initialDropoffAddress?: string;
  defaultStopLabel?: string;
  lockEnabledPickup?: boolean;
  lockEnabledDropoff?: boolean;
  includePresenceMarker?: boolean;
}) {
  const details = useAccountDetails();
  const homeAddress = details.data?.homeAddress?.trim() ?? "";

  const [pickupEnabled, setPickupEnabled] = useState(initialPickupEnabled);
  const [dropoffEnabled, setDropoffEnabled] = useState(initialDropoffEnabled);
  const [pickupLabel, setPickupLabel] = useState(initialPickupLabel);
  const [pickupAddress, setPickupAddress] = useState(initialPickupAddress);
  const [dropoffLabel, setDropoffLabel] = useState(initialDropoffLabel);
  const [dropoffAddress, setDropoffAddress] = useState(initialDropoffAddress);

  const pickupLockedOn = lockEnabledPickup && initialPickupEnabled;
  const dropoffLockedOn = lockEnabledDropoff && initialDropoffEnabled;

  return (
    <UI.Fieldset>
      <UI.Legend>Multi-stop pickups & drop-offs</UI.Legend>
      <UI.Paragraph style={[plain, styles.small]}>
        Optional. Let each joined family enter their own pickup or drop-off address. Only joined families and the confirmed driver see stop addresses.
      </UI.Paragraph>
      {includePresenceMarker && (
        <>
          <UI.Field type="hidden" name="stops_present" value="yes" />
          <UI.Field
            type="hidden"
            name="initial_multi_stop_pickup"
            value={initialPickupEnabled ? "yes" : "no"}
          />
          <UI.Field
            type="hidden"
            name="initial_multi_stop_dropoff"
            value={initialDropoffEnabled ? "yes" : "no"}
          />
          <UI.Field
            type="hidden"
            name="default_stop_label"
            value={defaultStopLabel}
          />
        </>
      )}

      {pickupLockedOn ? (
        <>
          <UI.Field type="hidden" name="multi_stop_pickup" value="yes" />
          <UI.Strong>Multiple pickup stops enabled</UI.Strong>
        </>
      ) : (
        <UI.Label className="checkbox-label">
          <UI.Field
            type="checkbox"
            name="multi_stop_pickup"
            value="yes"
            checked={pickupEnabled}
            onCheckedChange={setPickupEnabled}
          />
          Multiple pickup stops
        </UI.Label>
      )}

      {(pickupEnabled || pickupLockedOn) && (
        <View style={{ gap: spacing.sm, paddingLeft: spacing.sm }}>
          <UI.Label>
            Your pickup stop label (optional)
            <UI.Field
              name="pickup_stop_label"
              value={pickupLabel}
              onChange={({ target }) => setPickupLabel(target.value)}
              maxLength={STOP_LIMITS.label}
              placeholder={defaultStopLabel || "e.g. Maple St home"}
              autoComplete="off"
            />
          </UI.Label>
          <UI.Label>
            Your pickup stop address
            <UI.Field
              name="pickup_stop_address"
              value={pickupAddress}
              onChange={({ target }) => setPickupAddress(target.value)}
              maxLength={STOP_LIMITS.address}
              placeholder="123 Maple St, Denver, CO"
              autoComplete="off"
            />
          </UI.Label>
          {homeAddress ? (
            <UI.Button
              className="secondary"
              onPress={() => setPickupAddress(homeAddress)}
              style={{ alignSelf: "flex-start" }}
            >
              Use my home address for pickup
            </UI.Button>
          ) : null}
        </View>
      )}

      {dropoffLockedOn ? (
        <>
          <UI.Field type="hidden" name="multi_stop_dropoff" value="yes" />
          <UI.Strong>Multiple drop-off stops enabled</UI.Strong>
        </>
      ) : (
        <UI.Label className="checkbox-label">
          <UI.Field
            type="checkbox"
            name="multi_stop_dropoff"
            value="yes"
            checked={dropoffEnabled}
            onCheckedChange={setDropoffEnabled}
          />
          Multiple drop-off stops
        </UI.Label>
      )}

      {(dropoffEnabled || dropoffLockedOn) && (
        <View style={{ gap: spacing.sm, paddingLeft: spacing.sm }}>
          <UI.Label>
            Your drop-off stop label (optional)
            <UI.Field
              name="dropoff_stop_label"
              value={dropoffLabel}
              onChange={({ target }) => setDropoffLabel(target.value)}
              maxLength={STOP_LIMITS.label}
              placeholder={defaultStopLabel || "e.g. Elm St home"}
              autoComplete="off"
            />
          </UI.Label>
          <UI.Label>
            Your drop-off stop address
            <UI.Field
              name="dropoff_stop_address"
              value={dropoffAddress}
              onChange={({ target }) => setDropoffAddress(target.value)}
              maxLength={STOP_LIMITS.address}
              placeholder="456 Elm St, Denver, CO"
              autoComplete="off"
            />
          </UI.Label>
          {homeAddress ? (
            <UI.Button
              className="secondary"
              onPress={() => setDropoffAddress(homeAddress)}
              style={{ alignSelf: "flex-start" }}
            >
              Use my home address for drop-off
            </UI.Button>
          ) : null}
        </View>
      )}
    </UI.Fieldset>
  );
}
