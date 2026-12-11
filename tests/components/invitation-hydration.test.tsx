import {
  act,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react-native";
import { View } from "react-native";
import { AcceptInvitation } from "@/features/app/invitations/accept-form";
import type { MembershipState } from "@/lib/membership";
import { storage } from "@/lib/supabase/storage";
import { rememberInvitation } from "@/services/invitation-link";
import { membershipAction } from "@/services/membership-actions";

jest.mock("@/services/session", () => ({
  useSession: () => ({ user: null }),
}));
jest.mock("@/services/invitations", () => ({
  useOwnDisplayName: () => ({ data: "Jamie", isPending: false }),
}));
jest.mock("@/services/membership-actions", () => ({
  membershipAction: jest.fn(),
}));
jest.mock("@/lib/supabase/storage", () => ({
  storage: {
    getItem: jest.fn(),
    setItem: jest.fn(),
    removeItem: jest.fn(),
  },
}));

test("a cold read cannot replace an edited draft or a Check error, and live invites still work", async () => {
  const stored = Promise.withResolvers<string>();
  const empty = Promise.withResolvers<null>();
  const firstPreview = Promise.withResolvers<MembershipState>();
  const secondPreview = Promise.withResolvers<MembershipState>();
  jest
    .mocked(storage.getItem)
    .mockReturnValueOnce(stored.promise)
    .mockReturnValueOnce(empty.promise);
  jest
    .mocked(membershipAction)
    .mockImplementationOnce(async () => firstPreview.promise)
    .mockImplementationOnce(async () => secondPreview.promise);

  function forms(includeEmpty: boolean) {
    return (
      <>
        <View testID="draft">
          <AcceptInvitation family={null} membershipReady />
        </View>
        {includeEmpty && (
          <View testID="empty">
            <AcceptInvitation family={null} membershipReady />
          </View>
        )}
      </>
    );
  }
  const view = await render(forms(true));
  const draftForm = within(screen.getByTestId("draft"));
  const emptyForm = within(screen.getByTestId("empty"));
  const field = "Invitation code or link";
  const check = { name: "Check invitation" };
  const draft = "join 8n3v k5rt w9hy";
  await fireEvent.changeText(draftForm.getByLabelText(field), "join 8n3v");
  await fireEvent.changeText(draftForm.getByLabelText(field), draft);
  await fireEvent.press(emptyForm.getByRole("button", check));
  expect(draftForm.getByLabelText(field).props.value).toBe(draft);
  await act(async () => {
    stored.resolve("JOIN-7K9M-P2WX-Q4TR");
    empty.resolve(null);
  });

  expect(draftForm.getByLabelText(field).props.value).toBe(draft);
  expect(emptyForm.getByRole("alert")).toHaveTextContent(
    /enter an invitation code/i,
  );
  expect(membershipAction).not.toHaveBeenCalled();
  expect(storage.setItem).not.toHaveBeenCalled();
  await view.rerender(forms(false));

  await fireEvent.press(draftForm.getByRole("button", check));
  expect(membershipAction).toHaveBeenCalledTimes(1);
  expect(membershipAction).toHaveBeenNthCalledWith(
    1,
    {},
    {
      command: "preview-invitation-code",
      code: "JOIN-8N3V-K5RT-W9HY",
    },
  );

  const live = `pool:///app/invitations#token=${"c".repeat(64)}`;
  await act(async () => {
    await rememberInvitation(live);
  });
  expect(storage.setItem).toHaveBeenCalledTimes(2);
  expect(membershipAction).toHaveBeenCalledTimes(2);
  expect(membershipAction).toHaveBeenNthCalledWith(
    2,
    {},
    {
      command: "preview-invitation",
      token: "c".repeat(64),
    },
  );
  await act(async () => {
    secondPreview.resolve({
      preview: {
        kind: "guardian",
        name: "Current Family",
        inviterName: "Jamie",
        expires: "2026-12-20T00:00:00.000Z",
      },
    });
    firstPreview.resolve({ error: "Stale error" });
  });
  expect(draftForm.getByText("Join family: Current Family")).toBeTruthy();
  expect(draftForm.queryByText("Stale error")).toBeNull();
});
