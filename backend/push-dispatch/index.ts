import { pushDispatchHandler } from "./handler.ts";

const vapidSubject = Deno.env.get("WEB_PUSH_VAPID_SUBJECT")?.trim();
const vapidPublicKey = Deno.env.get("WEB_PUSH_VAPID_PUBLIC_KEY")?.trim();
const vapidPrivateKey = Deno.env.get("WEB_PUSH_VAPID_PRIVATE_KEY")?.trim();

Deno.serve(
  pushDispatchHandler({
    supabaseUrl: Deno.env.get("SUPABASE_URL") ?? "",
    serviceRoleKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "",
    dispatchSecret: Deno.env.get("PUSH_DISPATCH_SECRET")?.trim(),
    expoAccessToken: Deno.env.get("EXPO_ACCESS_TOKEN")?.trim(),
    webPushVapid:
      vapidSubject && vapidPublicKey && vapidPrivateKey
        ? {
            subject: vapidSubject,
            publicKey: vapidPublicKey,
            privateKey: vapidPrivateKey,
          }
        : undefined,
  }),
);
