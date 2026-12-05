import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import * as Location from "expo-location";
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
};

function currentFix() {
  return new Promise<Location.LocationObject>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("GPS timed out")), 18_000);
    const options = { accuracy: Location.Accuracy.Balanced, maximumAge: 0, timeout: 18_000 };
    Location.getCurrentPositionAsync(options)
      .then(resolve, reject)
      .finally(() => clearTimeout(timeout));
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
  const [wasEnabled, setWasEnabled] = useState(enabled);
  if (wasEnabled !== enabled) {
    setWasEnabled(enabled);
    if (!enabled) setPhase("idle");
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
    if (!session.registration) return Promise.resolve();
    // Queue revocation after registration. A new attempt waits so an older
    // start cannot arrive after it and replace the new lease.
    const cleanup = session.registration.catch(() => {}).then(
      () => stopRideMapShare(session),
    );
    lastStop.current = cleanup.catch(() => {});
    return cleanup;
  }, []);

  const stop = useCallback((message?: string) => {
    const cleanup = revoke();
    if (!cleanup) return;
    setPhase("idle");
    setNotice(message ?? null);
    void cleanup.catch(() => {
      if (!current.current) {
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
    const session: Session = { rideId, shareId: newRequestId() };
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
      // iOS can deliver the permission result before AppState returns to active.
      if (!input.current.isForeground()) {
        await new Promise<void>((resolve) => setTimeout(resolve, 250));
      }
      await lastStop.current;
      if (!canPublish(session)) {
        if (current.current === session) stop();
        return;
      }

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
      const { coords, timestamp } = await currentFix();
      if (!canPublish(session)) {
        if (current.current === session) stop();
        return;
      }
      if (!isFreshFix(timestamp)) {
        stop("Your device returned an outdated location. Try sharing again.");
        return;
      }
      if (session.lastFix === undefined || timestamp > session.lastFix) {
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
    if (!enabled) void revoke()?.catch(() => {});
  }, [enabled, revoke]);

  useEffect(() => () => {
    void revoke()?.catch(() => {});
  }, [rideId, revoke]);

  return { phase, notice, start, stop };
}
