import type { SupabaseClient } from "@supabase/supabase-js";
import {
  urlBase64ToUint8Array,
  webDeviceLabel,
  type DevicePushState,
  type DeviceSubscriptionPayload,
} from "@/lib/push";

const SERVICE_WORKER_PATH = "/push-sw.js";

function vapidPublicKey(): string | undefined {
  const key = process.env.EXPO_PUBLIC_WEB_PUSH_VAPID_KEY?.trim();
  return key ? key : undefined;
}

function browserSupportsWebPush(): boolean {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext &&
    "Notification" in window &&
    "serviceWorker" in navigator &&
    "PushManager" in window
  );
}

function encodeKey(buffer: ArrayBuffer | null): string {
  if (!buffer) return "";
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export async function getDevicePushState(): Promise<DevicePushState> {
  if (!browserSupportsWebPush()) return { status: "unsupported" };
  if (Notification.permission === "denied") return { status: "denied" };
  if (!vapidPublicKey()) return { status: "not-configured" };

  try {
    const registration = await navigator.serviceWorker.getRegistration(
      SERVICE_WORKER_PATH,
    );
    const subscription = await registration?.pushManager.getSubscription();
    if (subscription?.endpoint && Notification.permission === "granted") {
      const tokenDigest = await sha256Hex(subscription.endpoint);
      return { status: "enabled", token: subscription.endpoint, tokenDigest };
    }
  } catch {
    return { status: "unsupported" };
  }
  return { status: "available" };
}

export async function subscribeCurrentDevice(): Promise<DeviceSubscriptionPayload> {
  if (!browserSupportsWebPush()) {
    throw new Error("Push alerts aren’t supported in this browser.");
  }
  const publicKey = vapidPublicKey();
  if (!publicKey) {
    throw new Error("Push alerts aren’t configured for this Pool site yet.");
  }

  const permission =
    Notification.permission === "granted"
      ? "granted"
      : await Notification.requestPermission();
  if (permission !== "granted") {
    throw new Error(
      "Notifications are blocked for Pool in your browser settings.",
    );
  }

  const registration = await navigator.serviceWorker.register(
    SERVICE_WORKER_PATH,
    { scope: "/" },
  );
  await navigator.serviceWorker.ready;

  const existing = await registration.pushManager.getSubscription();
  if (existing) {
    await existing.unsubscribe().catch(() => {});
  }
  const keyBytes = urlBase64ToUint8Array(publicKey);
  const subscription = await registration.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: keyBytes.buffer.slice(
      keyBytes.byteOffset,
      keyBytes.byteOffset + keyBytes.byteLength,
    ) as ArrayBuffer,
  });

  const webP256dh = encodeKey(subscription.getKey("p256dh"));
  const webAuth = encodeKey(subscription.getKey("auth"));
  if (!subscription.endpoint || !webP256dh || !webAuth) {
    throw new Error("Pool couldn’t read this browser’s push subscription.");
  }

  return {
    platform: "web",
    transport: "web_push",
    deviceLabel: webDeviceLabel(navigator.userAgent),
    webEndpoint: subscription.endpoint,
    webP256dh,
    webAuth,
  };
}

export async function unsubscribeCurrentDevice(): Promise<string | null> {
  if (!browserSupportsWebPush()) return null;
  try {
    const registration = await navigator.serviceWorker.getRegistration(
      SERVICE_WORKER_PATH,
    );
    const subscription = await registration?.pushManager.getSubscription();
    if (!subscription) return null;
    const endpoint = subscription.endpoint;
    await subscription.unsubscribe().catch(() => {});
    return endpoint || null;
  } catch {
    return null;
  }
}

export async function revokeCurrentDevicePushOnSignOut(
  client: SupabaseClient,
): Promise<void> {
  const token = await unsubscribeCurrentDevice();
  if (!token) return;
  if (typeof (client as { rpc?: unknown }).rpc !== "function") return;
  await client.rpc("revoke_push_device", { p_token: token });
}
