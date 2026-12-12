import { useState } from "react";
import { fireEvent, render, screen, within } from "@testing-library/react-native";
import { WhenFields } from "@/features/app/ride-form";
import type { RideState } from "@/lib/rides";
import type { CommandInput } from "@/services/fields";
import { CommandForm } from "@/ui/command-form";
import type { DateProps } from "@/ui/date-control";

jest.mock("@/services/ride-actions", () => ({ rideAction: jest.fn() }));
jest.mock("@/ui/date-control", () => {
  const { TextInput } =
    jest.requireActual<typeof import("react-native")>("react-native");
  return {
    DateControl: ({ label, value, disabled, onChange }: DateProps) => (
      <TextInput
        accessibilityLabel={label}
        value={value}
        editable={!disabled}
        onChangeText={onChange}
      />
    ),
  };
});

const date = "2027-11-07";
const repeated = { error: "That hour occurs twice when the clocks go back." };

function PlannerFields({
  action,
  timezone = "America/Denver",
}: {
  action: (values: CommandInput) => Promise<RideState>;
  timezone?: string;
}) {
  const [repeatedHour, setRepeatedHour] = useState(false);
  return (
    <CommandForm
      action={action}
      label="Create ride"
      onResult={(result) => {
        if (result.error?.includes("occurs twice")) setRepeatedHour(true);
      }}
    >
      <WhenFields
        initialDate={date}
        repeatedHour={repeatedHour}
        timezone={timezone}
      />
    </CommandForm>
  );
}

const fill = (label: string, value: string) =>
  fireEvent.changeText(screen.getByLabelText(label, { exact: true }), value);
const submit = () =>
  fireEvent.press(screen.getByRole("button", { name: "Create ride" }));
const radio = (group: string, name: string) =>
  within(screen.getByLabelText(group, { exact: true })).getByRole("radio", {
    name,
  });

function expectNoOccurrenceFields() {
  expect(screen.queryByLabelText("Pickup hour", { exact: true })).toBeNull();
  expect(screen.queryByLabelText("Drop-off hour", { exact: true })).toBeNull();
}

function expectNoChoice(group: string) {
  expect(radio(group, "Earlier hour")).not.toBeChecked();
  expect(radio(group, "Later hour")).not.toBeChecked();
}

test("an untouched fall-back retry submits an empty pickup choice", async () => {
  const action = jest.fn().mockResolvedValue(repeated);
  await render(<PlannerFields action={action} />);
  await fill("Pickup", "01:15");
  await fill("Drop-off", "02:00");
  expectNoOccurrenceFields();

  await submit();
  expect(screen.getByRole("alert")).toHaveTextContent(/occurs twice/);
  expect(action).toHaveBeenNthCalledWith(1, {
    date,
    starts_time: "01:15",
    ends_time: "02:00",
  });
  await submit();
  expect(action).toHaveBeenNthCalledWith(2, {
    date,
    starts_time: "01:15",
    ends_time: "02:00",
    start_occurrence: "",
  });
  expect(screen.getByRole("alert")).toHaveTextContent(/occurs twice/);
  expectNoChoice("Pickup hour");
  expect(screen.queryByLabelText("Drop-off hour", { exact: true })).toBeNull();
});

test("a backwards-time error leaves both choices available for correction", async () => {
  const action = jest.fn()
    .mockResolvedValueOnce(repeated)
    .mockResolvedValueOnce({ error: "Drop-off has to be after pickup." })
    .mockResolvedValueOnce({ message: "Ride created" });
  await render(<PlannerFields action={action} />);
  await fill("Pickup", "01:45");
  await fill("Drop-off", "01:15");
  await submit();
  await fireEvent.press(radio("Pickup hour", "Later hour"));
  await fireEvent.press(radio("Drop-off hour", "Earlier hour"));

  // Committing the same values is how the native picker behaves on Done.
  await fill("Date", date);
  await fill("Pickup", "01:45");
  await fill("Drop-off", "01:15");
  await submit();
  const draft = { date, starts_time: "01:45", ends_time: "01:15" };
  expect(action).toHaveBeenNthCalledWith(2, {
    ...draft,
    start_occurrence: "later",
    end_occurrence: "earlier",
  });
  expect(screen.getByRole("alert")).toHaveTextContent("Drop-off has to be after pickup.");
  expect(radio("Pickup hour", "Later hour")).toBeChecked();
  expect(radio("Drop-off hour", "Earlier hour")).toBeChecked();

  await fireEvent.press(radio("Pickup hour", "Earlier hour"));
  await fireEvent.press(radio("Drop-off hour", "Later hour"));
  await submit();
  expect(action).toHaveBeenNthCalledWith(3, {
    ...draft,
    start_occurrence: "earlier",
    end_occurrence: "later",
  });
});

test("clock edits revoke the changed endpoints' choices, including auto-filled drop-off", async () => {
  const action = jest.fn().mockResolvedValue(repeated);
  await render(<PlannerFields action={action} />);
  await fill("Pickup", "01:15");
  await submit();
  await fireEvent.press(radio("Pickup hour", "Earlier hour"));
  await fireEvent.press(radio("Drop-off hour", "Later hour"));
  await fill("Pickup", "01:20");
  expect(screen.getByLabelText("Drop-off", { exact: true })).toHaveDisplayValue("01:50");
  expectNoChoice("Pickup hour");
  expectNoChoice("Drop-off hour");
  await fill("Pickup", "01:15");
  expectNoChoice("Pickup hour");
  expectNoChoice("Drop-off hour");

  await fireEvent.press(radio("Pickup hour", "Earlier hour"));
  await fireEvent.press(radio("Drop-off hour", "Later hour"));
  await fill("Drop-off", "01:50");
  expect(radio("Pickup hour", "Earlier hour")).toBeChecked();
  expectNoChoice("Drop-off hour");
  await fill("Drop-off", "01:45");
  expectNoChoice("Drop-off hour");
  await fireEvent.press(radio("Drop-off hour", "Later hour"));
  await fill("Pickup", "01:20");
  expectNoChoice("Pickup hour");
  expect(radio("Drop-off hour", "Later hour")).toBeChecked();
});

test("date and zone changes discard choices, and gap drafts hide them", async () => {
  const action = jest.fn().mockResolvedValue(repeated);
  const { rerender } = await render(<PlannerFields action={action} />);
  await fill("Pickup", "01:15");
  await submit();
  await fireEvent.press(radio("Pickup hour", "Earlier hour"));
  await fireEvent.press(radio("Drop-off hour", "Later hour"));
  await fill("Date", "2027-11-08");
  expectNoOccurrenceFields();
  await fill("Date", date);
  expectNoChoice("Pickup hour");
  expectNoChoice("Drop-off hour");

  await fireEvent.press(radio("Pickup hour", "Earlier hour"));
  await fireEvent.press(radio("Drop-off hour", "Later hour"));
  await rerender(<PlannerFields action={action} timezone="America/Chicago" />);
  expectNoChoice("Pickup hour");
  expectNoChoice("Drop-off hour");
  await rerender(<PlannerFields action={action} />);
  expectNoChoice("Pickup hour");
  expectNoChoice("Drop-off hour");

  await fill("Date", "2027-03-14");
  await fill("Pickup", "02:30");
  expectNoOccurrenceFields();
});

test("overnight seeds evaluate each date and submit full local endpoints", async () => {
  const action = jest.fn().mockResolvedValue({ message: "Ride created" });
  await render(
    <CommandForm action={action} label="Create ride">
      <WhenFields
        initialDate="2027-11-06"
        initialTimes={{ pickup: { date: "2027-11-06", time: "23:45" }, dropoff: { date, time: "01:30" } }}
        timezone="America/Denver"
        repeatedHour
      />
    </CommandForm>,
  );
  expect(screen.queryByLabelText("Pickup hour", { exact: true })).toBeNull();
  expectNoChoice("Drop-off hour");
  await fireEvent.press(radio("Drop-off hour", "Later hour"));
  await fill("Pickup date", "2027-11-05");
  await fill("Pickup", "23:30");
  expect(screen.getByLabelText("Drop-off")).toHaveDisplayValue("01:30");
  expect(radio("Drop-off hour", "Later hour")).toBeChecked();
  await submit();
  expect(action).toHaveBeenCalledWith(expect.objectContaining({
    starts_local: "2027-11-05T23:30", ends_local: "2027-11-07T01:30", end_occurrence: "later",
  }));
  await fill("Drop-off date", "2027-11-08");
  await fill("Drop-off date", date);
  expectNoChoice("Drop-off hour");
});
