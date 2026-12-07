import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";

export function invitationArguments(actor, kind, scopeId, email) {
  return {
    p_actor_id: actor.id,
    p_kind: kind,
    p_scope_id: scopeId,
    p_email: email,
    p_token_secret: "disposable-invitation-fixture-key-2026",
  };
}

// Record delivery without sending mail. Recipients and membership commands
// still use real user sessions against the harness-owned backend.
export function invitationFixtures(status) {
  assert.equal(status.API_URL, "http://127.0.0.1:55321");
  const client = createClient(status.API_URL, status.SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const prepare = (actor, kind, scopeId, email) =>
    client.rpc(
      "prepare_email_invitation",
      invitationArguments(actor, kind, scopeId, email),
    );
  const markSent = (invitationId) =>
    client.rpc("mark_invitation_email_sent", { p_invitation_id: invitationId });
  const claimSend = (invitationId) =>
    client.rpc("claim_invitation_email_send", { p_invitation_id: invitationId });

  async function invite(actor, kind, scopeId, email) {
    const prepared = await prepare(actor, kind, scopeId, email);
    assert.ifError(prepared.error);
    const [invitation] = prepared.data;
    assert.match(invitation.token, /^[a-f0-9]{64}$/);
    const marked = await markSent(invitation.invitation_id);
    assert.ifError(marked.error);
    assert.equal(marked.data, true);
    return invitation;
  }

  return { prepare, claimSend, markSent, invite };
}
