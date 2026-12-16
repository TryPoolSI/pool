export type ExternalMapsPlatform = "ios" | "android" | "web" | string;

export type ExactRideLocations = {
  pickup: string | null | undefined;
  destination: string | null | undefined;
};

export function buildAppleMapsUrl(
  locations: ExactRideLocations,
): string | null {
  const pickup = locations.pickup?.trim() ?? "";
  const destination = locations.destination?.trim() ?? "";
  if (!pickup && !destination) return null;
  const params = new URLSearchParams();
  if (pickup) params.set("saddr", pickup);
  if (destination) params.set("daddr", destination);
  params.set("dirflg", "d");
  return `https://maps.apple.com/?${params.toString()}`;
}

export function buildGoogleMapsUrl(
  locations: ExactRideLocations,
): string | null {
  const pickup = locations.pickup?.trim() ?? "";
  const destination = locations.destination?.trim() ?? "";
  if (!pickup && !destination) return null;
  const params = new URLSearchParams({ api: "1" });
  if (pickup) params.set("origin", pickup);
  if (destination) params.set("destination", destination);
  params.set("travelmode", "driving");
  return `https://www.google.com/maps/dir/?${params.toString()}`;
}

export function buildExternalMapsUrl(
  locations: ExactRideLocations | null | undefined,
  platform: ExternalMapsPlatform,
): string | null {
  if (!locations) return null;
  return platform === "ios"
    ? buildAppleMapsUrl(locations)
    : buildGoogleMapsUrl(locations);
}
