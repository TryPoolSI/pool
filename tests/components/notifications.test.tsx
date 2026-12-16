import { QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react-native";
import type { ReactNode } from "react";
import NotificationsPage from "@/features/app/notifications/page";
import NotificationSettingsPage from "@/features/app/notifications/settings";
import {
  notificationBadge,
  parseSummary,
  preRideReminderDefaults,
  type NotificationSettings,
  type PreRideReminderSettings,
} from "@/lib/notifications";
import { queryClient } from "@/services/cache";

let mockAccount = "first";
const mockRpc = jest.fn();
jest.mock("@/services/session", () => ({
  useSession: () => ({ user: { id: mockAccount }, ready: true, error: null }),
}));
jest.mock("expo-router", () => ({
  Link: jest.requireActual("react-native").Text,
  useRouter: () => ({ canGoBack: () => false, replace: jest.fn() }),
}));
jest.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: {
      getSession: async () => ({
        data: {
          session: { user: { id: mockAccount }, access_token: "mock-token" },
        },
      }),
    },
    rpc: (...args: unknown[]) => ({ setHeader: () => mockRpc(...args) }),
  }),
}));

const defaults: NotificationSettings = {
  account_invitations: "on",
  ride_invitations: "on",
  driving_requests: "on",
  trip_steps: "on",
  cancellations: "on",
  coverage: "on",
  driver_roster: "on",
  family_decisions: "quiet",
  receiving_guardian: "on",
  child_progress: "on",
  trip_completion: "quiet",
  membership: "on",
};
const ride = {
  ride_id: "11111111-1111-1111-1111-111111111111",
  starts_at: "2026-12-13T12:00:00Z",
  ends_at: "2026-12-13T12:30:00Z",
  timezone: "UTC",
  pickup_summary: "Library",
  destination_summary: "Practice",
};
const snapshot = "22222222-2222-2222-2222-222222222222";
const update = {
  ...ride,
  key: "release",
  version: "release-version",
  kind: "driver_released",
  topic: "coverage",
  occurred_at: ride.starts_at,
  unread: true,
  quantity: 1,
  can_open_ride: false,
};
const result = (data: unknown) => ({ data, error: null });
const page = (items: unknown[], unread = false) =>
  result({
    items,
    total: items.length,
    next_cursor: null,
    snapshot: unread ? snapshot : null,
    server_time: ride.starts_at,
    digest: "section-digest",
    restarted: false,
  });

function provider(children: ReactNode) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  mockAccount = "first";
  mockRpc.mockReset();
  queryClient.clear();
  queryClient.setDefaultOptions({
    queries: { retry: false, gcTime: Infinity },
    mutations: { retry: false, gcTime: Infinity },
  });
});

afterEach(() => queryClient.clear());

test("badge counts use distinct actions, cap the displayed number and keep the actual accessible counts", () => {
  const summary = parseSummary({
    action_count: 105,
    unread_count: 9,
    invitation_count: 1,
    home_reply_count: 2,
    home_updates: [],
  });
  expect(notificationBadge(summary)).toEqual({
    label: "Notifications, 105 actions needed, 9 unread updates",
    count: "99+",
    dot: false,
  });
  expect(
    notificationBadge({ ...summary, action_count: 0, unread_count: 1 }),
  ).toEqual({
    label: "Notifications, 0 actions needed, 1 unread update",
    count: "",
    dot: true,
  });
  expect(notificationBadge(undefined)).toEqual({
    label: "Notifications",
    count: "",
    dot: false,
  });
  expect(() => parseSummary({ ...summary, unread_count: "9" })).toThrow();
});

test("an inbox groups mixed responsibilities, retries exact reads, and scopes cached results to the adult", async () => {
  let unread = true;
  let writes = 0;
  mockRpc.mockImplementation(
    (name: string, args: { p_section?: string; p_keys?: string[] }) => {
      if (name === "mark_notifications_read") {
        expect(args).toEqual({ p_keys: [update.version] });
        writes += 1;
        if (writes === 1)
          return Promise.resolve({ error: { code: "unavailable" } });
        unread = false;
        return Promise.resolve(result(null));
      }
      return {
        abortSignal: async () => {
          if (mockAccount !== "first") return page([]);
          if (args.p_section === "updates")
            return page([{ ...update, unread }], unread);
          return page([
            {
              ...ride,
              key: "ride",
              can_open_ride: true,
              responsibilities: [
                { kind: "reply_to_driver_request", quantity: 1, mode: "on" },
                { kind: "decide_riders", quantity: 1, mode: "quiet" },
              ],
            },
          ]);
        },
      };
    },
  );
  const view = await render(provider(<NotificationsPage />));
  await screen.findByText("Reply to a driving request");
  expect(
    screen.getByText("Decide whether your children are riding"),
  ).toBeTruthy();
  expect(screen.getAllByText("Open ride")).toHaveLength(1);
  await fireEvent.press(
    await screen.findByRole("button", { name: "Mark read" }),
  );
  expect(
    await screen.findByText(
      "Pool couldn’t mark the update as read. Try again.",
    ),
  ).toBeTruthy();
  expect(screen.getByText("Unread")).toBeTruthy();
  await fireEvent.press(
    screen.getByRole("button", { name: "Try marking read again" }),
  );
  await waitFor(() => expect(screen.queryByText("Unread")).toBeNull());
  expect(writes).toBe(2);

  mockAccount = "second";
  await view.rerender(provider(<NotificationsPage />));
  expect(await screen.findByText("You’re all caught up.")).toBeTruthy();
  expect(screen.queryByText("Someone else took over driving")).toBeNull();
});

test("settings preserve edits across refresh and conflict and require a second save", async () => {
  const versions: number[] = [];
  const savedReminders: (PreRideReminderSettings | undefined)[] = [];
  const latest = { ...defaults, driver_roster: "quiet" };
  mockRpc.mockImplementation(
    (
      name: string,
      args: {
        p_version: number;
        p_settings: NotificationSettings;
        p_reminders?: PreRideReminderSettings;
      },
    ) => {
      if (name === "notification_preferences")
        return {
          abortSignal: async () =>
            result({
              version: 0,
              settings: defaults,
              defaults,
              reminders: preRideReminderDefaults,
              reminder_defaults: preRideReminderDefaults,
            }),
        };
      if (name === "push_devices")
        return {
          abortSignal: async () => result([]),
        };
      versions.push(args.p_version);
      savedReminders.push(args.p_reminders);
      return Promise.resolve(
        versions.length === 1
          ? result({
              version: 1,
              settings: latest,
              defaults,
              reminders: preRideReminderDefaults,
              reminder_defaults: preRideReminderDefaults,
              conflict: true,
            })
          : result({
              version: 2,
              settings: args.p_settings,
              defaults,
              reminders: args.p_reminders ?? preRideReminderDefaults,
              reminder_defaults: preRideReminderDefaults,
              conflict: false,
            }),
      );
    },
  );
  await render(provider(<NotificationSettingsPage />));
  const driverReminder = within(
    await screen.findByTestId("field-driver_reminder"),
  );
  const familyReminder = within(screen.getByTestId("field-family_reminder"));
  expect(
    driverReminder.getByRole("radio", { name: "When I’m driving, 30 min" }),
  ).toBeChecked();
  expect(
    familyReminder.getByRole("radio", {
      name: "When my family is riding, Off",
    }),
  ).toBeChecked();
  await fireEvent.press(
    familyReminder.getByRole("radio", {
      name: "When my family is riding, 15 min",
    }),
  );
  const changes = within(screen.getByTestId("field-cancellations"));
  expect(
    changes.getByRole("radio", { name: "Ride cancellations, On" }),
  ).toBeChecked();
  expect(
    within(screen.getByTestId("field-trip_completion")).getByRole("radio", {
      name: "Handoffs and ride completion, Quiet",
    }),
  ).toBeChecked();
  await fireEvent.press(
    changes.getByRole("radio", { name: "Ride cancellations, Off" }),
  );
  await act(async () => {
    await queryClient.invalidateQueries({
      queryKey: ["account", "first", "notifications", "preferences"],
    });
  });
  expect(
    changes.getByRole("radio", { name: "Ride cancellations, Off" }),
  ).toBeChecked();
  expect(
    familyReminder.getByRole("radio", {
      name: "When my family is riding, 15 min",
    }),
  ).toBeChecked();
  await fireEvent.press(screen.getByRole("button", { name: "Save" }));
  expect(
    await screen.findByText(/Your settings changed on another device/),
  ).toBeTruthy();
  expect(
    changes.getByRole("radio", { name: "Ride cancellations, Off" }),
  ).toBeChecked();
  expect(
    within(screen.getByTestId("field-driver_roster")).getByRole("radio", {
      name: "Rider changes when I drive, Quiet",
    }),
  ).toBeChecked();
  expect(versions).toEqual([0]);
  await fireEvent.press(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByText("Notification settings saved.")).toBeTruthy();
  expect(versions).toEqual([0, 1]);
  expect(savedReminders[1]).toEqual({ driver: "30m", family: "15m" });
});
