import {
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react-native";
import { AccessibilityInfo, Share } from "react-native";
import * as Clipboard from "expo-clipboard";
import * as SecureStore from "expo-secure-store";
import { router } from "expo-router";
import { InviteForm } from "@/features/app/membership-form";
import { AcceptInvitation } from "@/features/app/invitations/accept-form";
import {
  PasteInvitation,
  invitationReadyMessage,
} from "@/features/auth/sign-in/paste-invitation";
import SignUp from "@/features/auth/sign-up/page";
import { membershipAction } from "@/services/membership-actions";
import { rememberInvitation } from "@/services/invitation-link";
import { signUp } from "@/services/auth";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("@/services/membership-actions", () => ({
  membershipAction: jest.fn(),
}));

jest.mock("@/services/auth", () => ({
  ...jest.requireActual("@/services/auth"),
  signUp: jest.fn(),
}));

jest.mock("@/services/session", () => ({
  useSession: () => ({
    user: { id: "user-1", email: "user1@example.test" },
    ready: true,
    error: null,
  }),
}));

jest.mock("@/lib/supabase/client", () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({
          abortSignal: () => ({
            maybeSingle: async () => ({ data: null }),
          }),
        }),
      }),
    }),
  }),
}));

const client = new QueryClient({
  defaultOptions: { queries: { retry: false, gcTime: Infinity } },
});

const storedValues = new Map<string, string>();

beforeEach(async () => {
  jest.clearAllMocks();
  client.clear();
  storedValues.clear();
  (router as { setParams?: jest.Mock }).setParams = jest.fn();
  jest
    .mocked(SecureStore.getItemAsync)
    .mockImplementation(async (key) => storedValues.get(key) ?? null);
  jest
    .mocked(SecureStore.setItemAsync)
    .mockImplementation(async (key, value) => {
      storedValues.set(key, value);
    });
  jest.mocked(SecureStore.deleteItemAsync).mockImplementation(async (key) => {
    storedValues.delete(key);
  });
  await rememberInvitation("");
});

afterEach(() => {
  client.clear();
});

test("InviteForm creates shareable code and link with copy and device share fallback", async () => {
  const token = "d".repeat(64);
  jest.mocked(membershipAction).mockResolvedValueOnce({
    token,
    code: "JOIN-7K9M-P2WX-Q4TR",
    kind: "guardian",
    message: "Shareable invitation ready.",
  });
  const shareSpy = jest
    .spyOn(Share, "share")
    .mockRejectedValueOnce(new Error("Share is not supported in this browser"));

  await render(
    <QueryClientProvider client={client}>
      <InviteForm kind="guardian" scopeId="11111111-1111-1111-1111-111111111111" />
    </QueryClientProvider>,
  );

  await fireEvent.press(
    screen.getByRole("button", { name: "Create code & link" }),
  );

  await waitFor(() =>
    expect(screen.getByLabelText("Invitation code").props.value).toBe(
      "JOIN-7K9M-P2WX-Q4TR",
    ),
  );
  expect(screen.getByLabelText("Invitation link").props.value).toContain(
    `#token=${token}`,
  );

  await fireEvent.press(screen.getByRole("button", { name: "Copy code" }));
  expect(Clipboard.setStringAsync).toHaveBeenCalledWith(
    "JOIN-7K9M-P2WX-Q4TR",
  );

  await fireEvent.press(screen.getByRole("button", { name: "Share" }));
  await waitFor(() => expect(shareSpy).toHaveBeenCalledTimes(1));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Invite text copied" }),
    ).toBeTruthy(),
  );
  shareSpy.mockRestore();
});

test("AcceptInvitation rejects personal codes as join grants and shows inviter attribution for valid codes", async () => {
  jest.mocked(membershipAction).mockResolvedValueOnce({
    preview: {
      kind: "guardian",
      name: "Oak Family",
      inviterName: "Alex Rivera",
      expires: "2026-12-20T00:00:00.000Z",
    },
  });

  await render(
    <QueryClientProvider client={client}>
      <AcceptInvitation family={null} membershipReady={true} />
    </QueryClientProvider>,
  );

  await fireEvent.changeText(
    screen.getByLabelText("Invitation code or link"),
    "POOL-8N3V-K5RT-W9HY",
  );
  await fireEvent.press(
    screen.getByRole("button", { name: "Check invitation" }),
  );
  expect(membershipAction).not.toHaveBeenCalled();
  expect(screen.getByRole("alert")).toHaveTextContent(
    /personal code, not an invitation code/,
  );

  await fireEvent.changeText(
    screen.getByLabelText("Invitation code or link"),
    "join 7k9m p2wx q4tr",
  );
  await fireEvent.press(
    screen.getByRole("button", { name: "Check invitation" }),
  );

  await waitFor(() =>
    expect(screen.getByText("Join family: Oak Family")).toBeTruthy(),
  );
  expect(screen.getByText("Invited by Alex Rivera")).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Join Oak Family" }),
  ).toBeTruthy();
});

test("PasteInvitation announces ready status after valid save and hides status on invalid or failed saves", async () => {
  const announceSpy = jest
    .spyOn(AccessibilityInfo, "announceForAccessibility")
    .mockImplementation(() => {});
  const setParams = (router as { setParams: jest.Mock }).setParams;

  await render(<PasteInvitation />);
  await fireEvent.press(
    screen.getByRole("button", { name: "Have an invitation code or link?" }),
  );

  // Personal code fails without saving or closing.
  await fireEvent.changeText(
    screen.getByLabelText("Invitation code or link"),
    "POOL-8N3V-K5RT-W9HY",
  );
  await fireEvent.press(
    screen.getByRole("button", { name: "Use invitation" }),
  );
  expect(screen.getByRole("alert")).toHaveTextContent(
    /personal code, not an invitation code/,
  );
  expect(screen.queryByRole("status")).toBeNull();
  expect(setParams).not.toHaveBeenCalled();

  // Failed storage save surfaces an error without confirming readiness.
  jest
    .mocked(SecureStore.setItemAsync)
    .mockRejectedValueOnce(new Error("storage unavailable"));
  await fireEvent.changeText(
    screen.getByLabelText("Invitation code or link"),
    "join 7k9m p2wx q4tr",
  );
  await fireEvent.press(
    screen.getByRole("button", { name: "Use invitation" }),
  );
  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent(
      /couldn’t keep that invitation/,
    ),
  );
  expect(screen.queryByRole("status")).toBeNull();
  expect(setParams).not.toHaveBeenCalled();

  // Successful save closes the paste control and keeps the accessible status visible.
  await fireEvent.press(
    screen.getByRole("button", { name: "Use invitation" }),
  );
  await waitFor(() =>
    expect(screen.queryByLabelText("Invitation code or link")).toBeNull(),
  );
  expect(setParams).toHaveBeenCalledWith({ next: "/app/invitations" });
  expect(screen.getByRole("status")).toHaveTextContent(invitationReadyMessage);
  expect(announceSpy).toHaveBeenCalledWith(invitationReadyMessage);

  // An invalid replacement clears the saved invitation and removes the ready confirmation.
  await fireEvent.press(
    screen.getByRole("button", { name: "Have an invitation code or link?" }),
  );
  await fireEvent.changeText(
    screen.getByLabelText("Invitation code or link"),
    "not-an-invite",
  );
  await fireEvent.press(
    screen.getByRole("button", { name: "Use invitation" }),
  );
  await waitFor(() =>
    expect(screen.getByRole("alert")).toHaveTextContent(
      /isn’t a valid Pool invitation code or link/,
    ),
  );
  expect(screen.queryByRole("status")).toBeNull();
  announceSpy.mockRestore();
});

test("SignUp explains verification and returning to the invite when a saved invitation is present", async () => {
  jest
    .mocked(signUp)
    .mockResolvedValueOnce({ message: "Check your email for a confirmation link." });

  const empty = await render(<SignUp />);
  expect(screen.queryByRole("status")).toBeNull();
  await empty.unmount();

  await rememberInvitation("JOIN-7K9M-P2WX-Q4TR");
  await render(<SignUp />);

  expect(screen.getByRole("status")).toHaveTextContent(
    /Invitation saved\. Create your account, confirm your email, then sign in to return to your invitation\./,
  );

  await fireEvent.changeText(
    screen.getByLabelText("Email address"),
    "newcomer@example.test",
  );
  await fireEvent.changeText(
    screen.getByLabelText("Password"),
    "long-enough-password",
  );
  await fireEvent.press(
    screen.getByRole("checkbox", { name: "I am at least 18 years old." }),
  );
  await fireEvent.press(
    screen.getByRole("button", { name: "Create account" }),
  );

  await waitFor(() =>
    expect(screen.getByText("Check your inbox")).toBeTruthy(),
  );
  expect(screen.getByRole("status")).toHaveTextContent(
    "Check your email at newcomer@example.test for a confirmation link.",
  );
  expect(
    screen.getByText(
      "Your invitation is saved. Confirm your email, then sign in to return to your invitation.",
    ),
  ).toBeTruthy();
});
