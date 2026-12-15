import { fireEvent, render, screen } from "@testing-library/react-native";
import { Platform } from "react-native";
import * as Linking from "expo-linking";
import { OpenInMapsAction } from "@/features/app/open-in-maps";

const openURL = jest.spyOn(Linking, "openURL");
const originalOS = Platform.OS;

afterEach(() => {
  openURL.mockReset();
  Platform.OS = originalOS;
});

test("OpenInMapsAction opens Apple Maps on iOS with pickup and destination", async () => {
  Platform.OS = "ios";
  openURL.mockResolvedValue(true);

  await render(
    <OpenInMapsAction
      pickup="123 Cedar Corner Rd"
      destination="456 North Fields Way"
    />,
  );

  const link = screen.getByRole("link", { name: "Open in Maps" });
  await fireEvent.press(link);

  expect(openURL).toHaveBeenCalledTimes(1);
  const target = new URL(openURL.mock.calls[0][0]);
  expect(target.origin).toBe("https://maps.apple.com");
  expect(target.searchParams.get("saddr")).toBe("123 Cedar Corner Rd");
  expect(target.searchParams.get("daddr")).toBe("456 North Fields Way");
  expect(target.searchParams.get("dirflg")).toBe("d");
});

test("OpenInMapsAction opens Google Maps universal URL on Android", async () => {
  Platform.OS = "android";
  openURL.mockResolvedValue(true);

  await render(
    <OpenInMapsAction
      pickup="123 Cedar Corner Rd"
      destination="456 North Fields Way"
    />,
  );

  await fireEvent.press(screen.getByRole("link", { name: "Open in Maps" }));

  expect(openURL).toHaveBeenCalledTimes(1);
  const target = new URL(openURL.mock.calls[0][0]);
  expect(target.origin).toBe("https://www.google.com");
  expect(target.pathname).toBe("/maps/dir/");
  expect(target.searchParams.get("api")).toBe("1");
  expect(target.searchParams.get("origin")).toBe("123 Cedar Corner Rd");
  expect(target.searchParams.get("destination")).toBe("456 North Fields Way");
  expect(target.searchParams.get("travelmode")).toBe("driving");
});

test("OpenInMapsAction renders nothing when exact locations are absent", async () => {
  Platform.OS = "ios";
  await render(<OpenInMapsAction pickup={null} destination={undefined} />);
  expect(screen.queryByRole("link", { name: "Open in Maps" })).toBeNull();
  expect(openURL).not.toHaveBeenCalled();
});

test("OpenInMapsAction shows an accessible error if the device cannot open Maps", async () => {
  Platform.OS = "ios";
  openURL.mockRejectedValue(new Error("unavailable"));

  await render(
    <OpenInMapsAction
      pickup="123 Cedar Corner Rd"
      destination="456 North Fields Way"
    />,
  );

  await fireEvent.press(screen.getByRole("link", { name: "Open in Maps" }));
  expect(
    await screen.findByText("Couldn’t open Maps on this device."),
  ).toBeTruthy();
});
