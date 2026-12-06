import { act, renderHook, waitFor } from "@testing-library/react-native";
import * as Location from "expo-location";
import { AppState, type AppStateStatus } from "react-native";
import {
  publishRideLocation,
  startRideMapShare,
  stopRideMapShare,
} from "@/services/ride-map";
import { useRideLocationShare } from "@/features/app/use-ride-location-share";

jest.mock("expo-location", () => ({
  Accuracy: { Balanced: 3 },
  requestForegroundPermissionsAsync: jest.fn(),
  getCurrentPositionAsync: jest.fn(),
}));
jest.mock("@/lib/request-id", () => ({
  newRequestId: () => "test-share",
}));
jest.mock("@/services/ride-map", () => ({
  publishRideLocation: jest.fn(),
  startRideMapShare: jest.fn(),
  stopRideMapShare: jest.fn(),
  RideMapAccessError: class extends Error {},
}));

const registration = jest.mocked(startRideMapShare);
const revoke = jest.mocked(stopRideMapShare);
const publish = jest.mocked(publishRideLocation);
const locationFix = jest.mocked(Location.getCurrentPositionAsync);
const permission = jest.mocked(Location.requestForegroundPermissionsAsync);
const granted = {
  granted: true,
  status: "granted",
  expires: "never",
  canAskAgain: true,
} as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function useTestShare(rideId: string) {
  return useRideLocationShare({
    rideId,
    enabled: true,
    isForeground: () => true,
    onAccessLost: () => {},
  });
}

beforeEach(() => {
  jest.resetAllMocks();
  revoke.mockResolvedValue(undefined);
});

test("closing during permission does not start a sharing session", async () => {
  const pending = deferred<Location.PermissionResponse>();
  permission.mockReturnValue(pending.promise);
  const { result } = await renderHook(() => useTestShare("ride"));
  let starting: Promise<void>;
  await act(async () => { starting = result.current.start(); });
  await act(async () => { result.current.stop(); });
  await act(async () => {
    pending.resolve(granted as Location.PermissionResponse);
    await starting;
  });
  expect(result.current.phase).toBe("idle");
  expect(registration).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
});

test("changing rides revokes an in-flight start on its original ride", async () => {
  permission.mockResolvedValue(granted as Location.PermissionResponse);
  const pending = deferred<void>();
  registration.mockReturnValue(pending.promise);
  const { result, rerender } = await renderHook(useTestShare, { initialProps: "first" });
  let starting: Promise<void>;
  await act(async () => { starting = result.current.start(); });
  await waitFor(() => expect(registration).toHaveBeenCalledWith(
    expect.objectContaining({ rideId: "first", shareId: "test-share" }),
  ));
  await rerender("second");
  await act(async () => {
    pending.resolve(undefined);
    await starting;
  });
  await waitFor(() => expect(revoke).toHaveBeenCalledWith(
    expect.objectContaining({ rideId: "first", shareId: "test-share" }),
  ));
  expect(locationFix).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  expect(result.current.phase).toBe("idle");
  expect(result.current.notice).toBeNull();
});


test("iOS waits for the app to become active after the permission sheet", async () => {
  let foreground = true;
  let listener: ((state: AppStateStatus) => void) | undefined;
  const originalState = AppState.currentState;
  const subscription = jest.spyOn(AppState, "addEventListener")
    .mockImplementation((_event, onChange) => {
      listener = onChange;
      return { remove: jest.fn() };
    });
  const pendingFix = deferred<Location.LocationObject>();
  locationFix.mockReturnValue(pendingFix.promise);
  registration.mockResolvedValue(undefined);
  try {
    const { result } = await renderHook(() => useRideLocationShare({
      rideId: "first",
      enabled: true,
      isForeground: () => foreground,
      onAccessLost: () => {},
    }));
    permission.mockImplementation(async () => {
      expect(result.current.isPermissionPending()).toBe(true);
      foreground = false;
      AppState.currentState = "inactive";
      return granted as Location.PermissionResponse;
    });
    let starting: Promise<void>;
    await act(async () => { starting = result.current.start(); });
    await waitFor(() => expect(listener).toBeDefined());
    expect(registration).not.toHaveBeenCalled();
    await act(async () => {
      foreground = true;
      AppState.currentState = "active";
      listener?.("active");
    });
    await waitFor(() => expect(locationFix).toHaveBeenCalledTimes(1));
    await act(async () => {
      result.current.stop();
      await starting;
      pendingFix.resolve({
        timestamp: Date.now(),
        coords: { latitude: 39, longitude: -105, accuracy: 30 },
      } as Location.LocationObject);
    });
    expect(publish).not.toHaveBeenCalled();
    expect(result.current.phase).toBe("idle");
  } finally {
    subscription.mockRestore();
    AppState.currentState = originalState;
  }
});
