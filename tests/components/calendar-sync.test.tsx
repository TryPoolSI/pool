import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react-native";
import type { ReactNode } from "react";
import { Platform, Share } from "react-native";
import CalendarSyncPage from "@/features/app/account/calendar";
import { queryClient } from "@/services/cache";
import { exportRideIcs } from "@/services/calendar-sync";

const mockRpc = jest.fn();
const mockSetString = jest.fn();
const mockFileCreate = jest.fn();
const mockFileWrite = jest.fn();
const mockAccount = "calendar-test-user";

jest.mock("expo-file-system", () => ({
  Paths: { cache: "file:///tmp/cache" },
  File: jest.fn().mockImplementation((dir: string, name: string) => ({
    uri: `${dir}/${name}`,
    create: (...args: unknown[]) => mockFileCreate(...args),
    write: (...args: unknown[]) => mockFileWrite(...args),
  })),
}));

jest.mock("@/services/session", () => ({
  useSession: () => ({ user: { id: mockAccount }, ready: true, error: null }),
}));

jest.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: {
      getUser: async () => ({
        data: { user: { id: mockAccount, email: "parent@example.test", is_anonymous: false, email_confirmed_at: "2026-01-01T00:00:00Z" } },
        error: null,
      }),
      getSession: async () => ({
        data: {
          session: { user: { id: mockAccount }, access_token: "mock-token" },
        },
      }),
    },
    rpc: (...args: unknown[]) => ({
      setHeader: () => ({
        abortSignal: () => mockRpc(...args),
        then: (resolve: (val: unknown) => void, reject?: (err: unknown) => void) =>
          Promise.resolve(mockRpc(...args)).then(resolve, reject),
      }),
    }),
  }),
}));

jest.mock("expo-clipboard", () => ({
  setStringAsync: (...args: unknown[]) => mockSetString(...args),
}));

jest.mock("@/lib/supabase/config", () => ({
  publicConfig: () => ({ url: "https://pool.example.supabase.co", key: "pub-key" }),
}));

function provider(children: ReactNode) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

beforeEach(() => {
  queryClient.clear();
  queryClient.setDefaultOptions({
    queries: { retry: false, gcTime: Infinity },
    mutations: { retry: false, gcTime: Infinity },
  });
  mockRpc.mockReset();
  mockSetString.mockReset();
  mockFileCreate.mockReset();
  mockFileWrite.mockReset();
  mockFileWrite.mockResolvedValue(undefined);
});

afterEach(() => {
  queryClient.clear();
});

test("calendar sync screen creates, toggles preference, rotates, and revokes feed token", async () => {
  const token1 = "a".repeat(64);
  const token2 = "b".repeat(64);
  let active = false;
  let last4: string | null = null;
  let includeInvited = false;

  mockRpc.mockImplementation(async (fn: string, args?: Record<string, unknown>) => {
    if (fn === "calendar_feed_status") {
      return {
        data: {
          active,
          token_last4: last4,
          include_invited: includeInvited,
          rotated_at: active ? "2027-01-30T12:00:00Z" : null,
        },
        error: null,
      };
    }
    if (fn === "rotate_calendar_feed_token") {
      const nextToken = active ? token2 : token1;
      active = true;
      last4 = nextToken.slice(-4);
      if (typeof args?.p_include_invited === "boolean") {
        includeInvited = args.p_include_invited;
      }
      return {
        data: {
          token: nextToken,
          token_last4: last4,
          include_invited: includeInvited,
          rotated_at: "2027-01-30T12:00:00Z",
        },
        error: null,
      };
    }
    if (fn === "update_calendar_feed_preferences") {
      includeInvited = Boolean(args?.p_include_invited);
      return {
        data: {
          active,
          token_last4: last4,
          include_invited: includeInvited,
          rotated_at: "2027-01-30T12:00:00Z",
        },
        error: null,
      };
    }
    if (fn === "revoke_calendar_feed_token") {
      active = false;
      last4 = null;
      return { data: { active: false }, error: null };
    }
    return { data: null, error: null };
  });

  await render(provider(<CalendarSyncPage />));
  const createButton = await screen.findByRole("button", {
    name: "Create calendar link",
  });
  await fireEvent.press(createButton);

  expect(await screen.findByLabelText("Calendar subscription link")).toBeTruthy();
  const field = screen.getByLabelText("Calendar subscription link");
  expect(field.props.value).toBe(
    `https://pool.example.supabase.co/functions/v1/calendar-feed?token=${token1}`,
  );

  await fireEvent.press(screen.getByRole("button", { name: "Copy calendar link" }));
  await waitFor(() =>
    expect(mockSetString).toHaveBeenCalledWith(
      `https://pool.example.supabase.co/functions/v1/calendar-feed?token=${token1}`,
    ),
  );

  await fireEvent.press(
    screen.getByRole("checkbox", {
      name: "Include rides you haven’t replied to yet",
    }),
  );
  await fireEvent.press(screen.getByRole("button", { name: "Save preference" }));
  await waitFor(() =>
    expect(mockRpc).toHaveBeenCalledWith("update_calendar_feed_preferences", {
      p_include_invited: true,
    }),
  );

  await fireEvent.press(screen.getByRole("button", { name: "Replace link" }));
  await waitFor(() =>
    expect(screen.getByLabelText("Calendar subscription link").props.value).toBe(
      `https://pool.example.supabase.co/functions/v1/calendar-feed?token=${token2}`,
    ),
  );

  await fireEvent.press(screen.getByRole("button", { name: "Turn off calendar link" }));
  expect(
    await screen.findByRole("button", { name: "Create calendar link" }),
  ).toBeTruthy();
});

test("exportRideIcs writes a temporary .ics file and shares its URL on iOS", async () => {
  const originalOs = Platform.OS;
  Object.defineProperty(Platform, "OS", { configurable: true, value: "ios" });
  const shareSpy = jest
    .spyOn(Share, "share")
    .mockResolvedValue({ action: Share.sharedAction });

  try {
    const result = await exportRideIcs({
      id: "11111111-1111-1111-1111-111111111111",
      revision: 2,
      starts_at: "2027-01-30T15:00:00Z",
      ends_at: "2027-01-30T16:00:00Z",
      timezone: "UTC",
      direction: "return",
      pickup_summary: "North Fields",
      destination_summary: "Cedar Corner",
      cancelled_at: null,
      family_status: "driving",
      is_driver: true,
      has_driver: true,
    });

    expect(result.filename).toBe("pool-ride-2027-01-30.ics");
    expect(mockFileCreate).toHaveBeenCalledWith({ overwrite: true });
    expect(mockFileWrite).toHaveBeenCalledWith(result.ics);
    expect(shareSpy).toHaveBeenCalledWith({
      title: "North Fields → Cedar Corner",
      url: "file:///tmp/cache/pool-ride-2027-01-30.ics",
    });
  } finally {
    shareSpy.mockRestore();
    Object.defineProperty(Platform, "OS", { configurable: true, value: originalOs });
  }
});
