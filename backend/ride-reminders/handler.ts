import {
  deduplicateDueReminders,
  formatPreRideReminder,
  type DueRideReminder,
  type ReminderMessage,
} from "./copy.ts";

export type ReminderDeliveryResult = {
  ok: boolean;
  status?: number;
};

export type ReminderDeliverer = (
  message: ReminderMessage,
) => Promise<ReminderDeliveryResult>;

export type RideRemindersOptions = {
  supabaseUrl: string;
  serviceRoleKey: string;
  dispatchSecret?: string;
  webhookUrl?: string;
  webhookToken?: string;
  fetcher?: typeof fetch;
  deliver?: ReminderDeliverer;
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

function isDueReminder(value: unknown): value is DueRideReminder {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.ride_id === "string" &&
    typeof row.user_id === "string" &&
    (row.reminder_kind === "driver_pre_ride" ||
      row.reminder_kind === "family_pre_ride") &&
    typeof row.lead_minutes === "number" &&
    Number.isFinite(row.lead_minutes) &&
    typeof row.starts_at === "string" &&
    typeof row.timezone === "string" &&
    typeof row.pickup_summary === "string" &&
    typeof row.destination_summary === "string"
  );
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function rideRemindersHandler({
  supabaseUrl,
  serviceRoleKey,
  dispatchSecret,
  webhookUrl,
  webhookToken,
  fetcher = fetch,
  deliver,
}: RideRemindersOptions) {
  const sendMessage: ReminderDeliverer | null =
    deliver ??
    (webhookUrl
      ? async (message) => {
          const response = await fetcher(webhookUrl, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...(webhookToken ? { Authorization: `Bearer ${webhookToken}` } : {}),
            },
            body: JSON.stringify({
              dedupeKey: message.dedupeKey,
              rideId: message.rideId,
              userId: message.userId,
              reminderKind: message.reminderKind,
              leadMinutes: message.leadMinutes,
              title: message.title,
              body: message.body,
              url: message.url,
            }),
            signal: AbortSignal.timeout(5_000),
            redirect: "error",
          });
          return { ok: response.ok, status: response.status };
        }
      : null);

  return async (request: Request) => {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers });
    }
    if (request.method !== "POST") {
      return json({ error: "method_not_allowed" }, 405);
    }

    const secret = dispatchSecret?.trim();
    if (!secret || !supabaseUrl || !serviceRoleKey || !sendMessage) {
      return json({ error: "dispatcher_not_configured" }, 503);
    }

    const authorization = request.headers.get("authorization") ?? "";
    const match = /^Bearer ([^\s]+)$/.exec(authorization);
    if (!match || !constantTimeEqual(match[1], secret)) {
      return json({ error: "unauthorized" }, 401);
    }

    let payload: { now?: unknown; limit?: unknown } = {};
    const raw = (await request.text()).trim();
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return json({ error: "invalid_request" }, 400);
        }
        payload = parsed as { now?: unknown; limit?: unknown };
      } catch {
        return json({ error: "invalid_request" }, 400);
      }
    }

    const rpcBody: Record<string, unknown> = {};
    if (payload.now !== undefined) {
      if (typeof payload.now !== "string" || !Number.isFinite(Date.parse(payload.now))) {
        return json({ error: "invalid_request" }, 400);
      }
      rpcBody.p_now = payload.now;
    }
    if (payload.limit !== undefined) {
      if (
        typeof payload.limit !== "number" ||
        !Number.isInteger(payload.limit) ||
        payload.limit < 1 ||
        payload.limit > 500
      ) {
        return json({ error: "invalid_request" }, 400);
      }
      rpcBody.p_limit = payload.limit;
    }

    try {
      const callRpc = (name: string, body: Record<string, unknown>) =>
        fetcher(`${supabaseUrl}/rest/v1/rpc/${name}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${serviceRoleKey}`,
            apikey: serviceRoleKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(10_000),
          redirect: "error",
        });

      const response = await callRpc("ride_reminders_due", rpcBody);
      if (!response.ok) {
        return json({ error: "reminder_claim_failed" }, 503);
      }
      const rows = await response.json();
      if (!Array.isArray(rows) || !rows.every(isDueReminder)) {
        return json({ error: "reminder_claim_failed" }, 503);
      }

      const dispatchNow =
        typeof payload.now === "string"
          ? payload.now
          : new Date().toISOString();
      const unique = deduplicateDueReminders(rows);
      const messages = unique.map((row) =>
        formatPreRideReminder(row, row.claimed_at ?? dispatchNow),
      );

      let delivered = 0;
      let failed = 0;
      for (const message of messages) {
        const keyBody = {
          p_ride_id: message.rideId,
          p_user_id: message.userId,
          p_reminder_kind: message.reminderKind,
        };
        let sent = false;
        try {
          const outcome = await sendMessage(message);
          sent = outcome.ok;
        } catch {
          sent = false;
        }

        if (sent) {
          try {
            const ack = await callRpc("ride_reminder_delivered", keyBody);
            if (ack.ok) {
              delivered += 1;
            } else {
              failed += 1;
            }
          } catch {
            failed += 1;
          }
        } else {
          failed += 1;
          try {
            await callRpc("ride_reminder_release", keyBody);
          } catch {
            // Lease expiration in ride_reminders_due ensures eventual retry.
          }
        }
      }

      return json({
        claimed: messages.length,
        delivered,
        failed,
        deliveryConfigured: true,
        messages,
      });
    } catch {
      return json({ error: "reminder_dispatch_unavailable" }, 503);
    }
  };
}
