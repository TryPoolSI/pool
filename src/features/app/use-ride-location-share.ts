import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import * as Location from "expo-location";
import { AppState, Platform } from "react-native";
import { newRequestId } from "@/lib/request-id";
import {
  publishRideLocation,
  RideMapAccessError,
  startRideMapShare,
  stopRideMapShare,
} from "@/services/ride-map";

type Phase = "idle" | "permission" | "locating" | "sharing";
type Session = {
  rideId: string;
  shareId: string;
  registration?: Promise<void>;
  timer?: ReturnType<typeof setTimeout>;
  lastFix?: number;
  permissionPending: boolean;
  attemptedPublish?: boolean;
  cancelPending?: () => void;
};

function currentFix(session: Session) {
  return new Promise<Location.LocationObject>((resolve, reject) => {
    const finish = () => {
      clearTimeout(timeout);
      session.cancelPending = undefined;
    };
    const cancel = () => {
      finish();
      reject(new Error("GPS request ended"));
    };
    const timeout = setTimeout(cancel, 18_000);
    session.cancelPending = cancel;
    const options = { accuracy: Location.Accuracy.Balanced, maximumAge: 0, timeout: 18_000 };
    Location.getCurrentPositionAsync(options).then(
      (fix) => {
        finish();
        resolve(fix);
      },
      (error) => {
        finish();
        reject(error);
      },
    );
  });
}

function waitForForeground(session: Session, isForeground: () => boolean) {
  if (isForeground() || Platform.OS !== "ios" || AppState.currentState !== "inactive") {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timeout);
      subscription.remove();
      session.cancelPending = undefined;
      resolve();
    };
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active" || state === "background") finish();
    });
    const timeout = setTimeout(finish, 1_500);
    session.cancelPending = finish;
  });
}

function isFreshFix(timestamp: number) {
  const age = Date.now() - timestamp;
  return Number.isFinite(timestamp) && age <= 30_000 && age >= -5_000;
}

export function useRideLocationShare({
  rideId,
  enabled,
  isForeground,
  onAccessLost,
}: {
  rideId: string;
  enabled: boolean;
  isForeground: () => boolean;
  onAccessLost: () => void;
}) {
  const [phase, setPhase] = useState<Phase>("idle");
  const [notice, setNotice] = useState<string | null>(null);
  const [previous, setPrevious] = useState({ enabled, rideId });
  if (previous.enabled !== enabled || previous.rideId !== rideId) {
    setPrevious({ enabled, rideId });
    if (!enabled || previous.rideId !== rideId) setPhase("idle");
    if (previous.rideId !== rideId) setNotice(null);
  }
  const current = useRef<Session | null>(null);
  const lastStop = useRef<Promise<void>>(Promise.resolve());
  const input = useRef({ rideId, enabled, isForeground, onAccessLost });
  useLayoutEffect(() => {
    input.current = { rideId, enabled, isForeground, onAccessLost };
  }, [rideId, enabled, isForeground, onAccessLost]);

  const revoke = useCallback(() => {
    const session = current.current;
    current.current = null;
    if (!session) return;
    clearTimeout(session.timer);
    session.cancelPending?.();
    if (!session.registration) return { cleanup: Promise.resolve(), session };
    // Queue revocation after registration. A new attempt waits so an older
    // start cannot arrive after it and replace the new lease.
    const cleanup = session.registration.catch(() => {}).then(
      () => stopRideMapShare(session),
    );
    lastStop.current = cleanup.catch(() => {});
    return { cleanup, session };
  }, []);

  const isPermissionPending = useCallback(
    () => current.current?.permissionPending === true,
    [],
  );

  const stop = useCallback((message?: string) => {
    const revoked = revoke();
    if (!revoked) {
      if (!message) setNotice(null);
      return;
    }
    setPhase("idle");
    setNotice(message ?? null);
    void revoked.cleanup.catch(() => {
      if (!current.current && revoked.session.attemptedPublish) {
        setNotice("Sharing stopped on this device. Your last update may be visible until it expires.");
      }
    });
  }, [revoke]);

  function canPublish(session: Session) {
    const latest = input.current;
    return current.current === session && latest.rideId === session.rideId &&
      latest.enabled && latest.isForeground();
  }

  async function start() {
    if (current.current || !enabled || !isForeground()) return;
    const session: Session = { rideId, shareId: newRequestId(), permissionPending: true };
    current.current = session;
    setPhase("permission");
    setNotice(null);
    try {
      const permission = await Location.requestForegroundPermissionsAsync();
      if (current.current !== session) return;
      if (!permission.granted) {
        stop("Location permission is off. Enable location in Settings to share.");
        return;
      }
      // iOS can deliver permission while the system sheet is still closing.
      await waitForForeground(session, input.current.isForeground);
      await lastStop.current;
      if (!canPublish(session)) {
        if (current.current === session) stop();
        return;
      }

      session.permissionPending = false;
      setPhase("locating");
      session.registration = startRideMapShare(session);
      await session.registration;
      if (!canPublish(session)) {
        if (current.current === session) stop();
        return;
      }
      await sample(session);
    } catch (error) {
      if (current.current !== session) return;
      stop(error instanceof RideMapAccessError ? error.message : "Pool couldn’t start sharing. Try again.");
      if (error instanceof RideMapAccessError) input.current.onAccessLost();
    }
  }

  async function sample(session: Session) {
    try {
      const { coords, timestamp } = await currentFix(session);
      if (!canPublish(session)) {
        if (current.current === session) stop();
        return;
      }
      if (!isFreshFix(timestamp)) {
        stop("Your device returned an outdated location. Try sharing again.");
        return;
      }
      if (session.lastFix === undefined || timestamp > session.lastFix) {
        session.attemptedPublish = true;
        await publishRideLocation(session, { ...coords, timestamp });
        if (!canPublish(session)) {
          if (current.current === session) stop();
          return;
        }
        session.lastFix = timestamp;
        setPhase("sharing");
      }
      session.timer = setTimeout(() => void sample(session), 20_000);
    } catch (error) {
      if (current.current !== session) return;
      stop(error instanceof RideMapAccessError ? error.message : "Pool couldn’t update your location. Check GPS or your connection and try again.");
      if (error instanceof RideMapAccessError) input.current.onAccessLost();
    }
  }

  useEffect(() => {
    if (!enabled) void revoke()?.cleanup.catch(() => {});
  }, [enabled, revoke]);

  useEffect(() => () => {
    void revoke()?.cleanup.catch(() => {});
  }, [rideId, revoke]);

  return { phase, notice, start, stop, isPermissionPending };
}
