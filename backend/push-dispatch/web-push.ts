import type { PushOutcome, PushOutcomeStatus } from "./expo.ts";
import type { PushMessage } from "./payload.ts";

export type WebPushVapidConfig = {
  subject: string;
  publicKey: string;
  privateKey: string;
};

export type WebPushItem = {
  deviceId: string;
  dedupeKey: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  message: PushMessage;
};

export type WebPushSendOutcome = PushOutcomeStatus | "skipped";

// The dispatcher POSTs to subscriber-supplied endpoints, so only the browser
// vendors' push services are reachable. This mirrors
// pool_private.trusted_web_push_endpoint and blocks loopback/private targets.
const TRUSTED_PUSH_HOSTS = new Set([
  "fcm.googleapis.com",
  "android.googleapis.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
]);
const TRUSTED_PUSH_HOST_SUFFIX = /^[a-z0-9-]+\.notify\.windows\.com$/;

export function isTrustedWebPushEndpoint(endpoint: string): boolean {
  if (endpoint.length > 2048 || /\s/.test(endpoint)) return false;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password) {
    return false;
  }
  // Compare against the raw authority as well so normalisation can't widen it.
  if (!endpoint.startsWith(`https://${url.hostname}/`)) return false;
  return (
    TRUSTED_PUSH_HOSTS.has(url.hostname) ||
    TRUSTED_PUSH_HOST_SUFFIX.test(url.hostname)
  );
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.length;
  }
  return result;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function importVapidPrivateKey(config: WebPushVapidConfig): Promise<CryptoKey> {
  const trimmed = config.privateKey.trim();
  if (trimmed.includes("BEGIN PRIVATE KEY")) {
    const derBase64 = trimmed
      .replace(/-----BEGIN PRIVATE KEY-----/g, "")
      .replace(/-----END PRIVATE KEY-----/g, "")
      .replace(/\s+/g, "");
    const der = base64UrlDecode(derBase64);
    return crypto.subtle.importKey(
      "pkcs8",
      toArrayBuffer(der),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["sign"],
    );
  }
  const rawPublic = base64UrlDecode(config.publicKey.trim());
  if (rawPublic.length === 65 && rawPublic[0] === 4) {
    const x = base64UrlEncode(rawPublic.slice(1, 33));
    const y = base64UrlEncode(rawPublic.slice(33, 65));
    const rawPrivate = base64UrlDecode(trimmed);
    if (rawPrivate.length === 32) {
      return crypto.subtle.importKey(
        "jwk",
        { kty: "EC", crv: "P-256", x, y, d: base64UrlEncode(rawPrivate) },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
    }
  }
  const der = base64UrlDecode(trimmed);
  return crypto.subtle.importKey(
    "pkcs8",
    toArrayBuffer(der),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
}

async function createVapidAuthorization(
  endpoint: string,
  config: WebPushVapidConfig,
  nowMs: number,
): Promise<string> {
  const audience = new URL(endpoint).origin;
  const header = base64UrlEncode(new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const exp = Math.floor(nowMs / 1000) + 12 * 3600;
  const claims = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify({ aud: audience, exp, sub: config.subject })),
  );
  const unsigned = `${header}.${claims}`;
  const signingKey = await importVapidPrivateKey(config);
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      signingKey,
      new TextEncoder().encode(unsigned),
    ),
  );
  return `vapid t=${unsigned}.${base64UrlEncode(signature)}, k=${config.publicKey.trim()}`;
}

async function hkdfExpand(
  prk: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(prk),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const output = new Uint8Array(await crypto.subtle.sign("HMAC", key, toArrayBuffer(concatBytes(info, new Uint8Array([1])))));
  return output.slice(0, length);
}

async function hkdfExtract(salt: Uint8Array, ikm: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(salt),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, toArrayBuffer(ikm)));
}

// RFC 8291 aes128gcm content-encoding for Web Push payloads.
async function encryptWebPushPayload(
  plaintext: Uint8Array,
  subscriberPublicKeyB64: string,
  authSecretB64: string,
): Promise<Uint8Array> {
  const subscriberPubBytes = base64UrlDecode(subscriberPublicKeyB64);
  const authSecret = base64UrlDecode(authSecretB64);

  const subscriberKey = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(subscriberPubBytes),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ephemeral = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const serverPubBytes = new Uint8Array(await crypto.subtle.exportKey("raw", ephemeral.publicKey));
  const sharedSecret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: subscriberKey },
      ephemeral.privateKey,
      256,
    ),
  );

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const ikmPrk = await hkdfExtract(authSecret, sharedSecret);
  const keyInfo = concatBytes(
    new TextEncoder().encode("WebPush: info\0"),
    subscriberPubBytes,
    serverPubBytes,
  );
  const ikm = await hkdfExpand(ikmPrk, keyInfo, 32);

  const prk = await hkdfExtract(salt, ikm);
  const cek = await hkdfExpand(prk, new TextEncoder().encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdfExpand(prk, new TextEncoder().encode("Content-Encoding: nonce\0"), 12);

  const aesKey = await crypto.subtle.importKey("raw", toArrayBuffer(cek), "AES-GCM", false, ["encrypt"]);
  const padded = concatBytes(plaintext, new Uint8Array([2]));
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: toArrayBuffer(nonce) }, aesKey, toArrayBuffer(padded)),
  );

  const rs = new Uint8Array(4);
  new DataView(rs.buffer).setUint32(0, 4096, false);
  const header = concatBytes(salt, rs, new Uint8Array([serverPubBytes.length]), serverPubBytes);
  return concatBytes(header, ciphertext);
}

export async function sendWebPushNotifications(
  items: WebPushItem[],
  {
    vapid,
    fetcher = fetch,
    now = Date.now,
  }: { vapid?: WebPushVapidConfig; fetcher?: typeof fetch; now?: () => number },
): Promise<PushOutcome<WebPushSendOutcome>[]> {
  if (!items.length) return [];
  if (!vapid?.subject || !vapid.publicKey || !vapid.privateKey) {
    return items.map((item) => ({ deviceId: item.deviceId, dedupeKey: item.dedupeKey, status: "skipped" }));
  }

  return Promise.all(
    items.map(async (item): Promise<PushOutcome<WebPushSendOutcome>> => {
      try {
        if (!isTrustedWebPushEndpoint(item.endpoint)) {
          return { deviceId: item.deviceId, dedupeKey: item.dedupeKey, status: "invalid_token" };
        }
        const authorization = await createVapidAuthorization(item.endpoint, vapid, now());
        const encrypted = await encryptWebPushPayload(
          new TextEncoder().encode(JSON.stringify(item.message)),
          item.p256dh,
          item.auth,
        );
        const response = await fetcher(item.endpoint, {
          method: "POST",
          headers: {
            Authorization: authorization,
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            TTL: "3600",
            Urgency: "high",
          },
          body: toArrayBuffer(encrypted),
          signal: AbortSignal.timeout(8_000),
          redirect: "error",
        });
        if (response.ok) return { deviceId: item.deviceId, dedupeKey: item.dedupeKey, status: "delivered" };
        if (response.status === 404 || response.status === 410) {
          return { deviceId: item.deviceId, dedupeKey: item.dedupeKey, status: "invalid_token" };
        }
        return { deviceId: item.deviceId, dedupeKey: item.dedupeKey, status: "transient_error" };
      } catch {
        return { deviceId: item.deviceId, dedupeKey: item.dedupeKey, status: "transient_error" };
      }
    }),
  );
}
