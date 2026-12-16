import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { DrivingBalanceCard } from "@/features/app/driving-balance-card";
import { OpenDrivesForm, OpenDrivesSheet } from "@/features/app/open-drives-sheet";
import {
  claimOpenDrivesAction,
  loadCircleDrivingBalance,
  loadOpenDrives,
} from "@/services/driving-balance";

const mockToastShow = jest.fn();

jest.mock("@/services/session", () => ({
  useSession: () => ({ user: { id: "adult-1" }, ready: true, error: null }),
}));
jest.mock("@/ui/toast", () => ({
  useToast: () => mockToastShow,
}));
jest.mock("@/services/driving-balance", () => ({
  loadCircleDrivingBalance: jest.fn(),
  claimOpenDrivesAction: jest.fn(),
  loadOpenDrives: jest.fn(),
}));

let queryClient: QueryClient;

beforeEach(() => {
  jest.clearAllMocks();
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
});

afterEach(() => queryClient.clear());

test("DrivingBalanceCard is collapsed by default, shows neutral counts, and switches between 30 and 90 days", async () => {
  jest
    .mocked(loadCircleDrivingBalance)
    .mockImplementation(async (_circleId, days) =>
      days === 90
        ? [
            {
              family_id: "f1",
              family_name: "Alpha Family",
              completed_drives: 4,
              upcoming_uncovered_rides: 2,
              window_days: 90,
            },
            {
              family_id: "f2",
              family_name: "Beta Family",
              completed_drives: 2,
              upcoming_uncovered_rides: 2,
              window_days: 90,
            },
          ]
        : [
            {
              family_id: "f1",
              family_name: "Alpha Family",
              completed_drives: 1,
              upcoming_uncovered_rides: 2,
              window_days: 30,
            },
            {
              family_id: "f2",
              family_name: "Beta Family",
              completed_drives: 0,
              upcoming_uncovered_rides: 2,
              window_days: 30,
            },
          ],
    );

  await render(
    <QueryClientProvider client={queryClient}>
      <DrivingBalanceCard circleId="circle-1" />
    </QueryClientProvider>,
  );

  const toggle = screen.getByRole("button", {
    name: "Recent driving (last 30 days)",
  });
  expect(toggle.props.accessibilityState?.expanded).toBe(false);
  expect(loadCircleDrivingBalance).not.toHaveBeenCalled();

  await fireEvent.press(toggle);

  await waitFor(() =>
    expect(screen.getByText("2 upcoming rides need a driver")).toBeTruthy(),
  );
  expect(screen.getByText("Alpha Family")).toBeTruthy();
  expect(screen.getByText("1 drive")).toBeTruthy();
  expect(screen.getByText("Beta Family")).toBeTruthy();
  expect(screen.getByText("0 drives")).toBeTruthy();
  // Neutral view: no percentages, ranks, or trophies.
  expect(screen.queryByText(/%|#1|rank|leader|trophy/i)).toBeNull();

  await fireEvent.press(screen.getByRole("radio", { name: "90 days" }));
  await waitFor(() => expect(screen.getByText("4 drives")).toBeTruthy());
  expect(screen.getByText("2 drives")).toBeTruthy();
  expect(loadCircleDrivingBalance).toHaveBeenCalledWith("circle-1", 90);
});

test("OpenDrivesForm requires restraint confirmation and reports skipped rides inline", async () => {
  const ride1 = "11111111-1111-4111-8111-111111111111";
  const ride2 = "22222222-2222-4222-8222-222222222222";
  const carId = "33333333-3333-4333-8333-333333333333";

  jest.mocked(claimOpenDrivesAction).mockResolvedValue({
    results: [
      { ride_id: ride1, status: "claimed", reason: null, proposal_id: "p1" },
      {
        ride_id: ride2,
        status: "skipped",
        reason: "already_covered",
        proposal_id: null,
      },
    ],
  });

  await render(
    <OpenDrivesForm
      candidates={[
        {
          ride_id: ride1,
          ride_revision: 2,
          circle_id: "c1",
          pickup_summary: "Oak St",
          destination_summary: "Soccer Field",
          direction: "outbound",
          starts_at: "2028-09-01T15:00:00Z",
          ends_at: "2028-09-01T16:00:00Z",
          timezone: "UTC",
          rider_count: 2,
          booster_count: 1,
          child_seat_count: 0,
        },
        {
          ride_id: ride2,
          ride_revision: 3,
          circle_id: "c1",
          pickup_summary: "Pine St",
          destination_summary: "Swim Club",
          direction: "outbound",
          starts_at: "2028-09-02T15:00:00Z",
          ends_at: "2028-09-02T16:00:00Z",
          timezone: "UTC",
          rider_count: 2,
          booster_count: 0,
          child_seat_count: 0,
        },
      ]}
      cars={[
        { id: carId, label: "Family Van", passenger_seats: 5, version: 1 },
      ]}
    />,
  );

  // Confirm button is disabled until booster restraint checkbox is checked.
  const confirm = screen.getByRole("button", { name: "Confirm 2 drives" });
  expect(confirm).toBeDisabled();

  await fireEvent.press(
    screen.getByRole("checkbox", { name: "I have 1 booster" }),
  );
  expect(confirm).not.toBeDisabled();

  await fireEvent.press(confirm);

  await waitFor(() =>
    expect(claimOpenDrivesAction).toHaveBeenCalledWith({
      rideIds: [ride1, ride2],
      rideRevisions: [2, 3],
      vehicleId: carId,
      vehicleVersion: 1,
      restraints: true,
    }),
  );

  await waitFor(() =>
    expect(screen.getByText("You’re driving 1 ride. 1 was skipped.")).toBeTruthy(),
  );
  expect(screen.getByText(/Someone else is already driving/)).toBeTruthy();
  expect(mockToastShow).toHaveBeenCalledWith("You’re driving 1 ride");
});

test("OpenDrivesForm resets restraint confirmation when requirements or car change", async () => {
  const ride1 = "11111111-1111-4111-8111-111111111111";
  const ride2 = "22222222-2222-4222-8222-222222222222";
  const car1 = "33333333-3333-4333-8333-333333333333";
  const car2 = "44444444-4444-4444-8444-444444444444";

  const safeAreaMetrics = {
    frame: { x: 0, y: 0, width: 390, height: 844 },
    insets: { top: 0, left: 0, right: 0, bottom: 0 },
  };

  await render(
    <SafeAreaProvider initialMetrics={safeAreaMetrics}>
      <OpenDrivesForm
        candidates={[
          {
            ride_id: ride1,
            ride_revision: 1,
            circle_id: "c1",
            pickup_summary: "Oak St",
            destination_summary: "Soccer Field",
            direction: "outbound",
            starts_at: "2028-09-01T15:00:00Z",
            ends_at: "2028-09-01T16:00:00Z",
            timezone: "UTC",
            rider_count: 2,
            booster_count: 1,
            child_seat_count: 0,
          },
          {
            ride_id: ride2,
            ride_revision: 1,
            circle_id: "c1",
            pickup_summary: "Pine St",
            destination_summary: "Swim Club",
            direction: "outbound",
            starts_at: "2028-09-02T15:00:00Z",
            ends_at: "2028-09-02T16:00:00Z",
            timezone: "UTC",
            rider_count: 2,
            booster_count: 0,
            child_seat_count: 2,
          },
        ]}
        cars={[
          { id: car1, label: "Family Van", passenger_seats: 5, version: 1 },
          { id: car2, label: "Backup SUV", passenger_seats: 5, version: 1 },
        ]}
      />
    </SafeAreaProvider>,
  );

  // Deselect ride2 so only 1 booster is required, then confirm.
  const ride2Checkbox = screen.getByRole("checkbox", { name: /Pine St to Swim Club/ });
  await fireEvent.press(ride2Checkbox);
  const boosterCheckbox = screen.getByRole("checkbox", { name: "I have 1 booster" });
  await fireEvent.press(boosterCheckbox);
  expect(screen.getByRole("button", { name: "Confirm 1 drive" })).not.toBeDisabled();

  // Re-select ride2 -> requirements change to 1 booster and 2 child seats, resetting confirmation.
  await fireEvent.press(ride2Checkbox);
  const combinedCheckbox = screen.getByRole("checkbox", {
    name: "I have 1 booster and 2 child seats",
  });
  expect(combinedCheckbox.props.accessibilityState?.checked).toBe(false);
  expect(screen.getByRole("button", { name: "Confirm 2 drives" })).toBeDisabled();

  // Confirm combined requirements, then change car -> resets confirmation.
  await fireEvent.press(combinedCheckbox);
  expect(screen.getByRole("button", { name: "Confirm 2 drives" })).not.toBeDisabled();
  await fireEvent.press(screen.getByRole("button", { name: "Car" }));
  await fireEvent.press(screen.getByText("Backup SUV · 5 seats"));
  expect(
    screen.getByRole("checkbox", { name: "I have 1 booster and 2 child seats" })
      .props.accessibilityState?.checked,
  ).toBe(false);
  expect(screen.getByRole("button", { name: "Confirm 2 drives" })).toBeDisabled();
});

test("OpenDrivesForm caps initial and select-all batches at 100 rides", async () => {
  const carId = "33333333-3333-4333-8333-333333333333";
  const candidates = Array.from({ length: 105 }, (_, index) => {
    const day = String((index % 28) + 1).padStart(2, "0");
    const month = String(Math.floor(index / 28) + 1).padStart(2, "0");
    const suffix = String(index + 1).padStart(12, "0");
    return {
      ride_id: `11111111-1111-4111-8111-${suffix}`,
      ride_revision: 1,
      circle_id: "c1",
      pickup_summary: `Stop ${index + 1}`,
      destination_summary: "Field",
      direction: "outbound",
      starts_at: `2028-${month}-${day}T15:00:00Z`,
      ends_at: `2028-${month}-${day}T16:00:00Z`,
      timezone: "UTC",
      rider_count: 1,
      booster_count: 0,
      child_seat_count: 0,
    };
  });

  await render(
    <OpenDrivesForm
      candidates={candidates}
      cars={[{ id: carId, label: "Family Van", passenger_seats: 5, version: 1 }]}
    />,
  );

  expect(
    screen.getByText(
      "You can confirm up to 100 rides at a time. 100 of 105 open rides selected.",
    ),
  ).toBeTruthy();
  expect(screen.getByRole("button", { name: "Confirm 100 drives" })).toBeTruthy();

  await fireEvent.press(screen.getByRole("button", { name: "Clear selection" }));
  expect(screen.getByRole("button", { name: "Choose rides to drive" })).toBeDisabled();

  await fireEvent.press(screen.getByRole("button", { name: "Select first 100" }));
  expect(screen.getByRole("button", { name: "Confirm 100 drives" })).not.toBeDisabled();
});

test("OpenDrivesSheet keeps dialog and skipped results mounted after candidates reload empty", async () => {
  const ride1 = "11111111-1111-4111-8111-111111111111";
  const ride2 = "22222222-2222-4222-8222-222222222222";
  const carId = "33333333-3333-4333-8333-333333333333";
  const safeAreaMetrics = {
    frame: { x: 0, y: 0, width: 390, height: 844 },
    insets: { top: 0, left: 0, right: 0, bottom: 0 },
  };

  jest
    .mocked(loadOpenDrives)
    .mockResolvedValueOnce({
      candidates: [
        {
          ride_id: ride1,
          ride_revision: 1,
          circle_id: "c1",
          pickup_summary: "Oak St",
          destination_summary: "Soccer Field",
          direction: "outbound",
          starts_at: "2028-09-01T15:00:00Z",
          ends_at: "2028-09-01T16:00:00Z",
          timezone: "UTC",
          rider_count: 2,
          booster_count: 0,
          child_seat_count: 0,
        },
        {
          ride_id: ride2,
          ride_revision: 1,
          circle_id: "c1",
          pickup_summary: "Pine St",
          destination_summary: "Swim Club",
          direction: "outbound",
          starts_at: "2028-09-01T15:00:00Z",
          ends_at: "2028-09-01T16:00:00Z",
          timezone: "UTC",
          rider_count: 2,
          booster_count: 0,
          child_seat_count: 0,
        },
      ],
      cars: [{ id: carId, label: "Family Van", passenger_seats: 5, version: 1 }],
    })
    .mockResolvedValue({ candidates: [], cars: [] });

  jest.mocked(claimOpenDrivesAction).mockImplementation(async () => {
    await queryClient.invalidateQueries({ queryKey: ["account"] });
    return {
      results: [
        { ride_id: ride1, status: "claimed", reason: null, proposal_id: "p1" },
        {
          ride_id: ride2,
          status: "skipped",
          reason: "driver_unavailable",
          proposal_id: null,
        },
      ],
    };
  });

  await render(
    <SafeAreaProvider initialMetrics={safeAreaMetrics}>
      <QueryClientProvider client={queryClient}>
        <OpenDrivesSheet circleId="c1" />
      </QueryClientProvider>
    </SafeAreaProvider>,
  );

  const trigger = await screen.findByRole("button", { name: "Open drives (2)" });
  await fireEvent.press(trigger);

  await fireEvent.press(screen.getByRole("button", { name: "Confirm 2 drives" }));

  // Even after the open-drives query reloads empty, the dialog stays open
  // showing the inline skipped explanation until the user closes it.
  await waitFor(() =>
    expect(screen.getByText("You’re driving 1 ride. 1 was skipped.")).toBeTruthy(),
  );
  expect(
    screen.getByText(/Pine St to Swim Club: Overlaps another ride you’re driving/),
  ).toBeTruthy();

  await fireEvent.press(screen.getByRole("button", { name: "Close Open drives" }));
  await waitFor(() =>
    expect(screen.queryByText("You’re driving 1 ride. 1 was skipped.")).toBeNull(),
  );
});
