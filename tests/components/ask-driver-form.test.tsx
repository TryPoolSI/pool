import { act, fireEvent, render, screen } from "@testing-library/react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { ActionDialog } from "@/features/app/action-dialog";
import {
  AskDriverForm,
  type DriverOption,
} from "@/features/app/ride-vehicles";
import { newRequestId } from "@/lib/request-id";
import { createClient } from "@/lib/supabase/client";
import { CommandForm } from "@/ui/command-form";
import { Field } from "@/ui/elements";
import { ToastProvider } from "@/ui/toast";

jest.mock("@/lib/request-id", () => ({ newRequestId: jest.fn() }));
jest.mock("@/lib/supabase/client", () => ({ createClient: jest.fn() }));
jest.mock("@/services/cache", () => ({ revalidatePath: jest.fn() }));
jest.mock("@/services/session", () => ({
  useSession: () => ({ user: null }),
}));
jest.mock("@/ui/keyboard-input", () => jest.requireActual("@/ui/keyboard-input.web"));

const id = (number: number) =>
  `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const alex: DriverOption = {
  driver_id: id(1),
  driver_family_id: id(2),
  vehicle_id: id(3),
  display_name: "Alex Driver",
  vehicle_label: "Alex car",
  vehicle_version: 1,
  passenger_seats: 3,
};
const blake: DriverOption = {
  ...alex,
  driver_id: id(4),
  driver_family_id: id(5),
  vehicle_id: id(6),
  display_name: "Blake Driver",
  vehicle_label: "Blake car",
};
const renamedBlake = {
  ...blake,
  vehicle_label: "Renamed Blake car",
  vehicle_version: 2,
};
const rideFields = { ride_id: id(7), family_id: id(8), revision: "1" };
const replacementFields = {
  mode: "optional_swap",
  deadline: "2030-01-01T10:00:00Z",
  original_assignment_id: id(9),
  original_assignment_revision: "1",
};
const originalRequest = id(10);
const newAttempt = id(11);
const success = { data: originalRequest, error: null };
const conflict = {
  data: null,
  error: { code: "PT409", message: "stale_vehicle" },
};
const rpc = jest.fn<Promise<typeof success | typeof conflict>, [
  string,
  Record<string, unknown>,
]>();
const requestId = jest.mocked(newRequestId);
const picker = () => screen.getByTestId("field-driver_choice");
const button = (name: string) => screen.getByRole("button", { name });
const noCars =
  "Nobody else in this circle has a car with a seat for every rider yet.";
const chooseAgain =
  "That driver and car are no longer available. Choose a driver and car to continue.";
const staleRide =
  "Someone else just changed this ride. You’re seeing the latest now, so try again.";

function optionLabel(option: DriverOption) {
  return `${option.display_name} · ${option.vehicle_label} · ${option.passenger_seats} seats`;
}

async function choose(option: DriverOption) {
  await fireEvent.press(picker());
  await fireEvent.press(button(optionLabel(option)));
}

type Command = Parameters<typeof AskDriverForm>[0]["command"];

function fixture(command: Command, options: DriverOption[]) {
  const replacement = command === "requestReplacement";
  return (
    <SafeAreaInsetsContext.Provider
      value={{ top: 0, right: 0, bottom: 0, left: 0 }}
    >
      <ToastProvider>
        <ActionDialog
          title={replacement ? "Ask someone else to drive" : "Ask someone else"}
          initialOpen
        >
          <AskDriverForm
            command={command}
            fields={
              replacement ? { ...rideFields, ...replacementFields } : rideFields
            }
            options={options}
            outcome={(name) =>
              replacement
                ? `Casey keeps driving until ${name} says yes.`
                : `The ride is set as soon as ${name} says yes.`
            }
          />
        </ActionDialog>
      </ToastProvider>
    </SafeAreaInsetsContext.Provider>
  );
}

beforeEach(() => {
  rpc.mockReset().mockResolvedValue(success);
  requestId.mockReset().mockReturnValueOnce(originalRequest).mockReturnValue(newAttempt);
  jest.mocked(createClient).mockReturnValue({
    auth: {
      getUser: async () => ({
        data: {
          user: { email: "guardian@example.test", email_confirmed_at: "confirmed" },
        },
        error: null,
      }),
    },
    rpc,
  } as unknown as ReturnType<typeof createClient>);
});

describe.each([
  { command: "proposeDriver", rpcName: "propose_driver", title: "Ask someone else" },
  {
    command: "requestReplacement",
    rpcName: "request_replacement",
    title: "Ask someone else to drive",
  },
] as const)("$command", ({ command, rpcName, title }) => {
  test("keeps the chosen car after a version update and submits its latest version", async () => {
    const { rerender } = await render(fixture(command, [alex, blake]));
    expect(button("Ask Alex to drive")).toBeEnabled();
    await choose(blake);
    const originalPicker = picker();

    // Alex remains first after the update, so a fallback would ask Alex.
    await rerender(fixture(command, [alex, renamedBlake]));
    expect(picker()).toBe(originalPicker);
    expect(picker()).toHaveAccessibilityValue({ text: optionLabel(renamedBlake) });
    await fireEvent.press(button("Ask Blake to drive"));
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith(rpcName, {
      p_id: originalRequest,
      p_ride_id: rideFields.ride_id,
      p_family_id: rideFields.family_id,
      p_revision: 1,
      p_driver_id: blake.driver_id,
      p_driver_family_id: blake.driver_family_id,
      p_vehicle_id: blake.vehicle_id,
      p_vehicle_version: 2,
      ...(command === "requestReplacement" && {
        p_mode: replacementFields.mode,
        p_deadline: "2030-01-01T10:00:00.000Z",
        p_original_assignment_id: replacementFields.original_assignment_id,
        p_original_assignment_revision: 1,
      }),
    });
    expect(screen.getByTestId("toast")).toHaveTextContent("Request sent");
    expect(screen.queryByRole("dialog", { name: title })).toBeNull();
  });

  test("blocks a lost choice and keeps the attempt through correction, retries and a pending refresh", async () => {
    const firstRequest = Promise.withResolvers<typeof conflict>();
    rpc.mockReturnValueOnce(firstRequest.promise);
    const { rerender } = await render(fixture(command, [alex, blake]));
    await choose(blake);
    await fireEvent.press(button("Ask Blake to drive"));
    const originalPicker = picker();

    await rerender(fixture(command, [alex]));
    expect(picker()).toBe(originalPicker);
    expect(button("Saving…")).toBeDisabled();
    await act(async () => firstRequest.resolve(conflict));
    expect(screen.getByText(staleRide)).toBeVisible();
    expect(picker()).toBeEnabled();
    expect(picker()).toHaveAccessibilityValue({ text: "Choose a driver and car" });
    expect(screen.getByText(chooseAgain)).toBeVisible();
    expect(button("Ask to drive")).toBeDisabled();
    await fireEvent.press(button("Ask to drive"));
    expect(rpc).toHaveBeenCalledTimes(1);

    await choose(alex);
    expect(picker()).toBe(originalPicker);
    expect(button("Ask Alex to drive")).toBeEnabled();
    rpc.mockResolvedValueOnce(conflict);
    await fireEvent.press(button("Ask Alex to drive"));
    expect(rpc).toHaveBeenNthCalledWith(2, rpcName, expect.objectContaining({
      p_id: originalRequest,
      p_driver_id: alex.driver_id,
    }));
    const pending = Promise.withResolvers<typeof success>();
    rpc.mockReturnValueOnce(pending.promise);
    await fireEvent.press(button("Ask Alex to drive"));
    expect(rpc.mock.calls[2]).toEqual(rpc.mock.calls[1]);

    await rerender(fixture(command, []));
    expect(screen.getByText(noCars)).toBeVisible();
    expect(button("Saving…")).toBeDisabled();
    // Both the old choice and an alternative return before this request settles.
    await rerender(fixture(command, [alex, blake]));
    expect(picker()).toHaveAccessibilityValue({ text: "Choose a driver and car" });
    expect(button("Saving…")).toBeDisabled();
    await fireEvent.press(button("Saving…"));
    expect(rpc).toHaveBeenCalledTimes(3);
    expect(requestId).toHaveBeenCalledTimes(1);

    await act(async () => pending.resolve(success));
    expect(screen.getByTestId("toast")).toHaveTextContent("Request sent");
    expect(screen.queryByRole("dialog", { name: title })).toBeNull();

    await fireEvent.press(button(title));
    await fireEvent.press(button("Ask Alex to drive"));
    expect(rpc).toHaveBeenNthCalledWith(4, rpcName, expect.objectContaining({
      p_id: newAttempt,
      p_driver_id: alex.driver_id,
    }));
  });
});

test("defaults once from a fresh empty list and keeps that choice through reorder", async () => {
  const { rerender } = await render(fixture("proposeDriver", []));
  expect(screen.getByText(noCars)).toBeVisible();
  const originalFormOutcome = screen.getByTestId("form-outcome");
  expect(screen.queryByRole("button", { name: /^Ask(?: .+)? to drive$/ })).toBeNull();
  expect(screen.queryByTestId("field-driver_choice")).toBeNull();

  await rerender(fixture("proposeDriver", [alex]));
  expect(screen.getByText("Alex Driver would drive the Alex car.")).toBeVisible();
  expect(screen.getByTestId("form-outcome")).toBe(originalFormOutcome);
  expect(screen.queryByTestId("field-driver_choice")).toBeNull();
  expect(button("Ask Alex to drive")).toBeEnabled();

  await rerender(fixture("proposeDriver", [alex, blake]));
  const originalPicker = picker();
  await rerender(fixture("proposeDriver", [blake, alex]));
  expect(picker()).toBe(originalPicker);
  expect(picker()).toHaveAccessibilityValue({ text: optionLabel(alex) });
  await rerender(fixture("proposeDriver", [alex]));
  expect(picker()).toBe(originalPicker);
  expect(picker()).toHaveAccessibilityValue({ text: optionLabel(alex) });
  expect(button("Ask Alex to drive")).toBeEnabled();
});

test.each(["disabled", "hidden"] as const)(
  "a %s submit button also blocks submission with Enter",
  async (submitState) => {
    const action = jest.fn().mockResolvedValue(undefined);
    const form = (state?: typeof submitState) => (
      <CommandForm action={action} label="Save" submitState={state}>
        <Field name="example" defaultValue="draft" />
      </CommandForm>
    );
    const { rerender } = await render(form(submitState));
    const field = screen.getByTestId("field-example");
    expect(field).toBeEnabled();
    await fireEvent(field, "submitEditing");
    expect(action).not.toHaveBeenCalled();
    await rerender(form());
    await fireEvent(field, "submitEditing");
    expect(action).toHaveBeenCalledWith({ example: "draft" });
  },
);
