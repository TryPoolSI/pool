import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react-native";
import RidePlanning from "@/features/app/account/ride-planning";
import { ReuseRide } from "@/features/app/rides/new/reuse-ride";
import type { RideReuseSource } from "@/services/ride-reuse";
import type { DateProps } from "@/ui/date-control";

const mockSource = jest.fn();
const mockPreferences = jest.fn();
const mockSavePreferences = jest.fn();
const mockRideAction = jest.fn();
const mockFamily = jest.fn();
jest.mock("@/services/active-family", () => ({
  useActiveFamily: () => mockFamily(),
}));
jest.mock("@/services/ride-reuse", () => ({
  useRideReuseSource(user: string, id: string, mode: string) {
    return jest.requireActual("@tanstack/react-query").useQuery({
      queryKey: ["account", user, "ride-reuse", id, mode],
      queryFn: () => mockSource(user),
      staleTime: 0,
    });
  },
}));
jest.mock("@/services/ride-planning-preferences", () => ({
  useRidePlanningPreferences(user: string) {
    return jest.requireActual("@tanstack/react-query").useQuery({
      queryKey: ["account", user, "ride-planning-preferences"],
      queryFn: () => mockPreferences(user),
      staleTime: 0,
    });
  },
  saveRidePlanningPreferences: (...args: unknown[]) =>
    mockSavePreferences(...args),
}));
jest.mock("@/services/saved-routes", () => ({ useSavedRoutes: () => ({}) }));
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }),
}));
jest.mock("@/services/session", () => ({
  useSession: () => ({ user: { id: "adult" }, ready: true }),
}));
jest.mock("@/services/ride-actions", () => ({
  rideAction: (...args: unknown[]) => mockRideAction(...args),
}));
jest.mock("@/lib/request-id", () => ({
  newRequestId: () => "A1B2C3D4-0000-4000-8000-000000000001",
}));
jest.mock("@/ui/date-control", () => {
  const { TextInput } = jest.requireActual("react-native");
  return {
    DateControl: ({ label, value, disabled, onChange }: DateProps) => (
      <TextInput
        accessibilityLabel={label}
        value={value}
        editable={!disabled}
        onChangeText={onChange}
      />
    ),
  };
});

const sourceKey = ["account", "adult", "ride-reuse", "source", "return"];
const preferencesKey = ["account", "adult", "ride-planning-preferences"];
const defaults = { returnBuffer: 60, preselectOriginalFamilies: true };
const source: RideReuseSource = {
  familyId: "mine",
  ride: {
    id: "source",
    family_id: "mine",
    circle_id: "circle",
    status: "joined",
    direction: "outbound",
    pickup_summary: "Home",
    destination_summary: "Practice",
    starts_at: "2099-06-01T23:00:00Z",
    ends_at: "2099-06-01T23:45:00Z",
    timezone: "America/Denver",
    can_cancel: false,
    cancelled_at: "",
    revision: 1,
  },
  locations: { pickup: "Home", destination: "123 Park Road" },
  sourceChildIds: ["original"],
  participation: [
    { family_id: "mine", status: "joined" },
    { family_id: "invited", status: "invited" },
  ],
  children: [
    {
      id: "original",
      display_name: "Original child",
      seat_requirement: "standard",
    },
  ],
  circle: { id: "circle", name: "Soccer" },
  others: [
    { family_id: "invited", family_name: "Invited family" },
    { family_id: "other", family_name: "Other family" },
  ],
};
const planner = (userId = "adult") => (
  <ReuseRide key={userId} userId={userId} sourceId="source" mode="return" />
);
const checkbox = (name: string) => screen.getByRole("checkbox", { name });
const button = (name: string) =>
  screen.getByRole("button", { name, exact: true });

let client: QueryClient;
beforeEach(() => {
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  mockSource.mockReset().mockResolvedValue(source);
  mockPreferences.mockReset().mockResolvedValue(defaults);
  mockSavePreferences.mockReset();
  mockFamily.mockReset().mockReturnValue({});
  mockRideAction.mockReset().mockResolvedValue({ error: "Try again later" });
});
afterEach(() => client.clear());

test("fresh reads gate prefill and account changes clear addresses before any new read completes", async () => {
  let authorize!: (value: RideReuseSource) => void;
  let loadPreferences!: (value: typeof defaults) => void;
  mockSource.mockReturnValueOnce(
    new Promise((resolve) => {
      authorize = resolve;
    }),
  );
  mockPreferences.mockReturnValueOnce(
    new Promise((resolve) => {
      loadPreferences = resolve;
    }),
  );
  client.setQueryData(sourceKey, {
    ...source,
    locations: { pickup: "Home", destination: "Old exact address" },
  });
  client.setQueryData(preferencesKey, {
    returnBuffer: 30,
    preselectOriginalFamilies: false,
  });
  const { rerender } = await render(
    <QueryClientProvider client={client}>{planner()}</QueryClientProvider>,
  );
  expect(screen.queryByLabelText("Pickup address")).toBeNull();
  await act(async () => {
    authorize(source);
  });
  expect(screen.queryByLabelText("Pickup address")).toBeNull();
  await act(async () => {
    loadPreferences(defaults);
  });
  await waitFor(() =>
    expect(screen.getByLabelText("Pickup address")).toHaveDisplayValue(
      "123 Park Road",
    ),
  );
  expect(screen.getByLabelText("Pickup", { exact: true })).toHaveDisplayValue(
    "18:45",
  );
  expect(screen.getByLabelText("Drop-off address")).toHaveDisplayValue("");
  expect(checkbox("Invited family")).toBeChecked();
  expect(checkbox("Other family")).not.toBeChecked();

  mockSource.mockReturnValueOnce(new Promise(() => {}));
  await rerender(
    <QueryClientProvider client={client}>
      {planner("another adult")}
    </QueryClientProvider>,
  );
  expect(screen.queryByLabelText("Pickup address")).toBeNull();
  expect(screen.queryByText("Invited family")).toBeNull();
});

test("a live draft keeps edits and retries, then requires acknowledgement when a choice disappears", async () => {
  await render(
    <QueryClientProvider client={client}>{planner()}</QueryClientProvider>,
  );
  await waitFor(() => expect(checkbox("Original child")).toBeChecked());
  await fireEvent.changeText(screen.getByLabelText("From"), "Edited practice");
  // Label press and direct checkbox press drive the same controlled choice.
  await fireEvent.press(screen.getByText("Invited family", { exact: true }));
  expect(checkbox("Invited family")).not.toBeChecked();
  expect(
    screen.getByText("Only your family will be on this ride."),
  ).toBeVisible();
  await fireEvent.press(button("Create ride for my family only"));
  expect(mockRideAction).toHaveBeenLastCalledWith(
    {},
    expect.objectContaining({ pickup_summary: "Edited practice" }),
    "adult",
  );
  const savedId = mockRideAction.mock.lastCall![1].ride_id;
  await fireEvent.press(checkbox("Other family"));

  mockSource.mockRejectedValueOnce(new Error("Temporary"));
  mockPreferences.mockResolvedValue({
    returnBuffer: 120,
    preselectOriginalFamilies: false,
  });
  await act(async () => {
    await client.invalidateQueries();
  });
  await waitFor(() =>
    expect(screen.getByText(/your edits are still here/i)).toBeVisible(),
  );
  expect(screen.getByLabelText("From")).toHaveDisplayValue("Edited practice");
  expect(checkbox("Other family")).toBeChecked();

  mockSource.mockResolvedValue({
    ...source,
    ride: {
      ...source.ride,
      destination_summary: "Updated source",
      revision: 2,
    },
    children: [
      ...source.children,
      {
        id: "unrelated",
        display_name: "Another child",
        seat_requirement: "booster",
      },
    ],
    others: source.others.slice(0, 1),
  });
  await fireEvent.press(button("Try again"));
  await waitFor(() => expect(button("Review changes")).toBeVisible());
  expect(checkbox("Another child")).not.toBeChecked();
  expect(checkbox("Invited family")).not.toBeChecked();
  expect(screen.getByLabelText("Pickup", { exact: true })).toHaveDisplayValue(
    "18:45",
  );
  expect(button("Create ride for my family only")).toBeDisabled();
  await fireEvent.press(button("Review changes"));
  await fireEvent.press(button("Create ride for my family only"));
  expect(mockRideAction).toHaveBeenLastCalledWith(
    {},
    expect.objectContaining({
      ride_id: savedId,
      pickup_summary: "Edited practice",
    }),
    "adult",
  );

  mockSource.mockResolvedValue(null);
  await act(async () => {
    await client.invalidateQueries({ queryKey: sourceKey });
  });
  await waitFor(() =>
    expect(screen.getByText("Ride draft unavailable")).toBeVisible(),
  );
  expect(screen.queryByDisplayValue("Edited practice")).toBeNull();
  expect(screen.queryByLabelText("Pickup address")).toBeNull();
});

test("settings ignore stale cache and preserve choices through a failed save", async () => {
  let load!: (value: typeof defaults) => void;
  mockPreferences.mockReturnValueOnce(
    new Promise((resolve) => {
      load = resolve;
    }),
  );
  mockSavePreferences
    .mockResolvedValueOnce({ error: "Save failed" })
    .mockResolvedValueOnce({ message: "Ride planning preferences saved" });
  client.setQueryData(preferencesKey, {
    returnBuffer: 120,
    preselectOriginalFamilies: false,
  });
  await render(
    <QueryClientProvider client={client}>
      <RidePlanning />
    </QueryClientProvider>,
  );
  expect(screen.queryByRole("button", { name: "Save preferences" })).toBeNull();
  await act(async () => {
    load(defaults);
  });
  const next = () => screen.getByRole("radio", { name: "90 minutes" });
  await waitFor(() =>
    expect(screen.getByRole("radio", { name: "60 minutes" })).toBeChecked(),
  );
  await fireEvent.press(next());
  await fireEvent.press(checkbox("Preselect families from the original ride"));
  await fireEvent.press(button("Save preferences"));
  expect(screen.getByText("Save failed")).toBeVisible();
  expect(next()).toBeChecked();
  expect(
    checkbox("Preselect families from the original ride"),
  ).not.toBeChecked();
  await fireEvent.press(button("Save preferences"));
  expect(mockSavePreferences).toHaveBeenLastCalledWith("adult", {
    return_buffer: "90",
  });
  expect(screen.getByText("Ride planning preferences saved")).toBeVisible();
});

test("the child saved from this draft is selected when it arrives in the roster", async () => {
  mockRideAction.mockResolvedValue({ message: "Child added" });
  await render(
    <QueryClientProvider client={client}>{planner()}</QueryClientProvider>,
  );
  await waitFor(() => expect(checkbox("Original child")).toBeChecked());
  await fireEvent.press(checkbox("Original child"));
  await fireEvent.press(button("Add a child"));
  await fireEvent.changeText(
    screen.getByLabelText("Name", { exact: true }),
    "Just added",
  );
  await fireEvent.press(button("Add child"));
  const savedId = mockRideAction.mock.lastCall![1].child_id;
  expect(savedId).toBe("A1B2C3D4-0000-4000-8000-000000000001");
  expect(screen.queryByRole("checkbox", { name: "Just added" })).toBeNull();

  mockSource.mockResolvedValue({
    ...source,
    children: [
      ...source.children,
      {
        id: "unrelated",
        display_name: "Added elsewhere",
        seat_requirement: "standard",
      },
      {
        id: savedId.toLowerCase(),
        display_name: "Just added",
        seat_requirement: "standard",
      },
    ],
  });
  await act(async () => {
    await client.invalidateQueries({ queryKey: sourceKey });
  });
  await waitFor(() => expect(checkbox("Just added")).toBeChecked());
  expect(checkbox("Original child")).not.toBeChecked();
  expect(checkbox("Added elsewhere")).not.toBeChecked();
});

test("a preference error allows explicit defaults and a later refresh does not re-seed the draft", async () => {
  mockPreferences.mockRejectedValueOnce(new Error("Preferences unavailable"));
  await render(
    <QueryClientProvider client={client}>{planner()}</QueryClientProvider>,
  );
  await waitFor(() =>
    expect(button("Use defaults for this ride")).toBeVisible(),
  );
  expect(screen.queryByLabelText("Pickup address")).toBeNull();
  await fireEvent.press(button("Use defaults for this ride"));
  await waitFor(() => expect(checkbox("Invited family")).toBeChecked());

  const time = jest
    .spyOn(Date, "now")
    .mockReturnValue(Date.parse("2099-06-02T09:00:00Z"));
  try {
    mockPreferences.mockResolvedValue({
      returnBuffer: 120,
      preselectOriginalFamilies: false,
    });
    await act(async () => {
      await client.invalidateQueries();
    });
    expect(screen.getByLabelText("Pickup", { exact: true })).toHaveDisplayValue(
      "18:45",
    );
    expect(checkbox("Invited family")).toBeChecked();
  } finally {
    time.mockRestore();
  }
});

test("a pending create blocks repeated presses and keeps controlled labels disabled", async () => {
  let finish!: (value: { error: string }) => void;
  mockRideAction.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await render(
    <QueryClientProvider client={client}>{planner()}</QueryClientProvider>,
  );
  await waitFor(() => expect(checkbox("Invited family")).toBeChecked());
  await fireEvent.press(button("Create ride"));
  await fireEvent.press(button("Saving…"));
  expect(mockRideAction).toHaveBeenCalledTimes(1);
  expect(checkbox("Invited family")).toBeDisabled();
  await fireEvent.press(screen.getByText("Invited family", { exact: true }));
  expect(checkbox("Invited family")).toBeChecked();

  await act(async () => {
    finish({ error: "Try again later" });
  });
  await fireEvent.press(button("Create ride"));
  expect(mockRideAction).toHaveBeenCalledTimes(2);
  expect(mockRideAction.mock.calls[1][1].ride_id).toBe(
    mockRideAction.mock.calls[0][1].ride_id,
  );
});

test("a confirmed active-family change clears an open draft while the source refresh fails", async () => {
  await render(
    <QueryClientProvider client={client}>{planner()}</QueryClientProvider>,
  );
  await waitFor(() =>
    expect(screen.getByLabelText("Pickup address")).toBeVisible(),
  );
  mockFamily.mockReturnValue({
    isSuccess: true,
    isFetchedAfterMount: true,
    data: { id: "new-family" },
  });
  mockSource.mockRejectedValueOnce(new Error("Temporary"));
  await act(async () => {
    await client.invalidateQueries({ queryKey: sourceKey });
  });
  await waitFor(() =>
    expect(screen.getByText("Ride draft unavailable")).toBeVisible(),
  );
  expect(screen.queryByLabelText("Pickup address")).toBeNull();
  expect(screen.queryByRole("button", { name: "Create ride" })).toBeNull();
});
