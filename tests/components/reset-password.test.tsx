import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react-native";
import ResetPassword from "@/features/auth/reset-password/page";
import SignIn from "@/features/auth/sign-in/page";
import { createClient, createRecoveryClient } from "@/lib/supabase/client";
import { resetPassword } from "@/services/auth";
import { clearPendingRecoveryIdentity } from "@/services/recovery-context";
import { SessionProvider } from "@/services/session";
import { beginPendingSessionEnd } from "@/services/session-end";
import { queryClient } from "@/services/cache";

let mockPathname = "/reset-password";
let mockParams: Record<string, string | undefined> = {};

jest.mock("expo-router", () => {
  const { Text: RNText } = jest.requireActual("react-native");
  return {
    router: { push: jest.fn(), replace: jest.fn() },
    usePathname: () => mockPathname,
    useLocalSearchParams: () => mockParams,
    Redirect: ({
      href,
    }: {
      href: string | { pathname: string; params?: { message?: string } };
    }) => {
      const target =
        typeof href === "string"
          ? href
          : `${href.pathname}${href.params?.message ? `?message=${href.params.message}` : ""}`;
      return <RNText>{`REDIRECT:${target}`}</RNText>;
    },
    Link: RNText,
  };
});

jest.mock("@/services/auth", () => ({
  signIn: jest.fn(),
  signUp: jest.fn(),
  resendConfirmation: jest.fn(),
  requestRecovery: jest.fn(),
  resetPassword: jest.fn(),
  signOut: jest.fn(),
}));

jest.mock("@/services/cache", () => {
  const { QueryClient } = jest.requireActual("@tanstack/react-query");
  return {
    queryClient: new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    }),
  };
});

jest.mock("@/lib/supabase/client", () => ({
  createClient: jest.fn(),
  createRecoveryClient: jest.fn(),
}));
jest.mock("@react-native-community/netinfo", () => ({
  __esModule: true,
  default: { addEventListener: () => () => {} },
}));

afterEach(() => {
  queryClient.clear();
  clearPendingRecoveryIdentity();
  jest.mocked(resetPassword).mockReset();
  jest.mocked(createRecoveryClient).mockReset();
  mockPathname = "/reset-password";
  mockParams = {};
});

test("ResetPassword waits while sign-out is pending and redirects to warning when sign-out fails", async () => {
  let callback: (event: string, session: unknown) => void = () => {};
  let user: Record<string, unknown> | null = {
    id: "adult",
    email: "adult@example.test",
    email_confirmed_at: "2026-01-01T00:00:00Z",
    is_anonymous: false,
  };
  jest.mocked(createClient).mockReturnValue({
    auth: {
      getUser: async () => ({ data: { user }, error: null }),
      onAuthStateChange: (listener: typeof callback) => {
        callback = listener;
        return { data: { subscription: { unsubscribe: jest.fn() } } };
      },
      startAutoRefresh: jest.fn(),
      stopAutoRefresh: jest.fn(),
    },
  } as unknown as ReturnType<typeof createClient>);

  mockPathname = "/reset-password";
  await render(
    <SessionProvider>
      <ResetPassword />
    </SessionProvider>,
  );
  await waitFor(() =>
    expect(screen.getByText("Choose a new password")).toBeTruthy(),
  );

  // Simulate global sign-out failing after clearing the local session and emitting SIGNED_OUT.
  user = null;
  let pendingEnd!: ReturnType<typeof beginPendingSessionEnd>;
  await act(async () => {
    pendingEnd = beginPendingSessionEnd();
    callback("SIGNED_OUT", null);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  // Never redirect prematurely to success or /auth/error while signOut is still settling.
  expect(screen.getByText("Loading…")).toBeTruthy();
  expect(screen.queryByText(/REDIRECT:/)).toBeNull();

  // Settling with sign-out failure directs exclusively to the dedicated warning message.
  await act(async () => {
    pendingEnd.settle("password-updated-signout-unconfirmed");
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(
    screen.getByText(
      "REDIRECT:/sign-in?message=password-updated-signout-unconfirmed",
    ),
  ).toBeTruthy();
  expect(
    screen.queryByText("REDIRECT:/sign-in?message=password-updated"),
  ).toBeNull();
});

test("SignIn displays alert warning for password-updated-signout-unconfirmed without success copy", async () => {
  jest.mocked(createClient).mockReturnValue({
    auth: {
      getUser: async () => ({ data: { user: null }, error: null }),
      onAuthStateChange: () => ({
        data: { subscription: { unsubscribe: jest.fn() } },
      }),
      startAutoRefresh: jest.fn(),
      stopAutoRefresh: jest.fn(),
    },
  } as unknown as ReturnType<typeof createClient>);

  mockPathname = "/sign-in";
  mockParams = { message: "password-updated-signout-unconfirmed" };
  await render(
    <SessionProvider>
      <SignIn />
    </SessionProvider>,
  );
  const alert = await screen.findByRole("alert");
  expect(alert).toBeTruthy();
  expect(
    screen.getByText(
      /Password saved and this device signed out, but Pool couldn’t confirm that other sessions or connected agents were signed out/,
    ),
  ).toBeTruthy();
  expect(
    screen.queryByText("Password saved. Sign in with your new password."),
  ).toBeNull();
});

test("ResetPassword latches Account A identity and rejects submission after session switches to Account B", async () => {
  const realResetPassword = jest.requireActual("@/services/auth").resetPassword;
  jest.mocked(resetPassword).mockImplementation(realResetPassword);

  const userA = {
    id: "11111111-1111-4111-8111-111111111111",
    email: "a@example.test",
    email_confirmed_at: "2026-01-01T00:00:00Z",
    is_anonymous: false,
  };
  const userB = {
    id: "22222222-2222-4222-8222-222222222222",
    email: "b@example.test",
    email_confirmed_at: "2026-01-01T00:00:00Z",
    is_anonymous: false,
  };
  const sessionA = {
    user: userA,
    access_token: "token-a",
    refresh_token: "refresh-a",
  };
  const sessionB = {
    user: userB,
    access_token: "token-b",
    refresh_token: "refresh-b",
  };

  let currentUser = userA;
  let currentSession = sessionA;
  let authListener: (event: string, session: unknown) => void = () => {};
  const sharedSignOut = jest.fn();
  const sharedUpdateUser = jest.fn();
  const recoveryUpdateUser = jest.fn();
  const recoveryRpc = jest.fn();
  const recoverySignOut = jest.fn();

  jest.mocked(createClient).mockReturnValue({
    auth: {
      getUser: async () => ({ data: { user: currentUser }, error: null }),
      getSession: async () => ({ data: { session: currentSession } }),
      updateUser: sharedUpdateUser,
      signOut: sharedSignOut,
      onAuthStateChange: (listener: typeof authListener) => {
        authListener = listener;
        return { data: { subscription: { unsubscribe: jest.fn() } } };
      },
      startAutoRefresh: jest.fn(),
      stopAutoRefresh: jest.fn(),
    },
  } as unknown as ReturnType<typeof createClient>);

  jest.mocked(createRecoveryClient).mockReturnValue({
    auth: {
      setSession: jest.fn(),
      getUser: jest.fn(),
      updateUser: recoveryUpdateUser,
      signOut: recoverySignOut,
      dispose: jest.fn(),
    },
    rpc: recoveryRpc,
  } as unknown as ReturnType<typeof createRecoveryClient>);

  mockPathname = "/reset-password";
  await render(
    <SessionProvider>
      <ResetPassword />
    </SessionProvider>,
  );
  await waitFor(() =>
    expect(screen.getByText("Choose a new password")).toBeTruthy(),
  );

  // Switch shared storage and SessionProvider to Account B before submission.
  currentUser = userB;
  currentSession = sessionB;
  await act(async () => {
    authListener("SIGNED_IN", sessionB);
    await new Promise((resolve) => setTimeout(resolve, 20));
  });

  await fireEvent.changeText(
    screen.getByLabelText(/New password/),
    "Replacement-password-123!",
  );
  await fireEvent.changeText(
    screen.getByLabelText(/Confirm new password/),
    "Replacement-password-123!",
  );
  await fireEvent.press(
    screen.getByRole("button", { name: "Save new password" }),
  );

  await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
  expect(
    screen.getByText(
      /Your signed-in account changed before your password was saved/,
    ),
  ).toBeTruthy();
  expect(jest.mocked(resetPassword)).toHaveBeenCalledTimes(1);
  expect(jest.mocked(resetPassword).mock.calls[0][2]).toEqual({
    expectedUserId: userA.id,
  });
  expect(createRecoveryClient).not.toHaveBeenCalled();
  expect(sharedUpdateUser).not.toHaveBeenCalled();
  expect(sharedSignOut).not.toHaveBeenCalled();
  expect(recoveryUpdateUser).not.toHaveBeenCalled();
  expect(recoveryRpc).not.toHaveBeenCalled();
  expect(recoverySignOut).not.toHaveBeenCalled();
  expect(
    screen.queryByText("REDIRECT:/sign-in?message=password-updated"),
  ).toBeNull();
});
