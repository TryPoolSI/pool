import { rideStopsHandler } from "./handler.ts";

const publishableKeys = JSON.parse(
  Deno.env.get("SUPABASE_PUBLISHABLE_KEYS") ?? "{}",
);

Deno.serve(rideStopsHandler({
  supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
  publishableKey: publishableKeys.default ??
    Deno.env.get("SUPABASE_ANON_KEY") ?? "",
  mapboxPublicToken: Deno.env.get("MAPBOX_PUBLIC_TOKEN")?.trim(),
  mapboxRoutingToken: Deno.env.get("MAPBOX_ROUTING_TOKEN")?.trim(),
}));
