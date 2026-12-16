import { pathToFileURL } from "node:url";

export async function dispatchRideReminders(
  env = process.env,
  fetcher = fetch,
) {
  const rawUrl = (env.SUPABASE_URL || "").trim();
  const secret = (env.REMINDER_DISPATCH_SECRET || "").trim();
  if (!rawUrl || !secret) {
    throw new Error("Missing SUPABASE_URL or REMINDER_DISPATCH_SECRET");
  }

  let endpoint;
  try {
    const base = new URL(rawUrl);
    if (
      base.protocol !== "https:" &&
      !(
        base.protocol === "http:" &&
        (base.hostname === "127.0.0.1" || base.hostname === "localhost")
      )
    ) {
      throw new Error("Unsupported SUPABASE_URL protocol");
    }
    endpoint = new URL("/functions/v1/ride-reminders", base.origin).href;
  } catch (error) {
    throw new Error(
      error instanceof Error ? error.message : "Invalid SUPABASE_URL",
    );
  }

  const response = await fetcher(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({}),
    signal: AbortSignal.timeout(30_000),
    redirect: "error",
  });

  if (!response.ok) {
    throw new Error(`Reminder dispatch failed with status ${response.status}`);
  }

  const summary = await response.json();
  if (
    !summary ||
    typeof summary !== "object" ||
    typeof summary.claimed !== "number" ||
    typeof summary.delivered !== "number" ||
    typeof summary.failed !== "number"
  ) {
    throw new Error("Reminder dispatch returned an invalid summary");
  }

  if (summary.failed > 0) {
    throw new Error(
      `Reminder dispatch failed to deliver ${summary.failed} of ${summary.claimed} claimed reminders`,
    );
  }

  return {
    claimed: summary.claimed,
    delivered: summary.delivered,
    failed: summary.failed,
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const result = await dispatchRideReminders();
  console.log(
    `Pre-ride reminders dispatched: claimed=${result.claimed} delivered=${result.delivered} failed=${result.failed}`,
  );
}
