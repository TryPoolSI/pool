import { rideRemindersHandler } from "./handler.ts";

Deno.serve(
  rideRemindersHandler({
    supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
    serviceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    dispatchSecret: Deno.env.get("REMINDER_DISPATCH_SECRET")?.trim(),
    webhookUrl: Deno.env.get("REMINDER_WEBHOOK_URL")?.trim(),
    webhookToken: Deno.env.get("REMINDER_WEBHOOK_TOKEN")?.trim(),
  }),
);
