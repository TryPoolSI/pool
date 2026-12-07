import { createClient } from "npm:@supabase/supabase-js@2.118.0";
import { createGmailSender } from "./gmail.ts";
import { handleInvitationMail } from "./handler.ts";

function projectSecret() {
  const current = Deno.env.get("SUPABASE_SECRET_KEYS");
  return (current ? JSON.parse(current).default : undefined) ??
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
}

const backend = createClient(
  Deno.env.get("SUPABASE_URL") ?? "",
  projectSecret(),
  {
    auth: { autoRefreshToken: false, persistSession: false },
  },
);
const localMailbox = Deno.env.get("POOL_INVITATION_MAILPIT_URL");
const gmailAddress = Deno.env.get("POOL_INVITATION_GMAIL_ADDRESS")?.trim();
const gmailAppPassword = Deno.env.get("POOL_INVITATION_GMAIL_APP_PASSWORD")
  ?.replace(/\s/g, "");
const providerKey = Deno.env.get("POOL_INVITATION_RESEND_API_KEY");

Deno.serve(handleInvitationMail({
  webOrigin: Deno.env.get("POOL_INVITATION_WEB_ORIGIN") ?? "",
  tokenSecret: Deno.env.get("POOL_INVITATION_TOKEN_SECRET") ?? "",
  transport: localMailbox
    ? { kind: "mailpit", origin: localMailbox }
    : gmailAddress && gmailAppPassword
    ? { kind: "gmail", send: createGmailSender(gmailAddress, gmailAppPassword) }
    : providerKey
    ? {
      kind: "resend",
      key: providerKey,
      from: Deno.env.get("POOL_INVITATION_FROM") ?? "",
    }
    : null,
}, {
  async confirmedUserId(token) {
    const { data: { user }, error } = await backend.auth.getUser(token);
    return !error && user?.email && user.email_confirmed_at &&
        !user.is_anonymous
      ? user.id
      : null;
  },
  async prepare(input) {
    const { data, error } = await backend.rpc(
      "prepare_email_invitation",
      input,
    );
    return { data, error };
  },
  async markSent(id) {
    return await backend.rpc("mark_invitation_email_sent", {
      p_invitation_id: id,
    });
  },
  async claimSend(id) {
    return await backend.rpc("claim_invitation_email_send", {
      p_invitation_id: id,
    });
  },
  fetch,
}));
