import assert from "node:assert/strict";
import { test } from "node:test";
import { handleInvitationMail } from "../supabase/functions/send-membership-invitation/handler.ts";

const id = "65e31833-6c17-4ce0-a28a-3dec86b66cbb";
const email = "recipient@example.test";
const token = "a".repeat(64);
const resend = {
  webOrigin: "https://pool.example.test",
  tokenSecret: "isolated-test-secret-not-used-externally",
  transport: { kind: "resend", from: "Pool <pool@example.test>", key: "unused" },
};
const mailpit = {
  ...resend,
  webOrigin: "http://localhost:3100",
  transport: { kind: "mailpit", origin: "http://supabase_inbucket_pool:8025" },
};

function fixture(config, {
  providerSucceeds = true,
  alreadyPending = false,
  mayMark = true,
  prepareError,
} = {}) {
  const prepared = [];
  const sent = [];
  const marked = [];
  const user = "f492841d-724e-4ba9-9fc3-47a121ab4da8";
  const handle = handleInvitationMail(config, {
    confirmedUserId: async (jwt) => jwt === "test-session" ? user : null,
    prepare: async (input) => {
      prepared.push(input);
      if (prepareError) return { data: null, error: { code: prepareError } };
      return {
        data: [{
          invitation_id: id,
          token: alreadyPending ? null : token,
          email: input.p_email,
          email_sent_at: alreadyPending ? "2026-12-05T10:00:00Z" : null,
        }],
        error: null,
      };
    },
    fetch: async (target, request) => {
      sent.push({ target: String(target), ...request });
      const receipt = config.transport.kind === "mailpit" ? { ID: "local" } : { id: "mock" };
      return providerSucceeds ? Response.json(receipt) : new Response(null, { status: 503 });
    },
    markSent: async (id) => {
      marked.push(id);
      return { data: mayMark, error: null };
    },
  });

  function send({ kind = "guardian", to = email, jwt = "test-session" } = {}) {
    return handle(new Request("http://localhost/functions/v1/send-membership-invitation", {
      method: "POST",
      headers: { Authorization: "Bearer " + jwt },
      body: JSON.stringify({ kind, scopeId: id, email: to, actorId: "forged" }),
    }));
  }
  return { user, prepared, sent, marked, send };
}

test("only a confirmed session can prepare mail, and only to one bare recipient address", async () => {
  const server = fixture(resend);
  assert.equal((await server.send({ jwt: "unconfirmed" })).status, 401);
  for (const to of ["Name<recipient@example.test>", "alice@example.test,bob@example.test"]) {
    assert.equal((await server.send({ to })).status, 400);
  }
  assert.deepEqual(server.prepared, []);
  assert.deepEqual(server.sent, []);
  const forbidden = fixture(resend, { prepareError: "PT404" });
  assert.equal((await forbidden.send()).status, 404);
  assert.deepEqual(forbidden.sent, []);
});

test("provider rejection does not mark delivery, and a retry uses the same private link and provider key", async () => {
  const failure = fixture(resend, { providerSucceeds: false });
  const failedResponse = await failure.send();
  assert.equal(failedResponse.status, 502);
  assert.deepEqual(await failedResponse.json(), { code: "delivery-unconfirmed" });
  assert.deepEqual(failure.marked, []);

  const success = fixture(resend);
  const sentResponse = await success.send({ to: " Recipient@EXAMPLE.TEST " });
  assert.deepEqual(await sentResponse.json(), { email });
  assert.equal(success.prepared[0].p_actor_id, success.user);
  assert.deepEqual(success.marked, [id]);
  assert.equal(success.sent[0].target, "https://api.resend.com/emails");
  assert.equal(success.sent[0].headers["Idempotency-Key"], "pool-membership-invitation/" + id);
  assert.deepEqual(success.sent[0].headers, failure.sent[0].headers);
  assert.equal(success.sent[0].body, failure.sent[0].body);
  const letter = JSON.parse(success.sent[0].body);
  assert.deepEqual(letter.to, [email]);
  assert.match(letter.text, new RegExp("https://pool\\.example\\.test/app/invitations#kind=guardian&token=" + token));
});

test("an already-sent invitation does not send again, and revocation wins over a late confirmation", async () => {
  const server = fixture(resend, { alreadyPending: true });
  assert.deepEqual(await (await server.send()).json(), { email, alreadyPending: true });
  assert.deepEqual(server.sent, []);
  assert.deepEqual(server.marked, []);

  const revoked = fixture(resend, { mayMark: false });
  const response = await revoked.send();
  assert.equal(response.status, 410);
  assert.deepEqual(await response.json(), { code: "invitation-closed" });
});

test("Mailpit captures Circle mail for synthetic recipients only", async () => {
  const server = fixture(mailpit);
  assert.equal((await server.send({ kind: "circle", to: "recipient@example.com" })).status, 400);
  assert.deepEqual(server.prepared, []);
  assert.deepEqual(await (await server.send({ kind: "circle" })).json(), { email });
  assert.equal(server.sent[0].target, "http://supabase_inbucket_pool:8025/api/v1/send");
  const letter = JSON.parse(server.sent[0].body);
  assert.deepEqual(letter.To, [{ Email: email }]);
  assert.match(letter.HTML, new RegExp("http://localhost:3100/app/invitations#kind=circle&amp;token=" + token));

  const misconfigured = fixture({ ...mailpit, webOrigin: resend.webOrigin });
  assert.equal((await misconfigured.send()).status, 503);
  assert.deepEqual(misconfigured.prepared, []);
});
