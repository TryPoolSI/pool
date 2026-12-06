import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Image, Platform, Text, View, type AppStateStatus } from "react-native";
import { useFocusEffect } from "expo-router";
import { fetchRideMapSnapshot, RideMapAccessError, type RideMapSnapshot } from "@/services/ride-map";
import * as UI from "@/ui/elements";
import { colors, radius, spacing, styles } from "@/ui/styles";
import { useRideLocationShare } from "./use-ride-location-share";

export type RideLocationCardProps = {
  rideId: string;
  timezone: string;
  startsAt: string;
  endsAt: string;
  cancelled: boolean;
  completed: boolean;
  confirmed: boolean;
  driverName?: string | null;
};

type MapPin = RideMapSnapshot["pins"][number];
type MapMarker = NonNullable<RideMapSnapshot["map"]["markers"]>[number];

const REFRESH_MS = 60_000;
const COOLDOWN_MS = 3_000;

function isFresh(expiresAt: string | null | undefined, nowMs: number) {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) && parsed > nowMs;
}

function samePinStamps(a: MapPin[], b: MapPin[]) {
  if (a.length !== b.length) return false;
  const sortById = (list: MapPin[]) => [...list].sort((x, y) => x.id.localeCompare(y.id));
  const left = sortById(a);
  const right = sortById(b);
  return left.every((pin, i) => pin.id === right[i].id && pin.updatedAt === right[i].updatedAt);
}

function formatClock(iso: string, timezone: string) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
  } catch {
    return new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit" }).format(date);
  }
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function isWebTabHidden() {
  return Platform.OS === "web" && typeof document !== "undefined" && document.visibilityState === "hidden";
}

function mapStatusText(status: RideMapSnapshot["map"]["status"]) {
  switch (status) {
    case "not-configured": return "Map service isn’t configured.";
    case "empty": return "No shared pins on the map yet.";
    case "rate-limited": return "Map preview is paused briefly. Live pins stay listed below.";
    case "unavailable": return "Map preview is temporarily unavailable.";
    case "ready": return "Map preview expired. Refreshing shortly.";
  }
}

function etaStatusText(status: RideMapSnapshot["eta"]["status"]) {
  switch (status) {
    case "not-en-route": return "Driver isn’t en route yet.";
    case "waiting-for-driver": return "Waiting for the driver’s location.";
    case "destination-unavailable": return "Drop-off address isn’t available for ETA.";
    case "not-configured": return "Map service isn’t configured.";
    case "rate-limited": return "ETA is paused briefly.";
    case "unavailable": return "ETA is temporarily unavailable.";
    case "ready": return "ETA expired. Refreshing shortly.";
  }
}

function MapFrame({ imageUri, markers }: { imageUri: string; markers: MapMarker[] }) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);

  return (
    <View style={{ gap: spacing.xs }}>
    <View
      style={{
        width: "100%",
        aspectRatio: 640 / 360,
        borderRadius: radius.md,
        overflow: "hidden",
        backgroundColor: colors.tint,
        borderWidth: 1,
        borderColor: colors.line,
        justifyContent: "center",
        alignItems: "center",
      }}
    >
      {failed ? (
        <Text style={[styles.text, styles.small, { color: colors.muted, padding: spacing.md }]}>
          Map preview couldn’t load. Live markers are listed below.
        </Text>
      ) : (
        <>
          <Image
            source={{ uri: imageUri }}
            style={{ width: "100%", height: "100%" }}
            resizeMode="contain"
            accessible
            accessibilityRole="image"
            accessibilityLabel="Ride map. Location list follows."
            onLoad={() => setLoaded(true)}
            onError={() => setFailed(true)}
          />
          {loaded &&
            markers.map((marker, idx) => (
              <View
                key={`${marker.label}-${idx}`}
                aria-hidden
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                pointerEvents="none"
                style={{
                  position: "absolute",
                  left: `${clamp(marker.x * 100, 0, 100)}%`,
                  top: `${clamp(marker.y * 100, 0, 100)}%`,
                  transform: [{ translateX: -12 }, { translateY: -12 }],
                  minWidth: 24,
                  height: 24,
                  paddingHorizontal: spacing.xs,
                  borderRadius: radius.full,
                  backgroundColor: marker.label === "D" ? colors.sunWash : marker.isDriver ? colors.sky : colors.ink,
                  borderWidth: 2,
                  borderColor: colors.surface,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={[styles.text, styles.caption, styles.strong, { color: marker.isDriver || marker.label === "D" ? colors.ink : colors.surface }]}>
                  {marker.label}
                </Text>
              </View>
            ))}
        </>
      )}
    </View>
    {loaded && !failed && markers.some((marker) => marker.label === "D") && (
      <UI.Small>D marks the drop-off.</UI.Small>
    )}
    </View>
  );
}

export function RideLocationCard(props: RideLocationCardProps) {
  const { rideId, timezone, cancelled, completed, confirmed, driverName } = props;
  const opensAt = Date.parse(props.startsAt) - 30 * 60_000;
  const closesAt = Date.parse(props.endsAt) + 2 * 60 * 60_000;

  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [tabHidden, setTabHidden] = useState(isWebTabHidden);
  const [appState, setAppState] = useState<AppStateStatus>(() => {
    const initial = Platform.OS === "web" ? "active" : AppState.currentState;
    return initial === "background" || initial === "inactive" ? initial : "active";
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<RideMapSnapshot | null>(null);
  const [refreshAfter, setRefreshAfter] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const canUseMap = confirmed && !cancelled && !completed;
  const inWindow = now >= opensAt && now < closesAt;
  const eligible = canUseMap && inWindow;
  const [wasEligible, setWasEligible] = useState(eligible);
  if (wasEligible !== eligible) {
    setWasEligible(eligible);
    if (!eligible) setSnapshot(null);
  }

  const abortRef = useRef<AbortController | null>(null);
  const focusedRef = useRef(focused);
  const appStateRef = useRef(appState);
  const lastFetchAtRef = useRef(0);
  const rateLimitUntilRef = useRef(0);

  const abortFetch = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
  }, []);

  const cancelFetch = useCallback(() => {
    abortFetch();
    lastFetchAtRef.current = 0;
    rateLimitUntilRef.current = 0;
    setRefreshAfter(0);
    setLoading(false);
    setSnapshot(null);
  }, [abortFetch]);

  const isForeground = useCallback(() => {
    return (
      focusedRef.current &&
      !isWebTabHidden() &&
      (Platform.OS === "web" ||
        (AppState.currentState === "active" && appStateRef.current === "active"))
    );
  }, []);

  const onAccessLost = useCallback(() => {
    cancelFetch();
    setSnapshot(null);
    setError("Live location isn’t available for this ride.");
  }, [cancelFetch]);

  const share = useRideLocationShare({
    rideId,
    enabled: open && canUseMap && inWindow && focused && !tabHidden && appState !== "background" && snapshot?.status === "available",
    isForeground,
    onAccessLost,
  });
  const { stop: stopSharing, isPermissionPending } = share;

  const requestSnapshot = useCallback(async () => {
    const currentNow = Date.now();
    if (!open || !canUseMap || currentNow < opensAt || currentNow >= closesAt ||
      !isForeground() || abortRef.current) return;
    if (currentNow < rateLimitUntilRef.current) return;
    if (currentNow - lastFetchAtRef.current < COOLDOWN_MS) return;

    const controller = new AbortController();
    abortRef.current = controller;
    lastFetchAtRef.current = currentNow;
    setLoading(true);
    const timeout = setTimeout(() => {
      controller.abort();
      if (abortRef.current === controller) {
        abortRef.current = null;
        setLoading(false);
        setError("Pool couldn’t refresh the ride map.");
      }
    }, 20_000);

    try {
      const next = await fetchRideMapSnapshot(rideId, controller.signal);
      if (controller.signal.aborted || abortRef.current !== controller) {
        return;
      }
      if (next.retryAfterSeconds && next.retryAfterSeconds > 0) {
        rateLimitUntilRef.current = Date.now() + next.retryAfterSeconds * 1000;
        setRefreshAfter(rateLimitUntilRef.current);
      }
      setError(null);
      setNow(Date.now());
      setSnapshot((prev) => {
        if (
          next.map.status === "rate-limited" &&
          prev?.map.status === "ready" &&
          prev.map.imageUri &&
          isFresh(prev.map.expiresAt, Date.now()) &&
          samePinStamps(prev.pins, next.pins)
        ) {
          return { ...next, map: prev.map };
        }
        return next;
      });
      if (next.status === "closed") stopSharing();
    } catch (err) {
      if (controller.signal.aborted || abortRef.current !== controller) {
        return;
      }
      if (err instanceof RideMapAccessError) {
        stopSharing();
        setSnapshot(null);
        setError(err.message || "Live location isn’t available for this ride.");
      } else {
        setError(err instanceof Error ? err.message : "Couldn’t refresh live location right now.");
      }
    } finally {
      clearTimeout(timeout);
      if (abortRef.current === controller) {
        abortRef.current = null;
        setLoading(false);
      }
    }
  }, [canUseMap, closesAt, isForeground, open, opensAt, rideId, stopSharing]);

  useEffect(() => abortFetch, [abortFetch]);

  useEffect(() => {
    if (Platform.OS === "web") return;
    const sub = AppState.addEventListener("change", (next) => {
      appStateRef.current = next;
      setAppState(next);
      if (next === "active") setNow(Date.now());
      if (next === "background" || (next === "inactive" && !isPermissionPending())) {
        cancelFetch();
        stopSharing("Sharing stopped when you left the screen.");
      }
    });
    return () => sub.remove();
  }, [cancelFetch, isPermissionPending, stopSharing]);

  useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined") return;
    const onVisibility = () => {
      const hidden = isWebTabHidden();
      setTabHidden(hidden);
      if (!hidden) setNow(Date.now());
      if (hidden) {
        cancelFetch();
        stopSharing();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [cancelFetch, stopSharing]);

  useFocusEffect(
    useCallback(() => {
      focusedRef.current = true;
      setFocused(true);
      setNow(Date.now());
      return () => {
        focusedRef.current = false;
        setFocused(false);
        cancelFetch();
        stopSharing();
      };
    }, [cancelFetch, stopSharing]),
  );

  useEffect(() => {
    if (!open || !canUseMap || !focused || tabHidden || appState === "background") return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [appState, canUseMap, focused, open, tabHidden]);

  const visibleForeground = open && eligible && focused && !tabHidden && appState !== "background";
  const activeForeground = visibleForeground && appState === "active";

  useEffect(() => {
    if (!activeForeground) return;
    let running = true;
    async function refresh() {
      await requestSnapshot();
      if (!running) return;
      const retryIn = rateLimitUntilRef.current - Date.now();
      timer = setTimeout(refresh, retryIn > 0 ? retryIn + 250 : REFRESH_MS);
    }
    let timer = setTimeout(refresh, 0);
    return () => {
      running = false;
      clearTimeout(timer);
    };
  }, [activeForeground, requestSnapshot]);

  useEffect(() => {
    if (!canUseMap || !inWindow) abortFetch();
  }, [abortFetch, canUseMap, inWindow]);

  if (!canUseMap) {
    return (
      <View style={styles.panel}>
        <UI.Heading2 style={{ marginTop: 0 }}>Ride map</UI.Heading2>
        <Text style={[styles.text, styles.small, { color: colors.muted }]}>
          {cancelled
            ? "Live location is off because this ride was cancelled."
            : completed
              ? "Live location closed when this ride finished."
              : "Confirm your spot on this ride to view or share live locations."}
        </Text>
      </View>
    );
  }

  const livePins = visibleForeground && snapshot ? snapshot.pins.filter((pin) => isFresh(pin.expiresAt, now)) : [];
  const liveMapReady = visibleForeground && snapshot?.map.status === "ready" && !!snapshot.map.imageUri && isFresh(snapshot.map.expiresAt, now);
  const liveEtaReady = visibleForeground && snapshot?.eta.status === "ready" && !!snapshot.eta.arrivalAt && isFresh(snapshot.eta.expiresAt, now);
  const driverLabel = driverName?.trim() || "the driver";
  const approximate = livePins.some((pin) => pin.isDriver && pin.accuracy > 100);
  const etaClock = liveEtaReady && snapshot?.eta.arrivalAt ? formatClock(snapshot.eta.arrivalAt, timezone) : "";

  const handleToggleOpen = () => {
    if (open) {
      setOpen(false);
      cancelFetch();
      share.stop();
      setSnapshot(null);
      setError(null);
      return;
    }
    lastFetchAtRef.current = 0;
    setError(null);
    setNow(Date.now());
    setOpen(true);
  };

  return (
    <View style={[styles.panel, { gap: spacing.md }]}>
      <View style={[styles.row, { justifyContent: "space-between", flexWrap: "wrap" }]}>
        <UI.Heading2 style={{ marginTop: 0, marginBottom: 0 }}>Ride map</UI.Heading2>
        <View style={styles.actionRow}>
          {activeForeground && (
            <UI.Button
              className="button quiet"
              disabled={loading || now < refreshAfter}
              onPress={() => void requestSnapshot()}
            >
              Refresh
            </UI.Button>
          )}
          <UI.Button className="button secondary" onPress={handleToggleOpen}>
            {open ? "Hide map" : "Show map"}
          </UI.Button>
        </View>
      </View>

      {open && (
        <View style={{ gap: spacing.md }}>
          {!inWindow && (
            <UI.Paragraph>
              {now < opensAt ? "Sharing opens 30 minutes before pickup." : "Live location is closed for this ride."}
            </UI.Paragraph>
          )}
          {error && <UI.Paragraph role="alert">{error}</UI.Paragraph>}
          {visibleForeground && share.notice && <UI.Paragraph role="alert">{share.notice}</UI.Paragraph>}
          {visibleForeground && loading && !snapshot && (
            <Text style={[styles.text, styles.small, { color: colors.muted }]}>Loading live map…</Text>
          )}
          {snapshot?.status === "closed" && (
            <Text style={[styles.text, styles.small, { color: colors.muted }]}>
              Live location is closed for this ride.
            </Text>
          )}

          {visibleForeground && snapshot?.status === "available" && (
            <>
              {liveMapReady && snapshot.map.imageUri ? (
                <MapFrame
                  key={`${snapshot.map.imageUri}#${snapshot.checkedAt}`}
                  imageUri={snapshot.map.imageUri}
                  markers={snapshot.map.markers ?? []}
                />
              ) : (
                <View style={{ padding: spacing.md, borderRadius: radius.md, backgroundColor: colors.tint }}>
                  <Text style={[styles.text, styles.small, { color: colors.muted }]}>
                    {mapStatusText(snapshot.map.status)}
                  </Text>
                </View>
              )}

              <View style={{ gap: spacing.xs }}>
                {livePins.length > 0 ? (
                  <UI.List>
                    {livePins.map((pin) => (
                    <UI.ListItem key={pin.id} style={[styles.row, { gap: spacing.sm }]} >
                      {pin.marker && liveMapReady && <View
                        accessible
                        accessibilityLabel={`Marker ${pin.marker}`}
                        style={{
                          minWidth: 24,
                          height: 24,
                          paddingHorizontal: spacing.xs,
                          borderRadius: radius.full,
                          backgroundColor: pin.isDriver ? colors.sky : colors.ink,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Text style={[styles.text, styles.caption, styles.strong, { color: pin.isDriver ? colors.ink : colors.surface }]}>
                          {pin.marker}
                        </Text>
                      </View>}
                      <Text style={[styles.text, styles.small, { flex: 1 }]}>
                        {pin.name}
                        {pin.isYou ? " (You)" : ""}
                        {pin.isDriver ? " · Driver" : ""}
                        {` · Updated ${formatClock(pin.updatedAt, timezone)}`}
                        {pin.accuracy != null ? ` · ±${Math.round(pin.accuracy)} m` : ""}
                      </Text>
                    </UI.ListItem>
                    ))}
                  </UI.List>
                ) : (
                  <Text style={[styles.text, styles.small, { color: colors.muted }]}>
                    No active location pins right now.
                  </Text>
                )}
              </View>

              {liveEtaReady && etaClock ? (
                <View style={{ padding: spacing.md, borderRadius: radius.md, backgroundColor: colors.skyWash, gap: spacing.xs }}>
                  <UI.Strong>{`Estimated arrival ${approximate ? "around" : "at"} ${etaClock}`}</UI.Strong>
                  <UI.Small>Based on {driverLabel}’s shared location. For planning only. Follow posted signs and traffic laws.</UI.Small>
                </View>
              ) : snapshot.eta.status !== "not-configured" ? (
                <UI.Small>{etaStatusText(snapshot.eta.status)}</UI.Small>
              ) : null}

              <View style={{ gap: spacing.sm, paddingTop: spacing.xs, borderTopWidth: 1, borderTopColor: colors.line }}>
                {share.phase === "idle" ? (
                  <>
                    <Text style={[styles.text, styles.caption]}>
                      Only the confirmed driver and joined riding guardians see your pin. Pool
                      sends the driver’s location and the saved drop-off address to Mapbox to
                      estimate arrival. Your pin expires after 90 seconds and sharing stops
                      when you close the map or leave the screen.
                    </Text>
                    <UI.Button className="button primary" onPress={() => void share.start()}>
                      Share my location
                    </UI.Button>
                  </>
                ) : (
                  <View style={[styles.actionRow, { justifyContent: "space-between" }]}>
                    <Text style={[styles.text, styles.small, styles.strong]}>
                      {share.phase === "permission"
                        ? "Checking location permission…"
                        : share.phase === "locating"
                          ? "Finding your location…"
                          : "Sharing your live location."}
                    </Text>
                    <UI.Button className="button secondary" onPress={() => share.stop()}>
                      Stop sharing
                    </UI.Button>
                  </View>
                )}
              </View>
            </>
          )}
        </View>
      )}
    </View>
  );
}
