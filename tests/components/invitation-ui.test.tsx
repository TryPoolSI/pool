import {
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react-native";
import { Share } from "react-native";
import * as Clipboard from "expo-clipboard";
import { InviteForm } from "@/features/app/membership-form";
import { AcceptInvitation } from "@/features/app/invitations/accept-form";
import { membershipAction } from "@/services/membership-actions";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("@/services/membership-actions", () => ({
  membershipAction: jest.fn(),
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

beforeEach(() => {
  jest.clearAllMocks();
  client.clear();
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
