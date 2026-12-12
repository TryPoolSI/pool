import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react-native";
import { notifyManager, QueryClientProvider } from "@tanstack/react-query";
import { router, useLocalSearchParams, usePathname } from "expo-router";
import Today from "@/app/app/attention";
import Driving from "@/app/app/driving";
import RideDetail from "@/app/app/rides/[id]/index";
import { HandoffAllForm, HandoffForm } from "@/features/app/handoff-form";
import { HomeDriverOffer } from "@/features/app/home-driver-offer";
import { RideVehicleChange } from "@/features/app/ride-vehicles";
import { Navigation } from "@/lib/navigation";
import type { DriverStatus } from "@/lib/drivers";
import { createClient } from "@/lib/supabase/client";
import { queryClient, revalidatePath } from "@/services/cache";
import { driverAction } from "@/services/driver-actions";
import { handoffAction } from "@/services/handoff-actions";
import { rideAction } from "@/services/ride-actions";
import { followAnchor, captureFocus } from "@/ui/platform";
import { useToast } from "@/ui/toast";
import * as UI from "@/ui/elements";
import { createPanel } from "@/ui/remote";

jest.mock("expo-router", () => ({
  router: { push: jest.fn(), replace: jest.fn() },
  useLocalSearchParams: jest.fn(),
  usePathname: jest.fn(),
  Link: jest.requireActual("react-native").Text,
}));
jest.mock("react-native-safe-area-context", () => ({
  ...jest.requireActual("react-native-safe-area-context"),
  useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }),
}));
jest.mock("@/services/session", () => ({
  useSession: () => ({ user: { id: "adult" }, ready: true }),
}));
jest.mock("@/lib/supabase/client", () => ({ createClient: jest.fn() }));
jest.mock("@/services/driver-actions", () => ({
  ...jest.requireActual("@/services/driver-actions"),
  driverAction: jest.fn(),
}));
jest.mock("@/services/ride-actions", () => ({ rideAction: jest.fn() }));
jest.mock("@/services/handoff-actions", () => ({ handoffAction: jest.fn() }));
jest.mock("@/lib/request-id", () => ({ newRequestId: jest.fn() }));
jest.mock("@/ui/toast", () => ({ useToast: jest.fn() }));
jest.mock("@/ui/platform", () => ({
  ...jest.requireActual("@/ui/platform"),
  followAnchor: jest.fn(),
  captureFocus: jest.fn(),
}));
jest.mock("@/features/app/ride-location-card", () => ({
  RideLocationCard: () => null,
}));

const ride = "10000000-0000-4000-8000-000000000001";
const otherRide = "10000000-0000-4000-8000-000000000002";
const proposalA = "10000000-0000-4000-8000-000000000003";
const proposalB = "10000000-0000-4000-8000-000000000004";
const aFamily = "10000000-0000-4000-8000-000000000005";
const bFamily = "10000000-0000-4000-8000-000000000006";
const toast = jest.fn();
const restoreFocus = jest.fn();
const civic = { id: "civic", label: "Civic", version: 2, passenger_seats: 4 };
const van = { id: "van", label: "Van", version: 5, passenger_seats: 7 };
const cars = [civic, van];
const route = jest.mocked(useLocalSearchParams);
const pathname = jest.mocked(usePathname);
const finish = { error: "Please try again." };

function status(overrides: Partial<DriverStatus> = {}): DriverStatus {
  return {
    ride_id: ride,
    proposal_id: proposalA,
    ride_revision: 10,
    proposal_status: "pending",
    coverage: "awaiting_confirmation",
    mode: "initial",
    driver_id: "adult",
    driver_name: "Sam Driver",
    is_driver: true,
    is_current_driver: false,
    vehicle_id: civic.id,
    vehicle_version: civic.version,
    vehicle_label: civic.label,
    passenger_seats: civic.passenger_seats,
    pickup_summary: "School",
    destination_summary: "Pool",
    starts_at: "2099-01-01T15:00:00Z",
    ends_at: "2099-01-01T16:00:00Z",
    timezone: "UTC",
    rider_count: 1,
    booster_count: 1,
    child_seat_count: 0,
    accepted_at: null,
    cancelled_at: null,
    ...overrides,
  } as DriverStatus;
}

function offer(overrides = {}) {
  return {
    id: ride,
    family_id: aFamily,
    circle_id: "circle",
    pickup_summary: "School",
    destination_summary: "Pool",
    starts_at: "2099-01-01T15:00:00Z",
    ends_at: "2099-01-01T16:00:00Z",
    timezone: "UTC",
    revision: 21,
    status: "joined",
    can_cancel: true,
    ...overrides,
  };
}

let current: DriverStatus | undefined;
let offers: ReturnType<typeof offer>[];
let availableCars: typeof cars;
let failVehicles: boolean;
let showTrip: boolean;
let handoffRead: Promise<void> | undefined;
const rpc = jest.fn();

function result(data: unknown) {
  return { data, error: null };
}

beforeAll(() => notifyManager.setScheduler(queueMicrotask));
afterAll(() => notifyManager.setScheduler((notify) => setTimeout(notify, 0)));

beforeEach(() => {
  jest.resetAllMocks();
  queryClient.clear();
  current = status();
  offers = [];
  availableCars = cars;
  failVehicles = false;
  showTrip = false;
  handoffRead = undefined;
  pathname.mockReturnValue(`/app/rides/${ride}`);
  route.mockReturnValue({ id: ride });
  jest.mocked(useToast).mockReturnValue(toast);
  jest.mocked(captureFocus).mockReturnValue(restoreFocus);
  jest.mocked(driverAction).mockResolvedValue(finish);
  jest.mocked(rideAction).mockResolvedValue(finish);
  jest.mocked(handoffAction).mockResolvedValue(finish);
  const { newRequestId } = jest.requireMock("@/lib/request-id");
  let nextId = 0;
  newRequestId.mockImplementation(() => `request-${++nextId}`);
  rpc.mockImplementation(async (name: string, args?: { p_id: string }) => {
    if (name === "ride_offer")
      return result(offers.filter((entry) => entry.id === args?.p_id));
    if (["driver_status", "driver_statuses", "driver_inbox"].includes(name))
      return result(current ? [current] : []);
    return result([]);
  });
  jest.mocked(createClient).mockReturnValue({
    auth: {
      getSession: async () => result({ session: { user: { id: "adult" } } }),
      getUser: async () => {
        await handoffRead;
        return result({
          user: {
            id: "adult",
            email: "adult@example.test",
            email_confirmed_at: "confirmed",
          },
        });
      },
    },
    rpc: (name: string, args: unknown) => {
      const call = rpc(name, args);
      if (name !== "handoff_statuses") return call;
      const query = { order: () => query, range: () => call };
      return query;
    },
    from: (table: string) => {
      const rows =
        table === "vehicles"
          ? failVehicles
            ? { data: null, error: { message: "Offline" } }
            : result(availableCars)
          : result(
              table === "children"
                ? [{ id: "child", display_name: "Child" }]
                : showTrip && table === "ride_riders"
                  ? [
                      {
                        child_id: "child",
                        family_id: aFamily,
                        display_name: "Child",
                        seat_requirement: "booster",
                      },
                    ]
                  : showTrip && table === "family_members"
                    ? [{ family_id: aFamily, user_id: "adult" }]
                    : [],
            );
      const query = {
        select: () => query,
        eq: () => query,
        gt: () => query,
        limit: () => query,
        in: () => query,
        is: () => query,
        order: () => query,
        abortSignal: () => query,
        maybeSingle: async () =>
          result(
            showTrip && table === "ride_locations"
              ? { pickup: "School", destination: "Pool" }
              : null,
          ),
        then: (resolve: (value: typeof rows) => void) =>
          Promise.resolve(rows).then(resolve),
      };
      return query;
    },
  } as unknown as ReturnType<typeof createClient>);
});

afterEach(() => queryClient.clear());

function provide(children: React.ReactNode) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}
const button = (name: string) =>
  screen.getByRole("button", { name, exact: true });
const checkbox = (name: string) =>
  screen.getByRole("checkbox", { name, exact: true });
function dialog(name: string) {
  const sheet = screen
    .getAllByLabelText(name)
    .find((node) => node.props.role === "dialog");
  if (!sheet) throw new Error(`No open dialog named ${name}`);
  return within(sheet);
}
const refresh = () =>
  act(async () => {
    await queryClient.invalidateQueries({ queryKey: ["account"] });
  });
const replacement = () =>
  status({
    proposal_id: proposalB,
    ride_revision: 11,
    vehicle_id: van.id,
    vehicle_version: van.version,
    vehicle_label: van.label,
    passenger_seats: van.passenger_seats,
  });

test.each([
  ["Today", Today, "/app/attention"],
  ["Driving", Driving, "/app/driving"],
] as const)(
  "%s keeps the open sheet and resets the changed reply",
  async (_, Page, url) => {
    pathname.mockReturnValue(url);
    route.mockReturnValue({});
    await render(provide(<Page />));
    await fireEvent.press(
      await screen.findByRole("button", { name: "Yes, I’ll drive" }),
    );
    await fireEvent.press(checkbox("I have 1 booster"));
    current = replacement();
    await refresh();
    const sheet = dialog("Yes, I’ll drive");
    await sheet.findByText("1 rider in the Van.");
    expect(checkbox("I have 1 booster")).not.toBeChecked();
    current = { ...current, booster_count: 2, rider_count: 2 };
    await fireEvent.press(checkbox("I have 1 booster"));
    await refresh();
    const updatedCheck = await sheet.findByRole("checkbox", {
      name: "I have 2 boosters",
    });
    expect(updatedCheck).not.toBeChecked();
    const submit = sheet.getByRole("button", { name: "Yes, I’ll drive" });
    await fireEvent.press(submit);
    expect(driverAction).not.toHaveBeenCalled();
    await fireEvent.press(updatedCheck);
    await fireEvent.press(submit);
    expect(driverAction).toHaveBeenCalledWith(
      {},
      expect.objectContaining({
        proposal_id: proposalB,
        revision: "11",
        available_seats: "7",
        restraints: "yes",
      }),
    );
  },
);

test.each([false, true])(
  "Today uses the new proposal and preserves its own refresh feedback (sheet: %s)",
  async (sheetReply) => {
    pathname.mockReturnValue("/app/attention");
    route.mockReturnValue({});
    const actualDriverAction = jest.requireActual<
      typeof import("@/services/driver-actions")
    >("@/services/driver-actions").driverAction;
    jest.mocked(driverAction).mockImplementation(actualDriverAction);
    const load = rpc.getMockImplementation()!;
    rpc.mockImplementation(async (name, args) => {
      if (name === "decline_driver_proposal")
        return { data: null, error: { code: "PT422" } };
      if (name === "accept_driver_proposal") {
        current = {
          ...replacement(),
          proposal_status: "confirmed",
          accepted_at: "now",
        };
        return result("confirmed");
      }
      return load(name, args);
    });
    const boosterCount = sheetReply ? 1 : 0;
    current = status({ booster_count: boosterCount });
    await render(provide(<Today />));
    await screen.findByRole("button", { name: "Yes, I’ll drive" });
    current = { ...replacement(), booster_count: boosterCount };
    await refresh();
    await screen.findByText("You were asked to drive the Van");
    await fireEvent.press(button("I can’t"));
    expect(rpc).toHaveBeenCalledWith("decline_driver_proposal", {
      p_id: proposalB,
      p_revision: 11,
    });
    if (sheetReply) {
      await fireEvent.press(button("Yes, I’ll drive"));
      await fireEvent.press(checkbox("I have 1 booster"));
      await fireEvent.press(
        dialog("Yes, I’ll drive").getByRole("button", {
          name: "Yes, I’ll drive",
        }),
      );
    } else {
      await fireEvent.press(button("Yes, I’ll drive"));
    }
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Yes, I’ll drive" }),
      ).toBeNull(),
    );
    expect(rpc).toHaveBeenCalledWith("accept_driver_proposal", {
      p_id: proposalB,
      p_revision: 11,
      p_available_seats: 7,
      p_restraints: true,
    });
    expect(toast).toHaveBeenCalledWith("You’re driving");
    if (sheetReply) expect(restoreFocus).toHaveBeenCalledTimes(1);
  },
);

test.each([false, true])(
  "ride detail refreshes restraints (family view: %s) while keeping the decline in flight",
  async (familyView) => {
    if (familyView) offers = [offer()];
    const decline = Promise.withResolvers<{ message: string }>();
    jest.mocked(driverAction).mockReturnValueOnce(decline.promise);
    await render(provide(<RideDetail />));
    const check = await screen.findByRole("checkbox", {
      name: "I have 1 booster",
    });
    const replyAnchor = () =>
      screen.container.queryAll(
        (node) => node.props.nativeID === `driver-reply-${ride}`,
      )[0];
    const anchor = replyAnchor();
    expect(anchor).toBeDefined();
    await fireEvent.press(check);
    await fireEvent.press(button("I can’t"));
    current = status({ booster_count: 2, rider_count: 2 });
    await refresh();
    const updated = await screen.findByRole("checkbox", {
      name: "I have 2 boosters",
    });
    expect(updated).not.toBeChecked();
    expect(replyAnchor()).toBe(anchor);
    await fireEvent.press(button("Yes, I’ll drive"));
    expect(driverAction).toHaveBeenCalledTimes(1);
    await act(async () => decline.resolve({ message: "Reply sent" }));
    expect(toast).toHaveBeenCalledWith("Reply sent");
    await fireEvent.press(updated);
    await fireEvent.press(button("Yes, I’ll drive"));
    expect(driverAction).toHaveBeenLastCalledWith(
      {},
      expect.objectContaining({
        proposal_id: proposalA,
        revision: "10",
        restraints: "yes",
      }),
      undefined,
    );
  },
);

test.each(["success", "error", "navigation"] as const)(
  "cancel ride ignores a stale %s after the revision changes",
  async (outcome) => {
    offers = [offer()];
    current = undefined;
    const pending = Promise.withResolvers<{
      message?: string;
      error?: string;
    }>();
    jest.mocked(rideAction).mockReturnValueOnce(pending.promise);
    await render(provide(<RideDetail />));
    await fireEvent.press(await screen.findByRole("button", { name: "More" }));
    await fireEvent.press(button("Cancel ride"));
    const sheet = dialog("Cancel ride");
    const confirmation = "Cancel for every family";
    await fireEvent.press(sheet.getByRole("checkbox", { name: confirmation }));
    await fireEvent.press(sheet.getByRole("button", { name: "Cancel ride" }));
    offers = [offer({ revision: 22 })];
    await refresh();
    await waitFor(() =>
      expect(
        sheet.getByRole("checkbox", { name: confirmation }),
      ).not.toBeChecked(),
    );
    await act(async () => {
      if (outcome === "navigation") pending.reject(new Navigation("/old"));
      else
        pending.resolve(
          outcome === "error"
            ? { error: "Old error" }
            : { message: "Old success" },
        );
    });
    expect(toast).not.toHaveBeenCalled();
    expect(restoreFocus).not.toHaveBeenCalled();
    expect(router.replace).not.toHaveBeenCalled();
    expect(followAnchor).not.toHaveBeenCalled();
    expect(sheet.queryByRole("alert")).toBeNull();
    expect(sheet.queryByRole("status")).toBeNull();
    await fireEvent.press(sheet.getByRole("button", { name: "Cancel ride" }));
    expect(rideAction).toHaveBeenCalledTimes(1);
    await fireEvent.press(sheet.getByRole("checkbox", { name: confirmation }));
    await fireEvent.press(sheet.getByRole("button", { name: "Cancel ride" }));
    expect(rideAction).toHaveBeenLastCalledWith(
      {},
      expect.objectContaining({
        ride_id: ride,
        revision: "22",
        confirm: "yes",
      }),
    );
  },
);

test("an already cached ride at the same family and revision uses the displayed ride's invitation", async () => {
  current = undefined;
  offers = [
    offer({ status: "invited", can_cancel: false }),
    offer({
      id: otherRide,
      pickup_summary: "Another school",
      status: "invited",
      can_cancel: false,
    }),
  ];
  pathname.mockReturnValue(`/app/rides/${otherRide}`);
  route.mockReturnValue({ id: otherRide });
  const Page = () => provide(<RideDetail />);
  const { rerender } = await render(<Page />);
  await screen.findByText("Another school → Pool");
  pathname.mockReturnValue(`/app/rides/${ride}`);
  route.mockReturnValue({ id: ride });
  await rerender(<Page />);
  await screen.findByText("School → Pool");
  pathname.mockReturnValue(`/app/rides/${otherRide}`);
  route.mockReturnValue({ id: otherRide });
  rpc.mockClear();
  await rerender(<Page />);
  expect(screen.getByText("Another school → Pool")).toBeOnTheScreen();
  expect(rpc).not.toHaveBeenCalled();
  await fireEvent.press(button("Decline"));
  expect(rideAction).toHaveBeenCalledWith(
    {},
    expect.objectContaining({ ride_id: otherRide }),
  );
});

test("family switch in the UI cache invalidates a pending cancel-request result", async () => {
  // The current database permits only one active family per adult.
  offers = [offer(), offer({ family_id: bFamily, can_cancel: false })];
  current = status({ is_driver: false });
  const pending = Promise.withResolvers<{ message: string }>();
  jest.mocked(driverAction).mockReturnValueOnce(pending.promise);
  const Page = () => provide(<RideDetail />);
  route.mockReturnValue({ id: ride, family: bFamily });
  const { rerender } = await render(<Page />);
  await screen.findByRole("button", { name: "More" });
  route.mockReturnValue({ id: ride, family: aFamily });
  await rerender(<Page />);
  await fireEvent.press(await screen.findByRole("button", { name: "More" }));
  await fireEvent.press(button("Cancel driver request"));
  const sheet = dialog("Cancel driver request");
  await fireEvent.press(sheet.getByRole("button", { name: "Cancel request" }));
  route.mockReturnValue({ id: ride, family: bFamily });
  await rerender(<Page />);
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Cancel ride" })).toBeNull(),
  );
  await act(async () => pending.resolve({ message: "Request cancelled" }));
  expect(toast).not.toHaveBeenCalled();
  expect(restoreFocus).not.toHaveBeenCalled();
  await fireEvent.press(sheet.getByRole("button", { name: "Cancel request" }));
  expect(driverAction).toHaveBeenLastCalledWith(
    {},
    expect.objectContaining({ family_id: bFamily }),
    undefined,
  );
});

test("a cached ride switch removes the old trip anchor while the new trip loads", async () => {
  current = undefined;
  showTrip = true;
  offers = [
    offer(),
    offer({ id: otherRide, pickup_summary: "Another school" }),
  ];
  const row = (id: string) =>
    screen.container.queryAll(
      (node) => node.props.nativeID === `journey-${id}-child`,
    )[0];
  function selectRide(id: string) {
    pathname.mockReturnValue(`/app/rides/${id}`);
    route.mockReturnValue({ id });
  }
  selectRide(otherRide);
  const { rerender } = await render(provide(<RideDetail />));
  await waitFor(() => expect(row(otherRide)).toBeDefined());
  selectRide(ride);
  await rerender(provide(<RideDetail />));
  await waitFor(() => expect(row(ride)).toBeDefined());

  queryClient.removeQueries({
    predicate: (query) =>
      query.queryKey[2] === "loadHandoffPanel" && !query.isActive(),
  });
  const pending = Promise.withResolvers<void>();
  handoffRead = pending.promise;
  selectRide(otherRide);
  await rerender(provide(<RideDetail />));
  expect(screen.getByText("Another school → Pool")).toBeOnTheScreen();
  expect(row(ride)).toBeUndefined();
  expect(row(otherRide)).toBeUndefined();
  await act(async () => pending.resolve());
  await waitFor(() => expect(row(otherRide)).toBeDefined());
});

const details = {
  ride_id: ride,
  ride_revision: 21,
  rider_count: 1,
  booster_count: 1,
  child_seat_count: 0,
};

test.each(["offer", "change"] as const)(
  "car %s resets consent and binds retries to the selected vehicle",
  async (kind) => {
    const isOffer = kind === "offer";
    const confirmation = isOffer
      ? "I have 1 booster"
      : "I have 1 booster in this car";
    const { rerender } = await render(
      provide(
        isOffer ? (
          <HomeDriverOffer
            details={details}
            familyId={aFamily}
            cars={cars}
            rideLabel="To the pool"
          />
        ) : (
          <RideVehicleChange
            rideId={ride}
            proposalId={proposalA}
            revision={21}
            riderCount={1}
            proposedVehicleId="original"
            needs={["1 booster"]}
          />
        ),
      ),
    );
    if (isOffer) await fireEvent.press(button("I’ll drive"));
    const submit = (car: string) =>
      isOffer
        ? dialog("I’ll drive").getByRole("button", { name: "I’ll drive" })
        : button(`Use the ${car}`);
    await fireEvent.press(
      await screen.findByRole("checkbox", { name: confirmation }),
    );
    await fireEvent.press(submit("Civic"));
    const firstId = jest.mocked(driverAction).mock.calls[0][1].request_id;
    const picker = button("Car");
    await fireEvent.press(picker);
    await fireEvent.press(button("Van · 7 seats"));
    expect(button("Car")).toBe(picker);
    expect(checkbox(confirmation)).not.toBeChecked();
    await fireEvent.press(submit("Van"));
    expect(driverAction).toHaveBeenCalledTimes(1);
    await fireEvent.press(checkbox(confirmation));
    await fireEvent.press(submit("Van"));
    const second = jest.mocked(driverAction).mock.calls[1][1];
    expect(second).toMatchObject(
      isOffer
        ? {
            vehicle_id: van.id,
            vehicle_version: "5",
            available_seats: "7",
            restraints: "yes",
          }
        : { vehicle_selection: "van|5|7", restraints: "yes" },
    );
    expect(second.request_id).not.toBe(firstId);
    if (isOffer) {
      await rerender(
        provide(
          <HomeDriverOffer
            details={{ ...details }}
            familyId={aFamily}
            cars={[{ ...van }, { ...civic }]}
            rideLabel="To the pool"
          />,
        ),
      );
    } else {
      failVehicles = true;
      await refresh();
      expect(screen.getByText(/Pool couldn’t load your cars/)).toBeOnTheScreen();
      expect(checkbox(confirmation)).toBeChecked();
      failVehicles = false;
      availableCars = [{ ...van }, { ...civic }];
      await refresh();
    }
    expect(checkbox(confirmation)).toBeChecked();
    await fireEvent.press(submit("Van"));
    expect(jest.mocked(driverAction).mock.calls[2][1]).toMatchObject(second);
  },
);

test("bulk retries retain the failed child's ID until that step version changes", async () => {
  jest
    .mocked(handoffAction)
    .mockResolvedValue({ message: "Pickup recorded" })
    .mockResolvedValueOnce({ message: "Pickup recorded" })
    .mockResolvedValueOnce({ error: "Try again." });
  const items = ["Pat", "Lee", "Sam"].map((name) => ({
    child_id: name,
    name,
    version: 1,
  }));
  const form = (steps: typeof items) => (
    <HandoffAllForm
      command="recordPickup"
      rideId={ride}
      revision="21"
      items={steps}
      label="Picked up everyone"
    />
  );
  const { rerender } = await render(form(items));
  await fireEvent.press(button("Picked up everyone"));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    /^Saved for Pat, but not for Lee\./,
  );
  const leeRequest = jest.mocked(handoffAction).mock.calls[1][1].request_id;
  await rerender(form(items.slice(1)));
  await fireEvent.press(button("Picked up everyone"));
  expect(
    jest
      .mocked(handoffAction)
      .mock.calls.slice(2)
      .map(([, fields]) => fields.child_id),
  ).toEqual(["Lee", "Sam"]);
  expect(jest.mocked(handoffAction).mock.calls[2][1].request_id).toBe(
    leeRequest,
  );
  await rerender(form([{ ...items[1], version: 2 }, items[2]]));
  await fireEvent.press(button("Picked up everyone"));
  expect(jest.mocked(handoffAction).mock.calls[4][1]).toMatchObject({
    child_id: "Lee",
    version: "2",
  });
  expect(jest.mocked(handoffAction).mock.calls[4][1].request_id).not.toBe(
    leeRequest,
  );
});

test("a successful pickup still focuses its row after its own refresh removes the button", async () => {
  let pickedUp = false;
  jest.mocked(handoffAction).mockImplementation(async () => {
    pickedUp = true;
    revalidatePath();
    return { message: "Pickup recorded" };
  });
  const Trip = createPanel(
    "trip-fixture",
    async () => ({ model: { pickedUp } }),
    (trip) => (
      <>
        <UI.Heading3 id={`journey-${ride}-Pat`}>Pat</UI.Heading3>
        {trip.pickedUp ? (
          <UI.Paragraph>In the car</UI.Paragraph>
        ) : (
          <HandoffForm
            command="recordPickup"
            fields={{
              ride_id: ride,
              child_id: "Pat",
              revision: "21",
              version: "1",
            }}
            label="Picked up Pat"
          />
        )}
      </>
    ),
  );
  await render(provide(<Trip />));
  await fireEvent.press(
    await screen.findByRole("button", { name: "Picked up Pat" }),
  );
  await screen.findByText("In the car");
  expect(screen.queryByRole("button", { name: "Picked up Pat" })).toBeNull();
  expect(toast).toHaveBeenCalledWith("Pickup recorded");
  await waitFor(() =>
    expect(followAnchor).toHaveBeenCalledWith(`journey-${ride}-Pat`),
  );
});
