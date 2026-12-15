import {
  notificationArray,
  notificationRecord,
  notificationText,
  notificationTime,
  notificationUuid,
} from "./notifications";

export type PushPlatform = "ios" | "web";
export type PushTransport = "expo" | "web_push";

export type PushDevice = {
  id: string;
  platform: PushPlatform;
  transport: PushTransport;
  device_label: string;
  token_digest: string;
  created_at: string;
  updated_at: string;
  last_delivered_at: string | null;
};

export type DevicePushState =
  | { status: "enabled"; token: string; tokenDigest: string }
  | { status: "available" }
  | { status: "denied" }
  | { status: "unsupported" }
  | { status: "not-configured" }
  | { status: "native-build-required" };

export type DeviceSubscriptionPayload =
  | {
      platform: "ios";
      transport: "expo";
      deviceLabel: string;
      expoToken: string;
    }
  | {
      platform: "web";
      transport: "web_push";
      deviceLabel: string;
      webEndpoint: string;
      webP256dh: string;
      webAuth: string;
    };

export function parsePushDevice(value: unknown): PushDevice {
  const row = notificationRecord(value);
  const platform = notificationText(row.platform);
  const transport = notificationText(row.transport);
  if (
    (platform !== "ios" && platform !== "web") ||
    (transport !== "expo" && transport !== "web_push")
  ) {
    throw new Error("Pool received an unexpected push device response.");
  }
  return {
    id: notificationUuid(row.id),
    platform,
    transport,
    device_label: notificationText(row.device_label),
    token_digest: notificationText(row.token_digest),
    created_at: notificationTime(row.created_at),
    updated_at: notificationTime(row.updated_at),
    last_delivered_at:
      row.last_delivered_at == null
        ? null
        : notificationTime(row.last_delivered_at),
  };
}

export function reconcileDevicePushState(
  localState: DevicePushState | undefined,
  devices: PushDevice[] | undefined,
): DevicePushState | undefined {
  if (!localState) return undefined;
  if (localState.status !== "enabled") return localState;
  if (!devices) return undefined;
  const registered = devices.some(
    (device) => device.token_digest === localState.tokenDigest,
  );
  return registered ? localState : { status: "available" };
}

export function parsePushDevices(value: unknown): PushDevice[] {
  return notificationArray(value, parsePushDevice);
}

export function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  const output = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i += 1) {
    output[i] = raw.charCodeAt(i);
  }
  return output;
}

export function webDeviceLabel(userAgent = ""): string {
  const ua = userAgent.toLowerCase();
  const browser = ua.includes("edg/")
    ? "Edge"
    : ua.includes("firefox/")
      ? "Firefox"
      : ua.includes("chrome/") || ua.includes("crios/")
        ? "Chrome"
        : ua.includes("safari/")
          ? "Safari"
          : "Web browser";
  const os = ua.includes("iphone")
    ? "iPhone"
    : ua.includes("ipad")
      ? "iPad"
      : ua.includes("android")
        ? "Android"
        : ua.includes("mac os") || ua.includes("macintosh")
          ? "Mac"
          : ua.includes("windows")
            ? "Windows"
            : ua.includes("linux")
              ? "Linux"
              : "";
  return os ? `${browser} on ${os}` : browser;
}
