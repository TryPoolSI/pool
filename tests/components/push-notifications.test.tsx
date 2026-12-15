import { QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react-native";
import type { ReactNode } from "react";
import NotificationSettingsPage from "@/features/app/notifications/settings";
import type { NotificationSettings } from "@/lib/notifications";
import type { DevicePushState } from "@/lib/push";
import { queryClient } from "@/services/cache";

const mockRpc = jest.fn();
const mockGetState = jest.fn<Promise<DevicePushState>, []>();
const mockSubscribe = jest.fn();
const mockUnsubscribe = jest.fn();

jest.mock("@/services/session", () => ({
  useSession: () => ({ user: { id: "user-1" }, ready: true, error: null }),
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
          session: { user: { id: "user-1" }, access_token: "mock-token" },
        },
      }),
    },
    rpc: (...args: unknown[]) => ({ setHeader: () => mockRpc(...args) }),
  }),
}));
jest.mock("@/services/push-device", () => ({
  getDevicePushState: () => mockGetState(),
  subscribeCurrentDevice: () => mockSubscribe(),
  unsubscribeCurrentDevice: () => mockUnsubscribe(),
  revokeCurrentDevicePushOnSignOut: jest.fn(),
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

const deviceA = {
  id: "11111111-1111-1111-1111-111111111111",
  platform: "web",
  transport: "web_push",
  device_label: "Safari on Mac",
  token_digest: "a".repeat(64),
  created_at: "2026-12-14T10:00:00Z",
  updated_at: "2026-12-14T10:00:00Z",
  last_delivered_at: null,
};

function provider(children: ReactNode) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  mockRpc.mockReset();
  mockGetState.mockReset();
  mockSubscribe.mockReset();
  mockUnsubscribe.mockReset();
  queryClient.clear();
  queryClient.setDefaultOptions({
    queries: { retry: false, gcTime: Infinity },
    mutations: { retry: false, gcTime: Infinity },
  });
});

afterEach(() => queryClient.clear());

test("allows enabling push on this device, listing registered devices, and removing a device", async () => {
  let devices: (typeof deviceA)[] = [];
  let state: DevicePushState = { status: "available" };
  mockGetState.mockImplementation(async () => state);
  mockSubscribe.mockImplementation(async () => ({
    platform: "web",
    transport: "web_push",
    deviceLabel: "Safari on Mac",
    webEndpoint: "https://push.example/sub/1",
    webP256dh: "p256dh",
    webAuth: "auth",
  }));
  mockRpc.mockImplementation((name: string, args: Record<string, unknown>) => {
    if (name === "notification_preferences") {
      return {
        abortSignal: async () => ({
          data: { version: 0, settings: defaults, defaults },
          error: null,
        }),
      };
    }
    if (name === "push_devices") {
      return {
        abortSignal: async () => ({ data: devices, error: null }),
      };
    }
    if (name === "register_push_device") {
      expect(args.p_device_label).toBe("Safari on Mac");
      devices = [deviceA];
      state = {
        status: "enabled",
        token: "https://fcm.googleapis.com/fcm/send/1",
        tokenDigest: deviceA.token_digest,
      };
      return Promise.resolve({ data: deviceA, error: null });
    }
    if (name === "revoke_push_device") {
      expect(args.p_device_id).toBe(deviceA.id);
      devices = [];
      return Promise.resolve({ data: { revoked: 1 }, error: null });
    }
    throw new Error(`Unexpected RPC: ${name}`);
  });

  await render(provider(<NotificationSettingsPage />));

  const enableButton = await screen.findByRole("button", {
    name: "Turn on push on this device",
  });
  await fireEvent.press(enableButton);

  expect(
    await screen.findByText("Push alerts turned on for Safari on Mac."),
  ).toBeTruthy();
  expect(await screen.findByText("Safari on Mac")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Turn off push on this device" }),
  ).toBeTruthy();

  await fireEvent.press(
    screen.getByRole("button", { name: "Remove Safari on Mac" }),
  );
  expect(await screen.findByText("Removed Safari on Mac.")).toBeTruthy();
  await waitFor(() => expect(screen.queryByText("Safari on Mac")).toBeNull());
  expect(mockUnsubscribe).toHaveBeenCalledTimes(1);
  // Even if the local browser subscription remains intact, removing the server
  // row must drop the enabled state and offer the enable button again.
  expect(
    await screen.findByRole("button", { name: "Turn on push on this device" }),
  ).toBeTruthy();
  expect(screen.queryByText("Push alerts are on for this device.")).toBeNull();
});

test("reconciles an orphaned browser subscription with server registrations and lets the user re-enable", async () => {
  let devices: (typeof deviceA)[] = [];
  mockGetState.mockResolvedValue({
    status: "enabled",
    token: "https://fcm.googleapis.com/fcm/send/stale",
    tokenDigest: "b".repeat(64),
  });
  mockSubscribe.mockResolvedValue({
    platform: "web",
    transport: "web_push",
    deviceLabel: "Safari on Mac",
    webEndpoint: "https://fcm.googleapis.com/fcm/send/fresh",
    webP256dh: "p256dh",
    webAuth: "auth",
  });
  mockRpc.mockImplementation((name: string) => {
    if (name === "notification_preferences") {
      return {
        abortSignal: async () => ({
          data: { version: 0, settings: defaults, defaults },
          error: null,
        }),
      };
    }
    if (name === "push_devices") {
      return {
        abortSignal: async () => ({ data: devices, error: null }),
      };
    }
    if (name === "register_push_device") {
      devices = [deviceA];
      mockGetState.mockResolvedValue({
        status: "enabled",
        token: "https://fcm.googleapis.com/fcm/send/fresh",
        tokenDigest: deviceA.token_digest,
      });
      return Promise.resolve({ data: deviceA, error: null });
    }
    throw new Error(`Unexpected RPC: ${name}`);
  });

  await render(provider(<NotificationSettingsPage />));

  // Browser has a local subscription, but the server has no matching active row.
  const enableButton = await screen.findByRole("button", {
    name: "Turn on push on this device",
  });
  expect(screen.queryByText("Push alerts are on for this device.")).toBeNull();

  await fireEvent.press(enableButton);
  expect(
    await screen.findByText("Push alerts are on for this device."),
  ).toBeTruthy();
});

test("displays calm guidance when browser notifications are denied or unconfigured", async () => {
  mockGetState.mockResolvedValue({ status: "denied" });
  mockRpc.mockImplementation((name: string) => ({
    abortSignal: async () => ({
      data:
        name === "notification_preferences"
          ? { version: 0, settings: defaults, defaults }
          : [],
      error: null,
    }),
  }));

  const view = await render(provider(<NotificationSettingsPage />));
  expect(
    await screen.findByText(/Notifications are blocked for Pool/),
  ).toBeTruthy();

  mockGetState.mockResolvedValue({ status: "not-configured" });
  queryClient.clear();
  await view.rerender(provider(<NotificationSettingsPage />));
  expect(
    await screen.findByText(/Web push alerts aren’t configured/),
  ).toBeTruthy();
});
