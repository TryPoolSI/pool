import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createClient as createSupabaseClient } from "@supabase/supabase-js";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react-native";
import { HandoffPanel } from "@/features/app/handoff-panel";
import Driving from "@/features/app/driving/page";
import RideDetail from "@/features/app/rides/[id]/page";
import { createClient } from "@/lib/supabase/client";
import type { Database } from "@/lib/supabase/database.types";

let mockUserId: string;
let mockRouteParams: { id?: string };
jest.mock("expo-router", () => ({
  router: { push: jest.fn(), replace: jest.fn() },
  usePathname: () => "/app",
  useLocalSearchParams: () => mockRouteParams,
  Link: jest.requireActual("react-native").Text,
}));
jest.mock("@/services/session", () => ({
  useSession: () => ({ user: { id: mockUserId }, ready: true }),
}));
jest.mock("@/lib/supabase/client", () => ({ createClient: jest.fn() }));
jest.mock("@/features/app/ride-location-card", () => ({
  RideLocationCard: () => null,
}));

const rideId = "00000000-0000-0000-0000-000000000001";
const otherRideId = "00000000-0000-0000-0000-000000000002";
const time = "2026-10-27T12:00:00.000Z";
const riders = [
  { child_id: "ada", family_id: "family", display_name: "Ada" },
  { child_id: "ben", family_id: "family", display_name: "Ben" },
  { child_id: "cal", family_id: "other-family", display_name: "Cal" },
];
const guardians = [
  { family_id: "family", user_id: "adult" },
  { family_id: "family", user_id: "other-adult" },
  { family_id: "other-family", user_id: "cal-adult" },
];
const profiles = [
  { id: "adult", display_name: "Guardian One" },
  { id: "other-adult", display_name: "Guardian Two" },
  { id: "cal-adult", display_name: "Guardian Three" },
];
function handoff(child_id: string, status: string, recipient_id = "adult") {
  return {
    child_id,
    status,
    recipient_id,
    recipient_name: "Guardian One",
    version: 1,
    picked_up_at: status === "scheduled" ? null : time,
    arrived_at: ["awaiting_handoff", "completed"].includes(status)
      ? time
      : null,
    completed_at: status === "completed" ? time : null,
  };
}
const event = {
  request_id: "event",
  child_id: "ada",
  kind: "picked_up",
  actor_name: "Driver",
  occurred_at: time,
};
const driver = {
  ride_id: rideId,
  coverage: "confirmed",
  is_driver: true,
  is_current_driver: true,
  ride_revision: 1,
  driver_name: "Driver Person",
  timezone: "UTC",
  pickup_summary: "School",
  destination_summary: "Home",
  vehicle_label: "Van",
};

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type Read = {
  table: string;
  select: string | null;
  ride: string | null;
  body: string | null;
};
function fixture() {
  const reads: Read[] = [];
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity } },
  });
  const starts_at = new Date(Date.now() + 2 * 3_600_000).toISOString();
  const status = { ...driver, starts_at, ends_at: starts_at };
  const tables: Record<string, object[]> = {
    ride_riders: riders,
    family_members: guardians,
    profiles,
    handoff_statuses: [],
    ride_handoffs: [
      handoff("ada", "scheduled"),
      handoff("cal", "scheduled", "cal-adult"),
    ],
    ride_events: [],
    ride_trips: [],
    rides: [],
    ride_stops: [],
    ride_locations: [
      { pickup: "123 School Street", destination: "456 Home Street" },
    ],
    driver_status: [status],
    ride_offer: [],
  };
  const reply = jest.fn(
    (request: Read): object[] | number | Promise<object[] | number> => {
      if (!(request.table in tables))
        throw new Error(`Unexpected query: ${request.table}`);
      return tables[request.table];
    },
  );
  const client = createSupabaseClient<Database>(
    "https://pool.invalid",
    "test-key",
    {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        skipAutoInitialize: true,
      },
      global: {
        fetch: async (input, init) => {
          const { pathname, searchParams } = new URL(String(input));
          const request = {
            table: pathname.split("/").at(-1)!,
            select: searchParams.get("select"),
            ride: searchParams.get("ride_id"),
            body: typeof init?.body === "string" ? init.body : null,
          };
          reads.push(request);
          const rows = await reply(request);
          const failed = typeof rows === "number";
          return {
            ok: !failed,
            status: failed ? rows : 200,
            statusText: failed ? "Bad Request" : "OK",
            headers: { get: () => null },
            text: async () =>
              JSON.stringify(failed ? { message: "Read failed" } : rows),
          } as Response;
        },
      },
    },
  );
  jest.spyOn(client.auth, "getUser").mockImplementation(async () => ({
    data: {
      user: {
        id: mockUserId,
        app_metadata: {},
        user_metadata: {},
        aud: "authenticated",
        created_at: time,
      },
    },
    error: null,
  }));
  jest.mocked(createClient).mockReturnValue(client);
  const wrap = (child: React.ReactNode) => (
    <QueryClientProvider client={queryClient}>{child}</QueryClientProvider>
  );
  return { reply, reads, tables, wrap, queryClient, status };
}

const panel = (
  props: Partial<React.ComponentProps<typeof HandoffPanel>> = {},
) => (
  <HandoffPanel
    {...{
      rideId,
      revision: 1,
      timezone: "UTC",
      isDriver: true,
      started: false,
      completed: false,
      cancelled: false,
      ...props,
    }}
  />
);
const button = (name: string | RegExp) =>
  screen.queryByRole("button", { name });
const intro = /confirm pickups from|Trip steps appear here|can be changed/;

beforeEach(() => {
  mockUserId = "adult";
  mockRouteParams = {};
});
afterEach(() => jest.restoreAllMocks());

test("parent completion removes stale actions and waiting copy while keeping history open", async () => {
  const { reads, reply, tables, wrap, queryClient } = fixture();
  tables.ride_handoffs = [
    handoff("ada", "picked_up"),
    handoff("ben", "awaiting_handoff"),
    handoff("cal", "scheduled", "cal-adult"),
  ];
  tables.ride_events = [event];
  // The old nested trip read would still see an active trip.
  tables.ride_trips = [{ completed_at: null }];
  const { rerender } = await render(wrap(panel({ started: true })));
  await screen.findByRole("button", { name: "I have Ben" });
  expect(button("Picked up Cal")).toBeTruthy();
  expect(button("Arrived with Ada")).toBeTruthy();
  expect(screen.getByText("Who meets Ada?")).toBeTruthy();
  await fireEvent.press(screen.getByRole("button", { name: "History" }));
  expect(screen.getByText(/Driver picked up Ada/)).toBeTruthy();

  // The parent completes while the panel's next handoff response is pending.
  const panelResponse = deferred();
  const respond = reply.getMockImplementation()!;
  reply.mockImplementation(async (request) => {
    if (request.table === "ride_handoffs") await panelResponse.promise;
    return respond(request);
  });
  const countPanelReads = () =>
    reads.filter(({ table }) => table === "ride_riders").length;
  let refresh!: Promise<void>;
  await act(() => {
    refresh = queryClient.invalidateQueries({
      queryKey: ["account", "adult", "loadHandoffPanel"],
    });
  });
  await waitFor(() => expect(countPanelReads()).toBe(2));
  await rerender(wrap(panel({ started: true, completed: true })));
  expect(screen.getByText("Every child was handed off.")).toBeTruthy();
  expect(button(/Picked up |Arrived with |I have |I’ll meet /)).toBeNull();
  expect(screen.queryByText(/Who meets|^Waiting|is with Driver/)).toBeNull();
  expect(screen.getByText(/Driver picked up Ada/)).toBeTruthy();
  expect(screen.getByText(/^Picked up 12:00[^·]*$/)).toBeTruthy();
  // Completion itself implies that the trip started, including for cancelled history.
  await rerender(
    wrap(panel({ completed: true, isDriver: false, cancelled: true })),
  );
  expect(screen.getByText(/Driver picked up Ada/)).toBeTruthy();
  await act(async () => {
    panelResponse.resolve();
    await refresh;
  });
  expect(countPanelReads()).toBe(2);
  expect(reads.filter(({ table }) => table === "ride_trips")).toEqual([]);
});

test.each(["handoff status", "ride event"])(
  "panel-first %s locks designations without enabling pickup",
  async (evidence) => {
    const { reads, tables, wrap, queryClient } = fixture();
    const { rerender } = await render(wrap(panel()));
    await screen.findByRole("button", { name: "I’ll meet Ben" });
    expect(button("Guardian will meet Ada")).toBeTruthy();
    expect(screen.getByText(intro)).toBeTruthy();

    if (evidence === "handoff status")
      tables.ride_handoffs[0] = handoff("ada", "picked_up");
    else tables.ride_events = [event];
    await act(async () => {
      await queryClient.invalidateQueries();
    });
    await waitFor(() => expect(button("I’ll meet Ben")).toBeNull());
    expect(button("Guardian will meet Ada")).toBeNull();
    expect(screen.queryByText(intro)).toBeNull();
    expect(button(/Picked up /)).toBeNull();
    expect(screen.queryByText("Every child was handed off.")).toBeNull();
    if (evidence === "handoff status")
      expect(button("Arrived with Ada")).toBeTruthy();

    await rerender(wrap(panel({ started: true })));
    expect(button("Picked up Cal")).toBeTruthy();
    await rerender(wrap(panel({ started: true, isDriver: false })));
    expect(button(/Picked up |Arrived with /)).toBeNull();
    expect(reads.filter(({ table }) => table === "ride_riders")).toHaveLength(
      2,
    );
  },
);

test("one child's receipt leaves the other child's handoff active", async () => {
  const { tables, wrap } = fixture();
  tables.ride_handoffs = [
    handoff("ada", "completed"),
    handoff("ben", "awaiting_handoff"),
    handoff("cal", "completed", "cal-adult"),
  ];
  await render(wrap(panel({ started: true, isDriver: false })));
  await screen.findByRole("button", { name: "I have Ben" });
  expect(button("I have Ada")).toBeNull();
  expect(screen.queryByText("Every child was handed off.")).toBeNull();
});

test("a new ride or account cannot retain the previous rider rows", async () => {
  const { reply, wrap, queryClient } = fixture();
  const nextRide = deferred();
  const nextAccount = deferred();
  let updatedRider = "Eli";
  const respond = reply.getMockImplementation()!;
  reply.mockImplementation(async (request) => {
    if (
      request.table === "ride_riders" &&
      request.ride === `eq.${otherRideId}`
    ) {
      const account = mockUserId;
      await (account === "adult" ? nextRide : nextAccount).promise;
      return [
        {
          ...riders[0],
          display_name: account === "adult" ? "Drew" : updatedRider,
        },
      ];
    }
    return respond(request);
  });
  const { rerender } = await render(wrap(panel()));
  await screen.findByText("Ada");
  await rerender(wrap(panel({ rideId: otherRideId })));
  expect(screen.queryByText("Ada")).toBeNull();
  await act(() => nextRide.resolve());
  await screen.findByText("Drew");
  mockUserId = "other-adult";
  await rerender(wrap(panel({ rideId: otherRideId })));
  expect(screen.queryByText("Drew")).toBeNull();
  await act(() => nextAccount.resolve());
  await screen.findByText("Eli");
  updatedRider = "Eli updated";
  await rerender(
    wrap(
      panel({ rideId: otherRideId, revision: 2, timezone: "America/Denver" }),
    ),
  );
  expect(screen.getByText("Eli")).toBeTruthy();
  expect(
    queryClient.getQueryState([
      "account",
      "other-adult",
      "loadHandoffPanel",
      {
        rideId: otherRideId,
        revision: 2,
        timezone: "America/Denver",
      },
    ]),
  ).toBeDefined();
  await screen.findByText("Eli updated");
});

test.each(["missing", "failed"])(
  "ride detail preserves a %s trip read and retries only the failed panel",
  async (mode) => {
    mockRouteParams = { id: rideId };
    const { reply, reads, wrap } = fixture();
    const respond = reply.getMockImplementation()!;
    let panelFails = true;
    reply.mockImplementation((request) => {
      if (request.table === "ride_trips" && mode === "failed") return 400;
      if (
        request.table === "ride_handoffs" &&
        request.select === "*" &&
        panelFails
      )
        return 400;
      return respond(request);
    });
    await render(wrap(<RideDetail />));
    if (mode === "failed") {
      await screen.findByText("Pool couldn’t load this ride. Try again.");
      expect(reads.some(({ table }) => table === "ride_riders")).toBe(false);
    } else {
      await screen.findByText("Pool couldn’t load this trip. Try again.");
      expect(screen.getByText("123 School Street")).toBeTruthy();
      panelFails = false;
      await fireEvent.press(screen.getByRole("button", { name: "Try again" }));
      await screen.findByText("Who meets Ada?");
      expect(
        reads.filter(
          ({ table, select }) => table === "ride_handoffs" && select === "*",
        ),
      ).toHaveLength(2);
    }
    expect(reads.filter(({ table }) => table === "ride_trips")).toEqual([
      {
        table: "ride_trips",
        select: "completed_at",
        ride: `eq.${rideId}`,
        body: null,
      },
    ]);
  },
);

test("Driving reads trip status once for the deduplicated rides across inbox pages", async () => {
  const { reply, reads, wrap, status } = fixture();
  const respond = reply.getMockImplementation()!;
  reply.mockImplementation((request) => {
    if (request.table !== "driver_inbox") return respond(request);
    const args = JSON.parse(request.body!);
    if (args.p_pending_only) return [];
    return args.p_limit === 100
      ? [status, { ...status, ride_id: otherRideId }]
      : [status];
  });
  await render(wrap(<Driving />));
  await screen.findByText("Driving");
  expect(reads.filter(({ table }) => table === "driver_inbox")).toHaveLength(3);
  expect(reads.filter(({ table }) => table === "ride_trips")).toEqual([
    {
      table: "ride_trips",
      select: "ride_id,completed_at",
      ride: `in.(${rideId},${otherRideId})`,
      body: null,
    },
  ]);
});
