import { QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react-native";
import type { ReactNode } from "react";
import {
  RideCheckinBanner,
  RideCheckinsPanel,
} from "@/features/app/ride-checkins-card";
import { queryClient } from "@/services/cache";

const rideId = "11111111-1111-1111-1111-111111111111";
const driverId = "22222222-2222-2222-2222-222222222222";
const parentId = "33333333-3333-3333-3333-333333333333";

const mockRpc = jest.fn();

jest.mock("@/services/session", () => ({
  useSession: () => ({ user: { id: parentId }, ready: true, error: null }),
}));
jest.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: {
      getSession: async () => ({
        data: {
          session: { user: { id: parentId }, access_token: "mock-token" },
        },
      }),
    },
    rpc: (name: string, args: unknown) => ({
      setHeader: () => ({
        abortSignal: () => mockRpc(name, args),
        then: (
          onFulfilled: (v: unknown) => unknown,
          onRejected?: (e: unknown) => unknown,
        ) => Promise.resolve(mockRpc(name, args)).then(onFulfilled, onRejected),
      }),
    }),
  }),
}));

function wrap(node: ReactNode) {
  return <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>;
}

const firstCheckin = {
  id: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
  ride_id: rideId,
  author_id: driverId,
  author_name: "Alex Driver",
  author_role: "driver",
  preset: "running_5_late",
  note: "Traffic on Main St",
  created_at: "2026-12-14T15:05:00Z",
  is_you: false,
};

const secondCheckin = {
  id: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb",
  ride_id: rideId,
  author_id: parentId,
  author_name: "Sam Parent",
  author_role: "guardian",
  preset: "arrived_pickup",
  note: "Waiting by the north gate",
  created_at: "2026-12-14T15:08:00Z",
  is_you: true,
};

beforeEach(() => {
  jest.resetAllMocks();
  queryClient.clear();
  queryClient.setDefaultOptions({
    queries: { retry: false, gcTime: Infinity },
    mutations: { retry: false, gcTime: Infinity },
  });
});

afterEach(() => {
  queryClient.clear();
});

test("renders latest check-in banner and chronological timeline", async () => {
  mockRpc.mockResolvedValue({
    data: {
      ride_id: rideId,
      locked: false,
      lock_reason: null,
      can_post: true,
      latest: secondCheckin,
      items: [firstCheckin, secondCheckin],
    },
    error: null,
  });

  await render(
    wrap(
      <>
        <RideCheckinBanner rideId={rideId} timezone="UTC" enabled />
        <RideCheckinsPanel rideId={rideId} timezone="UTC" enabled />
      </>,
    ),
  );

  const banner = await screen.findByLabelText("Latest check-in");
  expect(
    within(banner).getByText("Latest check-in: Arrived at pickup"),
  ).toBeTruthy();
  expect(within(banner).getByText("Waiting by the north gate")).toBeTruthy();

  const timeline = screen.getByLabelText("Check-in timeline");
  const textNodes = within(timeline).getAllByText(
    /Running 5 min late|Arrived at pickup/,
  );
  expect(textNodes.map((n) => n.props.children)).toEqual([
    "Running 5 min late",
    "Arrived at pickup",
  ]);
});

test("posts a one-tap preset and a custom status note", async () => {
  const items = [firstCheckin];
  mockRpc.mockImplementation(async (name: string, args: Record<string, unknown>) => {
    if (name === "ride_checkins") {
      return {
        data: {
          ride_id: rideId,
          locked: false,
          lock_reason: null,
          can_post: true,
          latest: items.at(-1) ?? null,
          items: [...items],
        },
        error: null,
      };
    }
    if (name === "post_ride_checkin") {
      const created = {
        id: `cccccccc-cccc-cccc-cccc-${String(items.length + 1).padStart(12, "0")}`,
        ride_id: rideId,
        author_id: parentId,
        author_name: "Sam Parent",
        author_role: "guardian",
        preset: args.p_preset,
        note: args.p_note ?? null,
        created_at: "2026-12-14T15:12:00Z",
        is_you: true,
      };
      items.push(created);
      return { data: created, error: null };
    }
    return { data: null, error: null };
  });

  await render(wrap(<RideCheckinsPanel rideId={rideId} timezone="UTC" enabled />));

  const presetButton = await screen.findByRole("button", {
    name: "Arrived at pickup",
  });
  await fireEvent.press(presetButton);

  await waitFor(() =>
    expect(mockRpc).toHaveBeenCalledWith("post_ride_checkin", {
      p_ride_id: rideId,
      p_preset: "arrived_pickup",
    }),
  );

  const noteInput = screen.getByLabelText("Short status note (optional)");
  await fireEvent.changeText(noteInput, "Kids have their backpacks");
  expect(screen.getByText("25/160 characters")).toBeTruthy();

  await fireEvent.press(
    screen.getByRole("button", { name: "Post status note" }),
  );

  await waitFor(() =>
    expect(mockRpc).toHaveBeenCalledWith("post_ride_checkin", {
      p_ride_id: rideId,
      p_preset: "custom_note",
      p_note: "Kids have their backpacks",
    }),
  );
});

test("hides composer and shows lock status when ride is completed", async () => {
  mockRpc.mockResolvedValue({
    data: {
      ride_id: rideId,
      locked: true,
      lock_reason: "completed",
      can_post: false,
      latest: firstCheckin,
      items: [firstCheckin],
    },
    error: null,
  });

  await render(wrap(<RideCheckinsPanel rideId={rideId} timezone="UTC" enabled />));

  expect(
    await screen.findByText(
      "Check-ins are locked because this ride is complete.",
    ),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Running 5 min late" })).toBeNull();
  expect(screen.queryByLabelText("Short status note (optional)")).toBeNull();
  expect(screen.getByText("Traffic on Main St")).toBeTruthy();
});

test("surfaces an accessible alert when rate limited", async () => {
  mockRpc.mockImplementation(async (name: string) => {
    if (name === "ride_checkins") {
      return {
        data: {
          ride_id: rideId,
          locked: false,
          lock_reason: null,
          can_post: true,
          latest: null,
          items: [],
        },
        error: null,
      };
    }
    return {
      data: null,
      error: { code: "PT429", message: "rate_limited" },
    };
  });

  await render(wrap(<RideCheckinsPanel rideId={rideId} timezone="UTC" enabled />));

  await fireEvent.press(
    await screen.findByRole("button", { name: "Running 10 min late" }),
  );

  expect(
    await screen.findByText(/posted several check-ins just now/i),
  ).toBeTruthy();
});
