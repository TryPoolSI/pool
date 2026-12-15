import { calendarFeedHandler } from "./handler.ts";

Deno.serve(
  calendarFeedHandler({
    supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
    serviceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    appOrigin: Deno.env.get("APP_ORIGIN")?.trim(),
  }),
);
