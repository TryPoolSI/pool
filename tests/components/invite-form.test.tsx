import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { InviteForm } from "@/features/app/membership-form";
import type { MembershipState } from "@/lib/membership";
import { membershipAction } from "@/services/membership-actions";

jest.mock("@/services/membership-actions", () => ({
  membershipAction: jest.fn(),
}));

const sendInvitation = jest.mocked(membershipAction);
const email = "pat@example.test";
const scopeId = "test-scope";

beforeEach(() => sendInvitation.mockReset());

test.each(["guardian", "circle"] as const)(
  "the %s invite confirms sending without exposing an acceptance link",
  async (kind) => {
    const request = Promise.withResolvers<MembershipState>();
    sendInvitation.mockReturnValueOnce(request.promise);
    await render(<InviteForm kind={kind} scopeId={scopeId} />);
    await fireEvent.changeText(screen.getByLabelText("Their email"), email);
    await fireEvent.press(screen.getByRole("button", { name: "Send invitation" }));

    expect(sendInvitation).toHaveBeenCalledWith({}, {
      command: "create-invitation",
      kind,
      scope_id: scopeId,
      email,
    });
    expect(screen.getByRole("button", { name: "Sending…" })).toBeDisabled();
    expect(screen.queryByText("Invitation sent")).toBeNull();

    await act(async () => request.resolve({ email, message: "Invitation sent" }));
    expect(screen.getByRole("heading", { name: "Invitation sent" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(
      `Pool emailed ${email}. The invitation is pending until they accept.`,
    );
    expect(screen.queryByLabelText("Invitation link")).toBeNull();
    expect(screen.queryByRole("button", { name: "Copy invitation link" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Send invitation" })).toBeNull();

    await fireEvent.press(screen.getByRole("button", { name: "Invite someone else" }));
    expect(screen.getByLabelText("Their email")).toHaveDisplayValue("");
    expect(screen.queryByRole("status")).toBeNull();
  },
);

test("an unconfirmed send retains the email and an already pending invite stays pending", async () => {
  const error = "Pool couldn’t confirm the email was sent. Try again with the same address.";
  const message = `An invitation is already pending for ${email}.`;
  sendInvitation
    .mockResolvedValueOnce({ error })
    .mockResolvedValueOnce({ email, message, alreadyPending: true });
  await render(<InviteForm kind="guardian" scopeId={scopeId} />);
  await fireEvent.changeText(screen.getByLabelText("Their email"), email);
  await fireEvent.press(screen.getByRole("button", { name: "Send invitation" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(error);
  expect(screen.getByLabelText("Their email")).toHaveDisplayValue(email);
  expect(screen.queryByText("Invitation sent")).toBeNull();

  await fireEvent.press(screen.getByRole("button", { name: "Send invitation" }));
  expect(await screen.findByRole("status")).toHaveTextContent(message);
  expect(screen.getByRole("heading", { name: "Invitation pending" })).toBeVisible();
  expect(screen.queryByText("Invitation sent")).toBeNull();
  expect(sendInvitation.mock.calls[0]).toEqual(sendInvitation.mock.calls[1]);
});
