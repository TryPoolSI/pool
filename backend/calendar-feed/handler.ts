import { type CalendarFeedRide, renderCalendarFeedIcs } from "./ics.ts";

type Options = {
  supabaseUrl: string;
  serviceRoleKey: string;
  appOrigin?: string;
  fetcher?: typeof fetch;
  now?: () => Date;
};

type FeedRpcResponse = {
  valid?: boolean;
  rides?: CalendarFeedRide[];
} | null;

const TOKEN_PATTERN = /^[a-f0-9]{64}$/;

const errorHeaders = {
  "Cache-Control": "private, no-store",
  "Content-Type": "text/plain; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
};

const calendarHeaders = {
  "Cache-Control": "private, max-age=300, no-transform",
  "Content-Disposition": 'inline; filename="pool-carpools.ics"',
  "Content-Type": "text/calendar; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
};

async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function calendarFeedHandler({
  supabaseUrl,
  serviceRoleKey,
  appOrigin,
  fetcher = fetch,
  now = () => new Date(),
}: Options) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { ...errorHeaders, Allow: "GET, HEAD" },
      });
    }

    if (!supabaseUrl || !serviceRoleKey) {
      return new Response("Calendar feed unavailable", {
        status: 503,
        headers: errorHeaders,
      });
    }

    const token = new URL(request.url).searchParams.get("token")?.trim() ?? "";
    if (!TOKEN_PATTERN.test(token)) {
      return new Response("Calendar feed not found", {
        status: 404,
        headers: errorHeaders,
      });
    }

    const digest = await sha256Hex(token);
    const rpcUrl = `${supabaseUrl.replace(/\/+$/, "")}/rest/v1/rpc/calendar_feed_for_token`;

    let rpcResponse: Response;
    try {
      rpcResponse = await fetcher(rpcUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${serviceRoleKey}`,
          apikey: serviceRoleKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ p_token_digest: digest }),
      });
    } catch {
      return new Response("Calendar feed unavailable", {
        status: 503,
        headers: errorHeaders,
      });
    }

    if (!rpcResponse.ok) {
      return new Response("Calendar feed unavailable", {
        status: 503,
        headers: errorHeaders,
      });
    }

    const payload = (await rpcResponse.json()) as FeedRpcResponse;
    if (!payload || !payload.valid) {
      return new Response("Calendar feed not found", {
        status: 404,
        headers: errorHeaders,
      });
    }

    const ics = renderCalendarFeedIcs(payload.rides ?? [], {
      appOrigin,
      now: now(),
    });

    return new Response(request.method === "HEAD" ? null : ics, {
      status: 200,
      headers: calendarHeaders,
    });
  };
}
