import { QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react-native";
import type { ReactNode } from "react";
import { Linking } from "react-native";
import ConnectedAgentsPage from "@/features/app/account/connected-agents";
import ConnectedAgentsAuthorizePage from "@/features/app/account/connected-agents-authorize";
import { queryClient } from "@/services/cache";
import { mcpConsentContextKey } from "@/services/mcp-connections";

const mockRpc = jest.fn();
const mockAccount = "mcp-ui-test-user";
let mockParams: Record<string, string | undefined> = {};

jest.mock("expo-router", () => ({
  router: { push: jest.fn(), replace: jest.fn() },
  usePathname: () => "/app",
  useLocalSearchParams: () => mockParams,
  Link: jest.requireActual("react-native").Text,
}));

jest.mock("@/services/session", () => ({
  useSession: () => ({ user: { id: mockAccount }, ready: true, error: null }),
}));

jest.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    auth: {
      getUser: async () => ({
        data: {
          user: {
            id: mockAccount,
            email: "parent@example.test",
            is_anonymous: false,
            email_confirmed_at: "2026-01-01T00:00:00Z",
          },
        },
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
        then: (
          resolve: (val: unknown) => void,
          reject?: (err: unknown) => void,
        ) => Promise.resolve(mockRpc(...args)).then(resolve, reject),
      }),
    }),
  }),
}));

function provider(children: ReactNode) {
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

const validReqToken = "a1b2c3d4".repeat(8);

beforeEach(() => {
  queryClient.clear();
  queryClient.setDefaultOptions({
    queries: { retry: false, gcTime: Infinity },
    mutations: { retry: false, gcTime: Infinity },
  });
  mockRpc.mockReset();
  mockParams = { req: validReqToken };
  jest.spyOn(Linking, "openURL").mockResolvedValue(undefined);
});

afterEach(() => {
  jest.restoreAllMocks();
  queryClient.clear();
});

test("connected agents page displays active, pending, expired statuses, history truncation notice, and disconnect", async () => {
  let revoked = false;
  mockRpc.mockImplementation(async (fn: string) => {
    if (fn === "mcp_connections_overview") {
      return {
        data: {
          kill_switch_active: false,
          kill_switch_reason: "",
          eligible: true,
          ineligible_reason: null,
          history_truncated: true,
          connections: [
            {
              grant_id: "11111111-1111-4111-8111-111111111111",
              client_id: "pool-mcp-" + "1".repeat(32),
              client_name: "Parent Assistant",
              redirect_uri: "https://alpha.assistant.example/callback",
              scope: "schedule:read",
              created_at: "2026-12-21T12:00:00Z",
              expires_at: "2026-12-28T12:00:00Z",
              token_expires_at: "2026-12-21T13:00:00Z",
              code_expires_at: "2026-12-21T12:05:00Z",
              effective_expires_at: "2026-12-21T13:00:00Z",
              revoked_at: revoked ? "2026-12-21T13:00:00Z" : null,
              revoked_reason: revoked ? "user_revoked" : null,
              last_used_at: "2026-12-21T12:30:00Z",
              status: revoked ? "revoked" : "active",
              circles: [
                {
                  circle_id: "33333333-3333-4333-8333-333333333333",
                  circle_label: "Circle 1",
                  circle_name: "Soccer",
                  active: true,
                },
              ],
            },
            {
              grant_id: "22222222-2222-4222-8222-222222222222",
              client_id: "pool-mcp-" + "2".repeat(32),
              client_name: "Parent Assistant",
              redirect_uri: "https://beta.lookalike.example/callback",
              scope: "schedule:read",
              created_at: "2026-12-21T11:55:00Z",
              expires_at: "2026-12-28T11:55:00Z",
              token_expires_at: null,
              code_expires_at: "2026-12-21T12:00:00Z",
              effective_expires_at: "2026-12-21T12:00:00Z",
              revoked_at: null,
              revoked_reason: null,
              last_used_at: null,
              status: "pending",
              circles: [],
            },
            {
              grant_id: "33333333-3333-4333-8333-333333333333",
              client_id: "pool-mcp-" + "3".repeat(32),
              client_name: "Expired Assistant",
              redirect_uri: "http://127.0.0.1:4321/callback",
              scope: "schedule:read",
              created_at: "2026-12-20T12:00:00Z",
              expires_at: "2026-12-27T12:00:00Z",
              token_expires_at: "2026-12-20T13:00:00Z",
              code_expires_at: "2026-12-20T12:05:00Z",
              effective_expires_at: "2026-12-20T13:00:00Z",
              revoked_at: null,
              revoked_reason: null,
              last_used_at: null,
              status: "expired",
              circles: [],
            },
          ],
          audit_events: [
            {
              id: "99999999-9999-4999-8999-999999999999",
              grant_id: "11111111-1111-4111-8111-111111111111",
              event_kind: "schedule_read",
              outcome: "ok",
              detail_code: null,
              circle_count: 1,
              result_count: 2,
              window_days: 7,
              occurred_at: "2026-12-21T12:30:00Z",
            },
          ],
        },
        error: null,
      };
    }
    if (fn === "mcp_revoke_connection") {
      revoked = true;
      return { data: { revoked: true }, error: null };
    }
    return { data: null, error: null };
  });

  await render(provider(<ConnectedAgentsPage />));
  expect(await screen.findByText(/Registered callback origin: https:\/\/alpha\.assistant\.example/)).toBeTruthy();
  expect(screen.getByText(/Registered callback origin: https:\/\/beta\.lookalike\.example/)).toBeTruthy();
  expect(screen.getByText(/pool-mcp-11111111111111111111111111111111/)).toBeTruthy();
  expect(screen.getByText(/pool-mcp-22222222222222222222222222222222/)).toBeTruthy();
  expect(screen.getAllByText(/Unverified self-reported name: Parent Assistant/)).toHaveLength(2);
  expect(screen.getAllByText(/Pool has not verified this client’s identity or domain ownership/)).toHaveLength(3);
  expect(screen.queryByText(/Verified callback/)).toBeNull();
  expect(screen.getByText("Active")).toBeTruthy();
  expect(screen.getByText("Pending code exchange")).toBeTruthy();
  expect(screen.getByText("Access expired")).toBeTruthy();
  expect(
    screen.getByText(
      "Showing the 50 most recent expired or disconnected entries. All active and pending connections are always shown.",
    ),
  ).toBeTruthy();
  expect(screen.getByText("Circle 1 — Soccer")).toBeTruthy();
  expect(screen.getByText("Schedule read (2 rides, 7-day window)")).toBeTruthy();

  await fireEvent.press(screen.getAllByRole("button", { name: "Disconnect" })[0]);
  await waitFor(() =>
    expect(mockRpc).toHaveBeenCalledWith("mcp_revoke_connection", {
      p_grant_id: "11111111-1111-4111-8111-111111111111",
      p_reason: "user_revoked",
    }),
  );
  expect(await screen.findByText("Disconnected")).toBeTruthy();
});

test("authorize screen rejects non-opaque req links", async () => {
  mockParams = { req: "invalid" };
  await render(provider(<ConnectedAgentsAuthorizePage />));
  expect(
    screen.getByText(
      "This connection link is invalid or incomplete. Start again from your assistant.",
    ),
  ).toBeTruthy();
});

test("authorize screen resets selection on membership refetch change, handles PT409, and reports callback failure", async () => {
  mockParams = { req: validReqToken };
  let contextVersion = 1;
  let attempt = 0;
  mockRpc.mockImplementation(async (fn: string) => {
    if (fn === "mcp_pending_authorization") {
      return {
        data: {
          client_id: "pool-mcp-" + "0".repeat(32),
          client_name: "Parent Assistant",
          redirect_uri: "http://127.0.0.1:4321/callback",
          scope: "schedule:read",
          resource: "https://mcp.pool.example/mcp",
          state: "state-123",
          expires_at: "2026-12-21T14:10:00Z",
        },
        error: null,
      };
    }
    if (fn === "mcp_consent_context") {
      return {
        data: {
          kill_switch_active: false,
          kill_switch_reason: "",
          eligible: true,
          ineligible_reason: null,
          profile_name: "Pat",
          family: {
            family_id: "22222222-2222-4222-8222-222222222222",
            family_name: "Maple Family",
            family_period_id: "44444444-4444-4444-8444-444444444444",
            role: "owner",
          },
          circles: [
            {
              circle_id: "33333333-3333-4333-8333-333333333333",
              circle_name: "Soccer Circle",
              circle_period_id:
                contextVersion === 1
                  ? "55555555-5555-4555-8555-555555555555"
                  : "66666666-6666-4666-8666-666666666666",
            },
          ],
        },
        error: null,
      };
    }
    if (fn === "mcp_approve_authorization") {
      attempt += 1;
      if (attempt === 1) {
        return {
          data: null,
          error: { code: "PT409", message: "membership_changed" },
        };
      }
      return {
        data: {
          grant_id: "11111111-1111-4111-8111-111111111111",
          code: "a".repeat(64),
          redirect_uri: "http://127.0.0.1:4321/callback",
          state: "state-123",
          client_name: "Parent Assistant",
          expires_at: "2026-12-28T12:00:00Z",
          code_expires_at: "2026-12-21T12:05:00Z",
          circles: [
            {
              circle_id: "33333333-3333-4333-8333-333333333333",
              circle_label: "Circle 1",
            },
          ],
        },
        error: null,
      };
    }
    return { data: null, error: null };
  });

  await render(provider(<ConnectedAgentsAuthorizePage />));
  const approveButton = await screen.findByRole("button", {
    name: "Approve connection",
  });
  expect(screen.getByText(/Registered callback origin:/)).toBeTruthy();
  expect(screen.getByText(/Pool has not verified this client’s identity or domain ownership/)).toBeTruthy();
  expect(screen.queryByText(/Verified callback/)).toBeNull();
  expect(screen.getByText(/Unverified self-reported name:/)).toBeTruthy();
  expect(screen.getByText(`Client ID: pool-mcp-${"0".repeat(32)}`)).toBeTruthy();

  // Select circle and confirm adult, then simulate background refetch changing circle period.
  await fireEvent.press(screen.getByRole("checkbox", { name: "Soccer Circle" }));
  await fireEvent.press(
    screen.getByRole("checkbox", {
      name: "I confirm I am an adult member of this family approving this read-only connection.",
    }),
  );
  contextVersion = 2;
  await queryClient.refetchQueries({
    queryKey: mcpConsentContextKey(mockAccount),
    exact: true,
  });

  expect(
    await screen.findByText(
      "Your family or circle membership changed while you were reviewing this request. Review the updated circles and confirm again before approving.",
    ),
  ).toBeTruthy();

  // Clicking approve without re-confirming adult attestation fails validation.
  await fireEvent.press(approveButton);
  expect(
    await screen.findByText(
      "Confirm that you are an adult approving this read-only connection.",
    ),
  ).toBeTruthy();

  // Re-confirm and trigger PT409, then re-confirm again and verify Linking rejection surfaces feedback.
  await fireEvent.press(screen.getByRole("checkbox", { name: "Soccer Circle" }));
  await fireEvent.press(
    screen.getByRole("checkbox", {
      name: "I confirm I am an adult member of this family approving this read-only connection.",
    }),
  );
  await fireEvent.press(approveButton);
  expect(
    await screen.findByRole("button", { name: "Refresh circles" }),
  ).toBeTruthy();

  jest.spyOn(Linking, "openURL").mockRejectedValueOnce(new Error("blocked"));
  await fireEvent.press(screen.getByRole("checkbox", { name: "Soccer Circle" }));
  await fireEvent.press(
    screen.getByRole("checkbox", {
      name: "I confirm I am an adult member of this family approving this read-only connection.",
    }),
  );
  await fireEvent.press(approveButton);
  expect(
    await screen.findByText("Connection approved for Parent Assistant."),
  ).toBeTruthy();
  expect(
    await screen.findByText(
      "Pool couldn’t open your assistant automatically. Try again or return to your assistant manually.",
    ),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Return to Parent Assistant" }),
  ).toBeTruthy();
});
