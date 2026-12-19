import { sendExpoNotifications, type ExpoItem, type PushOutcomeStatus } from "./expo.ts";
import { formatPushMessage, type ClaimedDelivery } from "./payload.ts";
import {
  sendWebPushNotifications,
  type WebPushItem,
  type WebPushVapidConfig,
} from "./web-push.ts";

type Options = {
  supabaseUrl: string;
  serviceRoleKey: string;
  dispatchSecret?: string;
  expoAccessToken?: string;
  webPushVapid?: WebPushVapidConfig;
  fetcher?: typeof fetch;
  now?: () => number;
};

const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Cache-Control": "private, no-store",
  "Content-Type": "application/json",
  "X-Content-Type-Options": "nosniff",
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers });
}

function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const ab = encoder.encode(a);
  const bb = encoder.encode(b);
  const length = Math.max(ab.length, bb.length);
  let diff = ab.length ^ bb.length;
  for (let i = 0; i < length; i += 1) {
    diff |= (ab[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

const outcomePriority: Record<PushOutcomeStatus, number> = {
  delivered: 1,
  transient_error: 2,
  invalid_token: 3,
};

const UUID_PATTERN = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function pushDispatchHandler({
  supabaseUrl,
  serviceRoleKey,
  dispatchSecret,
  expoAccessToken,
  webPushVapid,
  fetcher = fetch,
  now = Date.now,
}: Options) {
  return async (request: Request) => {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== "POST") {
      return json({ error: "method_not_allowed" }, 405);
    }
    if (!dispatchSecret || !supabaseUrl || !serviceRoleKey) {
      return json({ error: "push_dispatch_not_configured" }, 503);
    }

    const authorization = request.headers.get("authorization") ?? "";
    const expected = `Bearer ${dispatchSecret}`;
    if (!authorization || !constantTimeEqual(authorization, expected)) {
      return json({ error: "unauthorized" }, 401);
    }

    let limit = 100;
    let reminder: { p_ride_id: string; p_user_id: string; p_reminder_kind: string } | undefined;
    const rawBody = (await request.text()).trim();
    if (rawBody) {
      let parsed: { limit?: unknown; rideId?: unknown; userId?: unknown; reminderKind?: unknown } | null = null;
      try {
        parsed = JSON.parse(rawBody);
      } catch {
        return json({ error: "invalid_request" }, 400);
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return json({ error: "invalid_request" }, 400);
      }
      if (parsed.limit !== undefined) {
        if (
          typeof parsed.limit !== "number" ||
          !Number.isInteger(parsed.limit) ||
          parsed.limit < 1 ||
          parsed.limit > 200
        ) {
          return json({ error: "invalid_limit" }, 400);
        }
        limit = parsed.limit;
      }
      if (parsed.reminderKind !== undefined) {
        if (
          (parsed.reminderKind !== "driver_pre_ride" && parsed.reminderKind !== "family_pre_ride") ||
          typeof parsed.rideId !== "string" || !UUID_PATTERN.test(parsed.rideId) ||
          typeof parsed.userId !== "string" || !UUID_PATTERN.test(parsed.userId)
        ) {
          return json({ error: "invalid_reminder" }, 400);
        }
        reminder = {
          p_ride_id: parsed.rideId,
          p_user_id: parsed.userId,
          p_reminder_kind: parsed.reminderKind,
        };
      }
    }

    const rpcHeaders = {
      authorization: `Bearer ${serviceRoleKey}`,
      apikey: serviceRoleKey,
      "Content-Type": "application/json",
    };

    try {
      const claimResponse = await fetcher(
        `${supabaseUrl}/rest/v1/rpc/${reminder ? "claim_reminder_push_deliveries" : "claim_push_deliveries"}`,
        {
          method: "POST",
          headers: rpcHeaders,
          body: JSON.stringify({ p_limit: limit, ...reminder }),
          signal: AbortSignal.timeout(8_000),
          redirect: "error",
        },
      );
      if (!claimResponse.ok) {
        return json({ error: "push_dispatch_unavailable" }, 503);
      }
      const result = await claimResponse.json();
      const claimed = (reminder ? result?.deliveries : result) as ClaimedDelivery[];
      const pending = reminder ? result?.pending : undefined;
      if (reminder && (!Array.isArray(claimed) || !Number.isInteger(pending) || pending < claimed.length)) {
        return json({ error: "reminder_claim_unavailable" }, 503);
      }
      if (reminder && pending > 0 && claimed.length === 0) {
        return json({ error: "reminder_delivery_pending" }, 503);
      }
      if (!Array.isArray(claimed) || claimed.length === 0) {
        return json({
          claimed: 0,
          delivered: 0,
          invalidTokens: 0,
          transientErrors: 0,
          skipped: 0,
        });
      }

      const expoItems: ExpoItem[] = [];
      const webItems: WebPushItem[] = [];

      for (const item of claimed) {
        const message = formatPushMessage(item);
        if (item.transport === "expo" && item.expo_token) {
          expoItems.push({
            deviceId: item.device_id,
            dedupeKey: item.dedupe_key,
            token: item.expo_token,
            message,
          });
        } else if (
          item.transport === "web_push" &&
          item.web_endpoint &&
          item.web_p256dh &&
          item.web_auth
        ) {
          webItems.push({
            deviceId: item.device_id,
            dedupeKey: item.dedupe_key,
            endpoint: item.web_endpoint,
            p256dh: item.web_p256dh,
            auth: item.web_auth,
            message,
          });
        }
      }

      const [expoOutcomes, webOutcomes] = await Promise.all([
        sendExpoNotifications(expoItems, { expoAccessToken, fetcher }),
        sendWebPushNotifications(webItems, { vapid: webPushVapid, fetcher, now }),
      ]);

      let delivered = 0;
      let invalidTokens = 0;
      let transientErrors = 0;
      let skipped = 0;
      const byDevice = new Map<
        string,
        { status: PushOutcomeStatus; delivered: string[]; retry: string[] }
      >();

      for (const outcome of [...expoOutcomes, ...webOutcomes]) {
        if (outcome.status === "skipped") {
          skipped += 1;
          continue;
        }
        if (outcome.status === "delivered") delivered += 1;
        else if (outcome.status === "invalid_token") invalidTokens += 1;
        else transientErrors += 1;

        const entry = byDevice.get(outcome.deviceId) ?? {
          status: outcome.status,
          delivered: [],
          retry: [],
        };
        if (outcomePriority[outcome.status] > outcomePriority[entry.status]) {
          entry.status = outcome.status;
        }
        // Only confirmed sends are kept; transient failures are released so the
        // next dispatch retries them. Invalid tokens revoke the device instead.
        if (outcome.status === "delivered") entry.delivered.push(outcome.dedupeKey);
        else if (outcome.status === "transient_error") entry.retry.push(outcome.dedupeKey);
        byDevice.set(outcome.deviceId, entry);
      }

      if (byDevice.size > 0) {
        const outcomesPayload = [...byDevice.entries()].map(
          ([device_id, { status, delivered: deliveredKeys, retry }]) => ({
            device_id,
            status,
            delivered_keys: deliveredKeys,
            retry_keys: retry,
          }),
        );
        const recordResponse = await fetcher(
          `${supabaseUrl}/rest/v1/rpc/record_push_outcome`,
          {
            method: "POST",
            headers: rpcHeaders,
            body: JSON.stringify({ p_outcomes: outcomesPayload }),
            signal: AbortSignal.timeout(8_000),
            redirect: "error",
          },
        );
        if (!recordResponse.ok) {
          return json({ error: "push_outcome_unavailable" }, 503);
        }
      }

      if (reminder && (claimed.length < pending || transientErrors > 0 || skipped > 0 ||
        delivered + invalidTokens !== claimed.length)) {
        return json({ error: "reminder_delivery_pending" }, 503);
      }

      return json({
        claimed: claimed.length,
        delivered,
        invalidTokens,
        transientErrors,
        skipped,
      });
    } catch {
      return json({ error: "push_dispatch_unavailable" }, 503);
    }
  };
}
