import { QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react-native";
import type { ReactNode } from "react";
import NewRideSeries from "@/features/app/rides/series/new";
import RideSeriesDetailPage from "@/features/app/rides/series/detail";
import { queryClient } from "@/services/cache";
import type { DateProps } from "@/ui/date-control";

const mockReplace = jest.fn();
const mockRpc = jest.fn();
const mockFrom = jest.fn();
let mockParams: Record<string, string> = {};

jest.mock("expo-router", () => ({
  router: { replace: (...args: unknown[]) => mockReplace(...args), push: jest.fn() },
  useLocalSearchParams: () => mockParams,
  usePathname: () => "/app/rides/series/new",
  Link: jest.requireActual("react-native").Text,
}));
jest.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }),
}));
jest.mock("@/services/session", () => ({
  useSession: () => ({ user: { id: "adult-1" }, ready: true, error: null }),
}));
jest.mock("@/services/saved-routes", () => ({
  useSavedRoutes: () => ({ isFetchedAfterMount: false, isError: false, data: [] }),
  saveRoute: jest.fn(),
}));
jest.mock("@/services/meet-riders", () => ({
  meetOwnRiders: jest.fn(),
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

let mockIdCounter = 0;
jest.mock("@/lib/request-id", () => ({
  newRequestId: () => {
    mockIdCounter += 1;
    return `11111111-1111-4111-8111-${String(mockIdCounter).padStart(12, "0")}`;
  },
}));

jest.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: {
      getUser: async () => ({
        data: {
          user: {
            id: "adult-1",
            email: "adult@example.test",
            email_confirmed_at: "2026-10-01T00:00:00Z",
            is_anonymous: false,
          },
        },
        error: null,
      }),
      getSession: async () => ({
        data: {
          session: { user: { id: "adult-1" }, access_token: "mock-token" },
        },
      }),
    },
    from: (table: string) => mockFrom(table),
    rpc: (name: string, args?: Record<string, unknown>) => {
      const result = mockRpc(name, args);
      if (result && typeof result === "object" && "then" in result) {
        return Object.assign(result, {
          setHeader: () => ({
            abortSignal: () => result,
          }),
        });
      }
      return {
        setHeader: () => ({
          abortSignal: async () => result,
        }),
      };
    },
  }),
}));

const familyId = "22222222-2222-4222-8222-222222222222";
const circleId = "33333333-3333-4333-8333-333333333333";
const childId = "44444444-4444-4444-8444-444444444444";
const otherFamilyId = "55555555-5555-4555-8555-555555555555";
const seriesId = "66666666-6666-4666-8666-666666666666";

function provider(children: ReactNode) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  mockIdCounter = 0;
  mockParams = {};
  mockReplace.mockReset();
  mockRpc.mockReset();
  mockFrom.mockReset();
  queryClient.clear();
  queryClient.setDefaultOptions({
    queries: { retry: false, gcTime: Infinity },
    mutations: { retry: false, gcTime: Infinity },
  });
});

afterEach(() => queryClient.clear());

test("series planner previews weekly dates and switches to schedule import", async () => {
  mockFrom.mockImplementation((table: string) => {
    const dataMap: Record<string, unknown[]> = {
      families: [{ id: familyId, name: "Maple family" }],
      circles: [{ id: circleId, name: "Lincoln Soccer" }],
      circle_families: [{ family_id: familyId, circle_id: circleId }],
      children: [{ id: childId, display_name: "Mia" }],
    };
    const chain = {
      select: () => chain,
      eq: () => chain,
      order: () => Promise.resolve({ data: dataMap[table] ?? [], error: null }),
      then: (resolve: (v: unknown) => void) =>
        Promise.resolve({ data: dataMap[table] ?? [], error: null }).then(resolve),
    };
    return chain;
  });
  mockRpc.mockImplementation((name: string) => {
    if (name === "circle_roster") {
      return Promise.resolve({
        data: [
          { family_id: familyId, family_name: "Maple family" },
          { family_id: otherFamilyId, family_name: "Oak family" },
        ],
        error: null,
      });
    }
    if (name === "create_ride_series") {
      return Promise.resolve({
        data: {
          series_id: seriesId,
          ride_ids: ["77777777-7777-4777-8777-777777777777"],
          count: 1,
        },
        error: null,
      });
    }
    return Promise.resolve({ data: null, error: null });
  });

  await render(provider(<NewRideSeries />));

  expect(await screen.findByText("Plan a ride series")).toBeTruthy();
  expect(screen.getByText(/Preview \(/)).toBeTruthy();

  await fireEvent.press(
    screen.getByRole("radio", { name: "Import team schedule" }),
  );
  const importField = await screen.findByLabelText("Schedule text");
  await fireEvent.changeText(
    importField,
    "2026-10-03, 09:00, 10:00, Oak Park, Game 1\n2026-10-10, 09:00, 10:00, Oak Park, Game 2",
  );
  expect(await screen.findByText("Preview (2 rides)")).toBeTruthy();

  await fireEvent.changeText(screen.getByLabelText("From"), "Oak Corner");
  await fireEvent.changeText(screen.getByLabelText("To"), "Oak Park");
  await fireEvent.press(screen.getByRole("button", { name: "Create 2 rides" }));

  await waitFor(() =>
    expect(mockReplace).toHaveBeenCalledWith(`/app/rides/series/${seriesId}`),
  );
});

test("series detail allows batch-joining invited rides in one tap", async () => {
  mockParams = { id: seriesId };
  let status: "invited" | "joined" = "invited";
  const ride1 = "77777777-7777-4777-8777-777777777771";
  const ride2 = "77777777-7777-4777-8777-777777777772";

  mockFrom.mockImplementation(() => {
    const chain = {
      select: () => chain,
      eq: () => chain,
      order: () => chain,
      abortSignal: async () => ({
        data: [{ id: childId, display_name: "Mia" }],
        error: null,
      }),
    };
    return chain;
  });

  mockRpc.mockImplementation((name: string, args?: Record<string, unknown>) => {
    if (name === "ride_series_detail") {
      return {
        data: {
          id: seriesId,
          title: "Fall Soccer",
          source_kind: "weekly",
          circle_id: circleId,
          circle_name: "Lincoln Soccer",
          timezone: "UTC",
          created_at: "2026-10-01T12:00:00Z",
          family_id: familyId,
          is_creator: false,
          rides: [
            {
              id: ride1,
              direction: "outbound",
              pickup_summary: "Oak",
              destination_summary: "Fields",
              starts_at: "2026-10-05T16:00:00Z",
              ends_at: "2026-10-05T16:30:00Z",
              timezone: "UTC",
              revision: 1,
              cancelled_at: null,
              offer_status: status,
              started: false,
              completed: false,
              driver_name: null,
            },
            {
              id: ride2,
              direction: "outbound",
              pickup_summary: "Oak",
              destination_summary: "Fields",
              starts_at: "2026-10-12T16:00:00Z",
              ends_at: "2026-10-12T16:30:00Z",
              timezone: "UTC",
              revision: 1,
              cancelled_at: null,
              offer_status: status,
              started: false,
              completed: false,
              driver_name: null,
            },
          ],
        },
        error: null,
      };
    }
    if (name === "respond_to_series_invitations") {
      expect(args?.p_accept).toBe(true);
      expect(args?.p_child_ids).toEqual([childId]);
      status = "joined";
      return Promise.resolve({
        data: {
          series_id: seriesId,
          updated_count: 2,
          skipped_count: 0,
          ride_ids: [ride1, ride2],
        },
        error: null,
      });
    }
    throw new Error(`Unexpected RPC: ${name}`);
  });

  await render(provider(<RideSeriesDetailPage />));
  expect(await screen.findByText(/Reply to 2 invited rides/)).toBeTruthy();

  await fireEvent.press(screen.getByRole("button", { name: "Join 2 rides" }));
  expect(await screen.findByText("Joined 2 rides.")).toBeTruthy();
  await waitFor(() =>
    expect(screen.queryByText("Reply to 2 invited rides")).toBeNull(),
  );
});
