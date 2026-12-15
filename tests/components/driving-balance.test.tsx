import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import { DrivingBalanceCard } from "@/features/app/driving-balance-card";
import { OpenDrivesForm } from "@/features/app/open-drives-sheet";
import {
  claimOpenDrivesAction,
  loadCircleDrivingBalance,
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
