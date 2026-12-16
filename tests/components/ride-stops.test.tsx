import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { MultiStopSetupFields } from "@/features/app/ride-stop-fields";
import { RideStopsPanel } from "@/features/app/ride-stops-panel";
import type { RideStop } from "@/lib/ride-stops";
import { useAccountDetails } from "@/services/account-details";
import {
  removeRideStop,
  reorderRideStops,
  saveRideStopAction,
  suggestFastestStopOrder,
} from "@/services/ride-stops";
import { CommandForm } from "@/ui/command-form";

jest.mock("react-native-safe-area-context", () => ({
  ...jest.requireActual("react-native-safe-area-context"),
  useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }),
}));
jest.mock("@/services/account-details", () => ({
  useAccountDetails: jest.fn(),
}));
jest.mock("@/services/ride-stops", () => ({
  saveRideStopAction: jest.fn(),
  removeRideStop: jest.fn(),
  reorderRideStops: jest.fn(),
  suggestFastestStopOrder: jest.fn(),
}));

const mockedAccountDetails = useAccountDetails as jest.Mock;
const mockedReorder = reorderRideStops as jest.Mock;
const mockedRemove = removeRideStop as jest.Mock;
const mockedSuggest = suggestFastestStopOrder as jest.Mock;
const mockedSave = saveRideStopAction as jest.Mock;

const rideId = "5b32961a-5cd3-4c17-83eb-f44e017f4e7a";
const familyA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const familyB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const stop1: RideStop = {
  id: "11111111-1111-4111-8111-111111111111",
  ride_id: rideId,
  stop_order: 1,
  kind: "pickup",
  family_id: familyA,
  child_id: null,
  label: "Chen Home",
  address: "101 Maple St, Denver, CO",
};
const stop2: RideStop = {
  id: "22222222-2222-4222-8222-222222222222",
  ride_id: rideId,
  stop_order: 2,
  kind: "pickup",
  family_id: familyB,
  child_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  label: "Patel Home",
  address: "202 Oak St, Denver, CO",
};
const familyNames = new Map([
  [familyA, "The Chens"],
  [familyB, "The Patels"],
]);
const riderNames = new Map([
  ["cccccccc-cccc-4ccc-8ccc-cccccccccccc", "Maya"],
]);

beforeEach(() => {
  jest.resetAllMocks();
  mockedAccountDetails.mockReturnValue({
    data: {
      displayName: "Alex",
      phone: "",
      homeAddress: "742 Evergreen Terrace, Denver, CO",
    },
  });
  mockedReorder.mockResolvedValue({ message: "Stop order updated" });
  mockedRemove.mockResolvedValue({ message: "Stop removed" });
  mockedSave.mockResolvedValue({ message: "Pickup stop saved" });
});

test("MultiStopSetupFields enables multi-stop, prefills home address in one tap, and submits values", async () => {
  const action = jest.fn().mockResolvedValue({ message: "Saved" });
  await render(
    <CommandForm action={action} label="Create ride">
      <MultiStopSetupFields defaultStopLabel="The Chens" />
    </CommandForm>,
  );

  expect(screen.queryByLabelText("Your pickup stop address")).toBeNull();
  await fireEvent.press(screen.getByRole("checkbox", { name: "Multiple pickup stops" }));
  await fireEvent.press(
    screen.getByRole("button", { name: "Use my home address for pickup" }),
  );
  expect(screen.getByLabelText("Your pickup stop address")).toHaveDisplayValue(
    "742 Evergreen Terrace, Denver, CO",
  );
  await fireEvent.changeText(
    screen.getByLabelText("Your pickup stop label (optional)"),
    "Chen Front Gate",
  );
  await fireEvent.press(screen.getByRole("button", { name: "Create ride" }));

  expect(action).toHaveBeenCalledWith(
    expect.objectContaining({
      multi_stop_pickup: "yes",
      pickup_stop_label: "Chen Front Gate",
      pickup_stop_address: "742 Evergreen Terrace, Denver, CO",
    }),
  );
});

test("MultiStopSetupFields hides home-address prefill when no home address is saved", async () => {
  mockedAccountDetails.mockReturnValue({
    data: { displayName: "Alex", phone: "", homeAddress: "" },
  });
  await render(
    <CommandForm action={jest.fn()} label="Save">
      <MultiStopSetupFields initialPickupEnabled />
    </CommandForm>,
  );

  expect(screen.queryByRole("button", { name: /Use my home address/i })).toBeNull();
});

test("RideStopsPanel displays ordered stops and hides reorder controls for non-creator participants", async () => {
  await render(
    <RideStopsPanel
      rideId={rideId}
      stops={[stop2, stop1]}
      multiStopPickup
      multiStopDropoff={false}
      familyId={familyB}
      familyName="The Patels"
      ownRiders={[{ child_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", display_name: "Maya" }]}
      familyNames={familyNames}
      riderNames={riderNames}
      canEditOwnStops
      canReorder={false}
    />,
  );

  expect(screen.getByText("1. Chen Home")).toBeTruthy();
  expect(screen.getByText("101 Maple St, Denver, CO")).toBeTruthy();
  expect(screen.getByText("2. Patel Home")).toBeTruthy();
  expect(screen.getByText("The Patels · Maya")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Move .* up/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /Suggest fastest/i })).toBeNull();
  expect(screen.queryByRole("button", { name: "Remove Chen Home" })).toBeNull();
  expect(screen.getByRole("button", { name: "Remove Patel Home" })).toBeTruthy();
});

test("RideStopsPanel supports manual up/down reordering and explicit confirmation for fastest-order suggestions", async () => {
  mockedSuggest.mockResolvedValueOnce({
    status: "ready",
    kind: "pickup",
    suggestedStopIds: [stop2.id, stop1.id],
    alreadyOptimal: false,
    durationSeconds: 720,
  });

  await render(
    <RideStopsPanel
      rideId={rideId}
      stops={[stop1, stop2]}
      multiStopPickup
      multiStopDropoff={false}
      familyId={familyA}
      familyName="The Chens"
      familyNames={familyNames}
      riderNames={riderNames}
      canEditOwnStops
      canReorder
    />,
  );

  await fireEvent.press(screen.getByRole("button", { name: "Move Chen Home down" }));
  await waitFor(() =>
    expect(mockedReorder).toHaveBeenCalledWith(rideId, "pickup", [stop2.id, stop1.id]),
  );

  mockedReorder.mockClear();
  await fireEvent.press(
    screen.getByRole("button", { name: "Suggest fastest pickup order" }),
  );
  await waitFor(() =>
    expect(screen.getByText(/Suggested fastest order \(about 12 min\)/)).toBeTruthy(),
  );
  // Suggestion never reorders automatically before user confirmation.
  expect(mockedReorder).not.toHaveBeenCalled();

  await fireEvent.press(screen.getByRole("button", { name: "Keep current order" }));
  expect(screen.queryByText(/Suggested fastest order/)).toBeNull();
  expect(mockedReorder).not.toHaveBeenCalled();

  mockedSuggest.mockResolvedValueOnce({
    status: "ready",
    kind: "pickup",
    suggestedStopIds: [stop2.id, stop1.id],
    alreadyOptimal: false,
    durationSeconds: 600,
  });
  await fireEvent.press(
    screen.getByRole("button", { name: "Suggest fastest pickup order" }),
  );
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Apply suggested order" })).toBeTruthy(),
  );
  await fireEvent.press(screen.getByRole("button", { name: "Apply suggested order" }));
  await waitFor(() =>
    expect(mockedReorder).toHaveBeenCalledWith(rideId, "pickup", [stop2.id, stop1.id]),
  );
});

test("RideStopsPanel shows graceful fallback when Mapbox tokens are not configured", async () => {
  mockedSuggest.mockResolvedValueOnce({
    status: "not-configured",
    kind: "pickup",
  });
  await render(
    <RideStopsPanel
      rideId={rideId}
      stops={[stop1, stop2]}
      multiStopPickup
      multiStopDropoff={false}
      familyNames={familyNames}
      riderNames={riderNames}
      canEditOwnStops={false}
      canReorder
    />,
  );

  await fireEvent.press(
    screen.getByRole("button", { name: "Suggest fastest pickup order" }),
  );
  await waitFor(() =>
    expect(
      screen.getByText(/aren’t configured on this server.*Move up and Move down/i),
    ).toBeTruthy(),
  );
});
