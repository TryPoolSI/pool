import type { PushMessage } from "./payload.ts";

export type PushOutcomeStatus = "delivered" | "transient_error" | "invalid_token";

export type PushOutcome<S extends string = PushOutcomeStatus> = {
  deviceId: string;
  dedupeKey: string;
  status: S;
};

export type ExpoItem = {
  deviceId: string;
  dedupeKey: string;
  token: string;
  message: PushMessage;
};

type ExpoTicket = {
  status?: string;
  details?: { error?: string };
};

const EXPO_ENDPOINT = "https://exp.host/--/api/v2/push/send";
const MAX_BATCH = 100;

export async function sendExpoNotifications(
  items: ExpoItem[],
  {
    expoAccessToken,
    fetcher = fetch,
  }: { expoAccessToken?: string; fetcher?: typeof fetch },
): Promise<PushOutcome[]> {
  const outcomes: PushOutcome[] = [];

  for (let i = 0; i < items.length; i += MAX_BATCH) {
    const chunk = items.slice(i, i + MAX_BATCH);
    const body = chunk.map((item) => ({
      to: item.token,
      title: item.message.title,
      body: item.message.body,
      sound: "default",
      data: { path: item.message.path },
    }));

    const headers: Record<string, string> = {
      Accept: "application/json",
      "Content-Type": "application/json",
    };
    if (expoAccessToken) {
      headers.Authorization = `Bearer ${expoAccessToken}`;
    }

    try {
      const response = await fetcher(EXPO_ENDPOINT, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8_000),
        redirect: "error",
      });
      if (!response.ok) {
        for (const item of chunk) {
          outcomes.push({ deviceId: item.deviceId, dedupeKey: item.dedupeKey, status: "transient_error" });
        }
        continue;
      }
      const parsed = (await response.json()) as { data?: ExpoTicket[] };
      const tickets = Array.isArray(parsed?.data) ? parsed.data : [];
      chunk.forEach((item, index) => {
        const ticket = tickets[index];
        if (ticket?.status === "ok") {
          outcomes.push({ deviceId: item.deviceId, dedupeKey: item.dedupeKey, status: "delivered" });
        } else if (ticket?.details?.error === "DeviceNotRegistered") {
          outcomes.push({ deviceId: item.deviceId, dedupeKey: item.dedupeKey, status: "invalid_token" });
        } else {
          outcomes.push({ deviceId: item.deviceId, dedupeKey: item.dedupeKey, status: "transient_error" });
        }
      });
    } catch {
      for (const item of chunk) {
        outcomes.push({ deviceId: item.deviceId, dedupeKey: item.dedupeKey, status: "transient_error" });
      }
    }
  }

  return outcomes;
}
