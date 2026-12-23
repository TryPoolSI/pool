import { Fields } from "../src/services/fields.ts";
import {
  SHARED_AUTH_STORAGE_KEY,
  createSynchronizedAuthStorage,
} from "../src/lib/supabase/shared-storage.ts";
import {
  sessionEndReason,
  subscribeSessionEnd,
} from "../src/services/session-end.ts";
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import test, { after, beforeEach, mock } from "node:test";
import {
  AuthRetryableFetchError,
  createClient as createRealSupabaseClient,
} from "@supabase/supabase-js";
import { registerAuthTestLoader } from "./auth-test-loader.mjs";

const loader = registerAuthTestLoader();
const auth = {};
const recoveryAuth = {};
let rpc = async () => ({ data: { revoked_count: 0 }, error: null });
let recoveryRpc = async (...args) => rpc(...args);
const emailAuth = {};
const emailUpdateAuth = {};
let makeClient = () => ({ auth, rpc: (...args) => rpc(...args) });
let makeRecoveryClient = () => ({
  auth: recoveryAuth,
  rpc: (...args) => recoveryRpc(...args),
});
let invitation = null;
const identity = {
  id: "one",
  email: "one@example.test",
  email_confirmed_at: "yes",
};
mock.module(new URL("../src/lib/supabase/client.ts", import.meta.url).href, {
  exports: {
    createClient: () => makeClient(),
    createEmailActionClient: () => ({ auth: emailAuth }),
    createEmailUpdateClient: () => ({ auth: emailUpdateAuth }),
    createRecoveryClient: () => makeRecoveryClient(),
  },
});
mock.module(new URL("../src/lib/supabase/storage.ts", import.meta.url).href, {
  exports: { storage: { getItem: async () => invitation } },
});
mock.module(new URL("../src/lib/navigation.ts", import.meta.url).href, {
  exports: {
    redirect: (target) => {
      throw new Error(`redirect:${target}`);
    },
  },
});
const actions = await import("../src/services/auth.ts");
loader.deregister();
after(() => mock.restoreAll());
beforeEach(() => {
  invitation = null;
  rpc = mock.fn(async () => ({ data: { revoked_count: 0 }, error: null }));
  recoveryRpc = (...args) => rpc(...args);
  makeClient = () => ({ auth, rpc: (...args) => rpc(...args) });
  makeRecoveryClient = () => ({
    auth: recoveryAuth,
    rpc: (...args) => recoveryRpc(...args),
  });
  for (const key of [
    "signUp",
    "signInWithPassword",
    "resetPasswordForEmail",
    "updateUser",
    "signOut",
    "verifyOtp",
    "exchangeCodeForSession",
  ])
    auth[key] = mock.fn(async () => ({ data: {}, error: null }));
  let clearNextGetSession = false;
  auth.signOut = mock.fn(async () => {
    clearNextGetSession = true;
    return { data: {}, error: null };
  });
  auth.getUser = mock.fn(async () => ({
    data: { user: identity },
    error: null,
  }));
  auth.getSession = mock.fn(async () => {
    if (clearNextGetSession) {
      clearNextGetSession = false;
      return { data: { session: null } };
    }
    return {
      data: {
        session: {
          user: identity,
          access_token: "access-token",
          refresh_token: "refresh-token",
        },
      },
    };
  });
  recoveryAuth.setSession = mock.fn(async () => ({
    data: {
      user: identity,
      session: { user: identity, access_token: "access-token", refresh_token: "refresh-token" },
    },
    error: null,
  }));
  recoveryAuth.getUser = mock.fn(async () => ({
    data: { user: identity },
    error: null,
  }));
  recoveryAuth.updateUser = mock.fn(async () => ({ data: { user: identity }, error: null }));
  recoveryAuth.signOut = mock.fn(async () => ({ error: null }));
  recoveryAuth.dispose = mock.fn(async () => {});
  emailUpdateAuth.setSession = mock.fn(async () => ({ data: { user: identity }, error: null }));
  emailUpdateAuth.updateUser = mock.fn(async () => ({ error: null }));
  emailUpdateAuth.dispose = mock.fn(async () => {});
  emailAuth.resend = mock.fn(async () => ({ error: null }));
  emailAuth.verifyOtp = mock.fn(async () => ({
    data: { user: identity },
    error: null,
  }));
});
function form(fields) {
  const data = new Fields();
  for (const [key, value] of Object.entries(fields)) data.set(key, value);
  return data;
}

test("email change uses the verified account from the form and the project's email links", async () => {
  const fields = form({ email: "  New@Example.test  ", next: "https://evil.example" });
  assert.match((await actions.requestEmailChange("another-account", fields)).error, /Sign in again/);
  assert.equal(emailUpdateAuth.setSession.mock.callCount(), 0);

  emailUpdateAuth.setSession.mock.mockImplementationOnce(async () => ({
    data: { user: { ...identity, id: "another-account" } },
    error: null,
  }));
  assert.match((await actions.requestEmailChange(identity.id, fields)).error, /Sign in again/);
  assert.equal(emailUpdateAuth.updateUser.mock.callCount(), 0);

  const state = await actions.requestEmailChange(identity.id, fields);
  assert.match(state.message, /Check both one@example.test and new@example.test/);
  assert.deepEqual(emailUpdateAuth.updateUser.mock.calls[0].arguments, [{ email: "new@example.test" }]);
  assert.equal(auth.updateUser.mock.callCount(), 0);
  assert.equal(emailUpdateAuth.dispose.mock.callCount(), 2);
});

test("sign-in rejects provider errors/unconfirmed identities and validates the destination", async () => {
  const data = form({
    email: "One@Example.test ",
    password: "valid-password",
    next: "//evil.example",
  });
  auth.signInWithPassword.mock.mockImplementation(async () => ({
    error: { message: "provider secret" },
  }));
  const refusal = await actions.signIn({}, data);
  const refused = refusal.error;
  assert.match(refused, /email and password didn.t work/);
  assert.doesNotMatch(refused, /provider secret/);
  // Only an unconfirmed address offers to send the confirmation email again.
  assert.equal(refusal.unconfirmed, undefined);
  const confirmFirst = {
    error: "Confirm your email first. Open the link Pool sent you, then sign in.",
    unconfirmed: true,
  };
  auth.signInWithPassword.mock.mockImplementation(async () => ({
    error: { code: "email_not_confirmed", message: "provider secret" },
  }));
  assert.deepEqual(await actions.signIn({}, data), confirmFirst);
  auth.signInWithPassword.mock.mockImplementation(async () => ({
    error: { code: "over_request_rate_limit", status: 429 },
  }));
  assert.equal((await actions.signIn({}, data)).unconfirmed, undefined);
  auth.signInWithPassword.mock.mockImplementation(async () => ({
    error: null,
  }));
  auth.getUser.mock.mockImplementation(async () => ({
    data: { user: { ...identity, email_confirmed_at: null } },
    error: null,
  }));
  assert.deepEqual(await actions.signIn({}, data), confirmFirst);
  auth.getUser.mock.mockImplementation(async () => ({
    data: { user: identity },
    error: null,
  }));
  await assert.rejects(actions.signIn({}, data), /^Error: redirect:\/app$/);
  assert.equal(
    auth.signInWithPassword.mock.calls.at(-1).arguments[0].email,
    "one@example.test",
  );
});

test("signup validates adult attestation/password server-side and mail never trusts redirect headers", async () => {
  const fields = { email: "one@example.test", password: "valid-password" };
  assert.match((await actions.signUp({}, form(fields))).error, /at least 18/);
  assert.equal(auth.signUp.mock.callCount(), 0);
  assert.match(
    (
      await actions.signUp(
        {},
        form({ ...fields, adult: "yes", password: "short" }),
      )
    ).error,
    /at least 12 characters/,
  );
  assert.equal(auth.signUp.mock.callCount(), 0);
  const state = await actions.signUp(
    {},
    form({ ...fields, adult: "yes", next: "https://evil.example" }),
  );
  assert.match(state.message, /Check your email/);
  assert.deepEqual(auth.signUp.mock.calls[0].arguments, [fields]);
});

test("password sign-in resumes a pending invitation after confirmation and honors explicit return paths", async () => {
  const credentials = {
    email: identity.email,
    password: "valid-password",
  };
  invitation = `https://pool.example/app/invitations#kind=guardian&token=${"a".repeat(64)}`;
  await assert.rejects(
    actions.signIn({}, form(credentials)),
    /^Error: redirect:\/app$/,
  );
  await assert.rejects(
    actions.signIn({}, form({ ...credentials, resume_invitation: "yes" })),
    /^Error: redirect:\/app\/invitations$/,
  );
  await assert.rejects(
    actions.signIn({}, form({ ...credentials, resume_invitation: "yes", next: "/app/attention" })),
    /^Error: redirect:\/app\/attention$/,
  );
  invitation = "invalid";
  await assert.rejects(
    actions.signIn({}, form(credentials)),
    /^Error: redirect:\/app$/,
  );
});

test("signup masks duplicate accounts and gives actionable cooldown feedback", async () => {
  const data = form({
    email: identity.email,
    password: "valid-password",
    adult: "yes",
  });
  const accepted = await actions.signUp({}, data);
  for (const code of ["user_already_exists", "email_exists"]) {
    auth.signUp.mock.mockImplementation(async () => ({ error: { code } }));
    assert.deepEqual(await actions.signUp({}, data), accepted);
  }
  auth.signUp.mock.mockImplementation(async () => ({
    error: { code: "over_email_send_rate_limit", message: "provider detail" },
  }));
  const cooldown = (await actions.signUp({}, data)).error;
  assert.match(cooldown, /too many tries\. Wait a few minutes/);
  assert.doesNotMatch(cooldown, /provider detail/);
});

test("resend validates email and gives the same response for account-specific provider results", async () => {
  assert.deepEqual(
    await actions.resendConfirmation({}, form({ email: "bad email" })),
    { error: "Enter a valid email address." },
  );
  assert.equal(emailAuth.resend.mock.callCount(), 0);
  const data = form({ email: " One@Example.test " });
  const accepted = await actions.resendConfirmation({}, data);
  assert.match(accepted.message, /If this address still needs confirmation/);
  assert.deepEqual(emailAuth.resend.mock.calls[0].arguments, [
    { email: "one@example.test", type: "signup" },
  ]);
  for (const code of ["user_not_found", "over_email_send_rate_limit", "unexpected_failure"]) {
    emailAuth.resend.mock.mockImplementation(async () => ({ error: { code } }));
    assert.deepEqual(await actions.resendConfirmation({}, data), accepted);
  }
  emailAuth.resend.mock.mockImplementation(async () => ({
    error: new AuthRetryableFetchError("private provider detail", 0),
  }));
  assert.deepEqual(await actions.resendConfirmation({}, data), {
    error: "Check your connection and try again.",
  });
});

test("recovery/reset failures are useful, do not expose provider details, and require verified identity", async () => {
  const data = form({ email: "one@example.test" });
  assert.match(
    (await actions.requestRecovery({}, data)).message,
    /If an account matches/,
  );
  auth.resetPasswordForEmail.mock.mockImplementation(async () => ({
    error: { message: "private provider detail" },
  }));
  const recovery = (await actions.requestRecovery({}, data)).error;
  assert.match(recovery, /couldn.t send the reset email/);
  assert.doesNotMatch(recovery, /private provider detail/);
  const passwords = form({
    password: "new-password-123",
    confirmation: "new-password-123",
    expected_user_id: identity.id,
  });
  recoveryAuth.setSession.mock.mockImplementationOnce(async () => ({
    data: { user: null, session: null },
    error: null,
  }));
  await assert.rejects(
    actions.resetPassword({}, passwords),
    /redirect:\/auth\/error/,
  );
  assert.equal(recoveryAuth.updateUser.mock.callCount(), 0);
  assert.equal(auth.updateUser.mock.callCount(), 0);
  recoveryAuth.updateUser.mock.mockImplementationOnce(async () => ({
    error: { message: "weak or reused" },
  }));
  const rejected = (await actions.resetPassword({}, passwords)).error;
  assert.match(rejected, /couldn.t save that password\. Choose a different one/);
  assert.doesNotMatch(rejected, /weak or reused/);
  await assert.rejects(
    actions.resetPassword({}, passwords),
    /redirect:\/sign-in\?message=password-updated/,
  );
  assert.equal(rpc.mock.callCount(), 1);
  assert.deepEqual(rpc.mock.calls[0].arguments, [
    "mcp_revoke_all_connections",
    { p_reason: "account_recovery" },
  ]);
  assert.deepEqual(recoveryAuth.signOut.mock.calls[0].arguments, [{ scope: "global" }]);
  assert.deepEqual(auth.signOut.mock.calls[0].arguments, [{ scope: "local" }]);
  assert.equal(recoveryAuth.dispose.mock.callCount(), 3);

  // Transient error retries once and succeeds.
  let rpcAttempts = 0;
  rpc = mock.fn(async () => {
    rpcAttempts += 1;
    return rpcAttempts === 1
      ? { data: null, error: { message: "transient" } }
      : { data: { revoked_count: 1 }, error: null };
  });
  await assert.rejects(
    actions.resetPassword({}, passwords),
    /redirect:\/sign-in\?message=password-updated/,
  );
  assert.equal(rpcAttempts, 2);

  // Persistent revocation error with successful global sign-out redirects with warning flag.
  rpc = mock.fn(async () => ({ data: null, error: { message: "db_down" } }));
  await assert.rejects(
    actions.resetPassword({}, passwords),
    /redirect:\/sign-in\?message=password-updated-agents-unconfirmed$/,
  );
  assert.equal(rpc.mock.callCount(), 2);

  // Persistent thrown exception with successful global sign-out also redirects with warning flag.
  rpc = mock.fn(async () => {
    throw new Error("network_down");
  });
  await assert.rejects(
    actions.resetPassword({}, passwords),
    /redirect:\/sign-in\?message=password-updated-agents-unconfirmed$/,
  );
  assert.equal(rpc.mock.callCount(), 2);

  // Revocation failure + global sign-out failure with local session still mounted keeps inline error.
  rpc = mock.fn(async () => ({ data: null, error: { message: "db_down" } }));
  recoveryAuth.signOut.mock.mockImplementationOnce(async () => ({
    error: { message: "signout_down" },
  }));
  auth.signOut.mock.mockImplementationOnce(async () => ({
    error: { message: "local_down" },
  }));
  const bothFailed = await actions.resetPassword({}, passwords);
  assert.equal(rpc.mock.callCount(), 2);
  assert.match(bothFailed.error, /couldn.t confirm that connected agents were disconnected or sign you out/);
  assert.doesNotMatch(bothFailed.error, /db_down|signout_down|local_down/);

  // Revocation success + global sign-out failure with local session still mounted keeps inline sign-out error.
  rpc = mock.fn(async () => ({ data: { revoked_count: 1 }, error: null }));
  recoveryAuth.signOut.mock.mockImplementationOnce(async () => ({
    error: { message: "signout_down" },
  }));
  auth.signOut.mock.mockImplementationOnce(async () => ({
    error: { message: "local_down" },
  }));
  const signOutFailed = await actions.resetPassword({}, passwords);
  assert.match(signOutFailed.error, /couldn.t sign you out/);
  assert.doesNotMatch(signOutFailed.error, /signout_down|local_down/);

  // Revocation success + global sign-out failure with local session cleared redirects to dedicated warning.
  rpc = mock.fn(async () => ({ data: { revoked_count: 1 }, error: null }));
  recoveryAuth.signOut.mock.mockImplementationOnce(async () => ({
    error: { message: "signout_down" },
  }));
  let localCleared = false;
  auth.getSession = mock.fn(async () => ({
    data: {
      session: localCleared
        ? null
        : { user: identity, access_token: "access-token", refresh_token: "refresh-token" },
    },
  }));
  auth.signOut.mock.mockImplementationOnce(async () => {
    localCleared = true;
    return { error: { message: "signout_down" } };
  });
  await assert.rejects(
    actions.resetPassword({}, passwords),
    /redirect:\/sign-in\?message=password-updated-signout-unconfirmed$/,
  );
});

test("resetPassword bounds stalled revocation RPCs and still runs global sign-out", async () => {
  const passwords = form({
    password: "new-password-123",
    confirmation: "new-password-123",
    expected_user_id: identity.id,
  });

  // Never-resolving plain promise hits overall deadline and signs out globally.
  rpc = mock.fn(() => new Promise(() => {}));
  await assert.rejects(
    actions.resetPassword({}, passwords, { revocationTimeoutMs: 40 }),
    /redirect:\/sign-in\?message=password-updated-agents-unconfirmed$/,
  );
  assert.equal(rpc.mock.callCount(), 1);
  assert.deepEqual(recoveryAuth.signOut.mock.calls.at(-1).arguments, [{ scope: "global" }]);
  assert.deepEqual(auth.signOut.mock.calls.at(-1).arguments, [{ scope: "local" }]);

  // PostgREST-style builder receives auth header and abortSignal which is aborted at deadline.
  let capturedSignal;
  let capturedAuthHeader;
  rpc = mock.fn(() => ({
    setHeader(name, value) {
      if (name === "Authorization") capturedAuthHeader = value;
      return this;
    },
    abortSignal(signal) {
      capturedSignal = signal;
      return new Promise(() => {});
    },
  }));
  await assert.rejects(
    actions.resetPassword({}, passwords, { revocationTimeoutMs: 40 }),
    /redirect:\/sign-in\?message=password-updated-agents-unconfirmed$/,
  );
  assert.equal(rpc.mock.callCount(), 1);
  assert.equal(capturedAuthHeader, "Bearer access-token");
  assert.equal(capturedSignal?.aborted, true);
  assert.deepEqual(recoveryAuth.signOut.mock.calls.at(-1).arguments, [{ scope: "global" }]);
  assert.deepEqual(auth.signOut.mock.calls.at(-1).arguments, [{ scope: "local" }]);
});

function makeTestJwt(sub, expOffsetSec = 3600) {
  const encode = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const nowSec = Math.floor(Date.now() / 1000);
  return `${encode({ alg: "HS256", typ: "JWT" })}.${encode({
    sub,
    role: "authenticated",
    iat: nowSec,
    exp: nowSec + expOffsetSec,
  })}.sig`;
}

function createMemoryStorage() {
  const store = new Map();
  return {
    store,
    storage: {
      getItem: (key) => store.get(key) ?? null,
      setItem: (key, value) => {
        store.set(key, value);
      },
      removeItem: (key) => {
        store.delete(key);
      },
    },
  };
}

test("real Supabase SDK resetPassword pins revocation and logout to Account A when another tab switches to Account B", async () => {
  const userA = {
    id: "11111111-1111-4111-8111-111111111111",
    email: "a@example.test",
    email_confirmed_at: "2026-01-01T00:00:00Z",
    is_anonymous: false,
  };
  const userB = {
    id: "22222222-2222-4222-8222-222222222222",
    email: "b@example.test",
    email_confirmed_at: "2026-01-01T00:00:00Z",
    is_anonymous: false,
  };
  const jwtA = makeTestJwt(userA.id);
  const jwtB = makeTestJwt(userB.id);
  const nowSec = Math.floor(Date.now() / 1000);
  const { store, storage } = createMemoryStorage();
  store.set(
    "pool-auth-v2",
    JSON.stringify({
      access_token: jwtA,
      refresh_token: "refresh-a",
      token_type: "bearer",
      expires_in: 3600,
      expires_at: nowSec + 3600,
      user: userA,
    }),
  );

  const requests = [];
  let revokeAttempt = 0;
  const mockFetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const authHeader = headers.get("Authorization");
    requests.push({ method, url, authHeader });

    if (url.endsWith("/auth/v1/user") && method === "GET") {
      const user = authHeader === `Bearer ${jwtB}` ? userB : userA;
      return new Response(JSON.stringify(user), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/auth/v1/user") && method === "PUT") {
      return new Response(JSON.stringify(userA), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.endsWith("/rest/v1/rpc/mcp_revoke_all_connections") && method === "POST") {
      revokeAttempt += 1;
      if (revokeAttempt === 1) {
        // Simulate another browser tab switching the shared session to Account B mid-recovery.
        store.set(
          "pool-auth-v2",
          JSON.stringify({
            access_token: jwtB,
            refresh_token: "refresh-b",
            token_type: "bearer",
            expires_in: 3600,
            expires_at: nowSec + 3600,
            user: userB,
          }),
        );
        return new Response(JSON.stringify({ message: "transient_failure" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ revoked_count: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/auth/v1/logout") && method === "POST") {
      return new Response(null, { status: 204 });
    }
    return new Response("unexpected", { status: 500 });
  };

  const sharedClient = createRealSupabaseClient(
    "https://auth.pool.example",
    "sb_publishable_test",
    {
      auth: {
        storage,
        storageKey: "pool-auth-v2",
        persistSession: true,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      global: { fetch: mockFetch },
    },
  );
  const recoveryClient = createRealSupabaseClient(
    "https://auth.pool.example",
    "sb_publishable_test",
    {
      auth: {
        storageKey: "pool-recovery-real-switch",
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
        skipAutoInitialize: true,
        flowType: "implicit",
      },
      global: { fetch: mockFetch },
    },
  );
  makeClient = () => sharedClient;
  makeRecoveryClient = () => recoveryClient;
  const sharedEvents = [];
  const { data: sharedSub } = sharedClient.auth.onAuthStateChange((event) => {
    sharedEvents.push(event);
  });

  try {
    const passwords = form({
      password: "new-password-123",
      confirmation: "new-password-123",
    });
    const outcome = await actions.resetPassword({}, passwords, {
      expectedUserId: userA.id,
    });
    assert.match(outcome.message ?? "", /Another account is now signed in on this browser, so its session was left untouched/);
    assert.equal(outcome.error, undefined);

    assert.equal(revokeAttempt, 2);
    assert.ok(requests.length >= 5);
    for (const req of requests) {
      assert.equal(
        req.authHeader,
        `Bearer ${jwtA}`,
        `Expected Account A bearer token for ${req.method} ${req.url}, got ${req.authHeader}`,
      );
      assert.ok(!String(req.authHeader).includes(jwtB));
    }
    assert.equal(
      requests.filter((r) => r.url.endsWith("/rest/v1/rpc/mcp_revoke_all_connections")).length,
      2,
    );
    assert.equal(
      requests.filter((r) => r.url.includes("/auth/v1/logout?scope=global")).length,
      1,
    );
    assert.equal(
      requests.filter((r) => r.url.includes("/auth/v1/logout?scope=local")).length,
      0,
    );
    assert.ok(!sharedEvents.includes("SIGNED_OUT"));
    const saved = JSON.parse(store.get("pool-auth-v2") ?? "null");
    assert.equal(saved?.user?.id, userB.id);
    assert.equal(saved?.access_token, jwtB);
  } finally {
    sharedSub.subscription.unsubscribe();
    await sharedClient.auth.dispose();
  }
});

test("real Supabase SDK resetPassword rejects submission when account switched to Account B before submit", async () => {
  const userA = {
    id: "44444444-4444-4444-8444-444444444444",
    email: "a-switch@example.test",
    email_confirmed_at: "2026-01-01T00:00:00Z",
    is_anonymous: false,
  };
  const userB = {
    id: "55555555-5555-4555-8555-555555555555",
    email: "b-switch@example.test",
    email_confirmed_at: "2026-01-01T00:00:00Z",
    is_anonymous: false,
  };
  const jwtA = makeTestJwt(userA.id);
  const jwtB = makeTestJwt(userB.id);
  const nowSec = Math.floor(Date.now() / 1000);
  const passwords = form({
    password: "new-password-123",
    confirmation: "new-password-123",
  });

  for (const scenario of ["storage-switch", "tampered-user-object", "server-getUser-mismatch"]) {
    const { store, storage } = createMemoryStorage();
    const sessionUser = scenario === "tampered-user-object" ? userA : scenario === "server-getUser-mismatch" ? userA : userB;
    const sessionToken = scenario === "server-getUser-mismatch" ? jwtA : jwtB;
    store.set(
      SHARED_AUTH_STORAGE_KEY,
      JSON.stringify({
        access_token: sessionToken,
        refresh_token: scenario === "server-getUser-mismatch" ? "refresh-a" : "refresh-b",
        token_type: "bearer",
        expires_in: 3600,
        expires_at: nowSec + 3600,
        user: sessionUser,
      }),
    );

    const requests = [];
    const mockFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      requests.push({ method, url, authHeader: headers.get("Authorization") });
      if (url.endsWith("/auth/v1/user") && method === "GET") {
        // Server identifies the bearer token as Account B.
        return new Response(JSON.stringify(userB), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected request in ${scenario}: ${method} ${url}`);
    };

    const sharedClient = createRealSupabaseClient(
      "https://auth.pool.example",
      "sb_publishable_test",
      {
        auth: {
          storage: createSynchronizedAuthStorage(storage, SHARED_AUTH_STORAGE_KEY),
          storageKey: SHARED_AUTH_STORAGE_KEY,
          persistSession: true,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
        global: { fetch: mockFetch },
      },
    );
    const recoveryClient = createRealSupabaseClient(
      "https://auth.pool.example",
      "sb_publishable_test",
      {
        auth: {
          storageKey: `pool-recovery-pre-switch-${scenario}`,
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
          skipAutoInitialize: true,
          flowType: "implicit",
        },
        global: { fetch: mockFetch },
      },
    );
    makeClient = () => sharedClient;
    makeRecoveryClient = () => recoveryClient;
    const sharedEvents = [];
    const { data: sub } = sharedClient.auth.onAuthStateChange((event) => {
      sharedEvents.push(event);
    });

    try {
      const result = await actions.resetPassword({}, passwords, {
        expectedUserId: userA.id,
      });
      assert.match(result.error ?? "", /signed-in account changed before your password was saved/, scenario);
      assert.equal(
        requests.filter((r) => r.method === "PUT" && r.url.endsWith("/auth/v1/user")).length,
        0,
        scenario,
      );
      assert.equal(
        requests.filter((r) => r.url.includes("mcp_revoke_all_connections")).length,
        0,
        scenario,
      );
      assert.equal(
        requests.filter((r) => r.url.includes("/auth/v1/logout")).length,
        0,
        scenario,
      );
      assert.ok(!sharedEvents.includes("SIGNED_OUT"), scenario);
      const saved = JSON.parse(store.get(SHARED_AUTH_STORAGE_KEY) ?? "null");
      assert.equal(saved?.access_token, sessionToken, scenario);
    } finally {
      sub.subscription.unsubscribe();
      await sharedClient.auth.dispose();
    }
  }
});

test("real Supabase SDK resetPassword preserves Account B when storage switches immediately before or during local cleanup", async () => {
  const userA = {
    id: "66666666-6666-4666-8666-666666666666",
    email: "a-cleanup@example.test",
    email_confirmed_at: "2026-01-01T00:00:00Z",
    is_anonymous: false,
  };
  const userB = {
    id: "77777777-7777-4777-8777-777777777777",
    email: "b-cleanup@example.test",
    email_confirmed_at: "2026-01-01T00:00:00Z",
    is_anonymous: false,
  };
  const jwtA = makeTestJwt(userA.id);
  const jwtB = makeTestJwt(userB.id);
  const nowSec = Math.floor(Date.now() / 1000);
  const sessionA = JSON.stringify({
    access_token: jwtA,
    refresh_token: "refresh-a-cleanup",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: nowSec + 3600,
    user: userA,
  });
  const sessionB = JSON.stringify({
    access_token: jwtB,
    refresh_token: "refresh-b-cleanup",
    token_type: "bearer",
    expires_in: 3600,
    expires_at: nowSec + 3600,
    user: userB,
  });
  const passwords = form({
    password: "new-password-123",
    confirmation: "new-password-123",
  });

  // Case (a): Account B takes over shared storage immediately before local cleanup starts.
  {
    const { store, storage } = createMemoryStorage();
    store.set(SHARED_AUTH_STORAGE_KEY, sessionA);
    const syncStorage = createSynchronizedAuthStorage(storage, SHARED_AUTH_STORAGE_KEY);
    const requests = [];
    const mockFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      requests.push({ method, url });
      if (url.endsWith("/auth/v1/user") && (method === "GET" || method === "PUT")) {
        return new Response(JSON.stringify(userA), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/rest/v1/rpc/mcp_revoke_all_connections")) {
        return new Response(JSON.stringify({ revoked_count: 1 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/auth/v1/logout?scope=global")) {
        await syncStorage.setItem(SHARED_AUTH_STORAGE_KEY, sessionB);
        return new Response(null, { status: 204 });
      }
      return new Response("unexpected", { status: 500 });
    };

    const sharedClient = createRealSupabaseClient(
      "https://auth.pool.example",
      "sb_publishable_test",
      {
        auth: {
          storage: syncStorage,
          storageKey: SHARED_AUTH_STORAGE_KEY,
          persistSession: true,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
        global: { fetch: mockFetch },
      },
    );
    const recoveryClient = createRealSupabaseClient(
      "https://auth.pool.example",
      "sb_publishable_test",
      {
        auth: {
          storageKey: "pool-recovery-before-cleanup",
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
          skipAutoInitialize: true,
          flowType: "implicit",
        },
        global: { fetch: mockFetch },
      },
    );
    makeClient = () => sharedClient;
    makeRecoveryClient = () => recoveryClient;
    const events = [];
    const { data: sub } = sharedClient.auth.onAuthStateChange((event) => events.push(event));

    try {
      const outcome = await actions.resetPassword({}, passwords, {
        expectedUserId: userA.id,
      });
      assert.match(outcome.message ?? "", /Another account is now signed in on this browser/);
      assert.equal(requests.filter((r) => r.url.includes("scope=local")).length, 0);
      assert.ok(!events.includes("SIGNED_OUT"));
      const saved = JSON.parse(store.get(SHARED_AUTH_STORAGE_KEY) ?? "null");
      assert.equal(saved?.user?.id, userB.id);
      assert.equal(saved?.access_token, jwtB);
    } finally {
      sub.subscription.unsubscribe();
      await sharedClient.auth.dispose();
    }
  }

  // Case (b): Account B writes to synchronized storage while local cleanup's async storage work is in flight.
  {
    const store = new Map([[SHARED_AUTH_STORAGE_KEY, sessionA]]);
    let releaseRead;
    let readStarted;
    let triggerRace = false;
    const readStartedPromise = new Promise((resolve) => {
      readStarted = resolve;
    });
    const asyncBase = {
      async getItem(key) {
        if (triggerRace && key === SHARED_AUTH_STORAGE_KEY) {
          triggerRace = false;
          readStarted();
          await new Promise((resolve) => {
            releaseRead = resolve;
          });
        }
        return store.get(key) ?? null;
      },
      async setItem(key, value) {
        store.set(key, value);
      },
      async removeItem(key) {
        store.delete(key);
      },
    };
    const syncStorage = createSynchronizedAuthStorage(asyncBase, SHARED_AUTH_STORAGE_KEY);
    let writePromise;
    const mockFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (url.endsWith("/auth/v1/user") && (method === "GET" || method === "PUT")) {
        return new Response(JSON.stringify(userA), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/rest/v1/rpc/mcp_revoke_all_connections")) {
        return new Response(JSON.stringify({ revoked_count: 1 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/auth/v1/logout?scope=global")) {
        triggerRace = true;
        return new Response(null, { status: 204 });
      }
      return new Response("unexpected", { status: 500 });
    };

    const sharedClient = createRealSupabaseClient(
      "https://auth.pool.example",
      "sb_publishable_test",
      {
        auth: {
          storage: syncStorage,
          storageKey: SHARED_AUTH_STORAGE_KEY,
          persistSession: true,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
        global: { fetch: mockFetch },
      },
    );
    const recoveryClient = createRealSupabaseClient(
      "https://auth.pool.example",
      "sb_publishable_test",
      {
        auth: {
          storageKey: "pool-recovery-during-cleanup",
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
          skipAutoInitialize: true,
          flowType: "implicit",
        },
        global: { fetch: mockFetch },
      },
    );
    makeClient = () => sharedClient;
    makeRecoveryClient = () => recoveryClient;
    const events = [];
    const { data: sub } = sharedClient.auth.onAuthStateChange((event) => events.push(event));

    try {
      const resetPromise = actions.resetPassword({}, passwords, {
        expectedUserId: userA.id,
      });
      await readStartedPromise;
      // Queue Account B write while cleanup holds the storage lock.
      writePromise = syncStorage.setItem(SHARED_AUTH_STORAGE_KEY, sessionB);
      releaseRead();
      const [outcome] = await Promise.all([resetPromise, writePromise]);
      assert.match(outcome.message ?? "", /Another account is now signed in on this browser/);
      assert.ok(!events.includes("SIGNED_OUT"));
      const saved = JSON.parse(store.get(SHARED_AUTH_STORAGE_KEY) ?? "null");
      assert.equal(saved?.user?.id, userB.id);
      assert.equal(saved?.access_token, jwtB);
    } finally {
      sub.subscription.unsubscribe();
      await sharedClient.auth.dispose();
    }
  }
});

test("real Supabase SDK HTTP 401/403/404/500, session_not_found, and network errors on global logout produce unconfirmed warning", async () => {
  const userA = {
    id: "33333333-3333-4333-8333-333333333333",
    email: "a500@example.test",
    email_confirmed_at: "2026-01-01T00:00:00Z",
    is_anonymous: false,
  };
  const jwtA = makeTestJwt(userA.id);
  const nowSec = Math.floor(Date.now() / 1000);
  const cases = [
    { name: "HTTP 401", respond: () => new Response(JSON.stringify({ message: "unauthorized" }), { status: 401, headers: { "Content-Type": "application/json" } }) },
    { name: "HTTP 403", respond: () => new Response(JSON.stringify({ message: "forbidden" }), { status: 403, headers: { "Content-Type": "application/json" } }) },
    { name: "HTTP 403 session_not_found", respond: () => new Response(JSON.stringify({ code: "session_not_found", message: "missing" }), { status: 403, headers: { "Content-Type": "application/json", "X-Supabase-Api-Version": "2024-01-01" } }) },
    { name: "HTTP 404", respond: () => new Response(JSON.stringify({ message: "not_found" }), { status: 404, headers: { "Content-Type": "application/json" } }) },
    { name: "HTTP 500", respond: () => new Response(JSON.stringify({ message: "signout_500" }), { status: 500, headers: { "Content-Type": "application/json" } }) },
    { name: "network error", respond: () => { throw new TypeError("fetch failed"); } },
  ];

  for (const testCase of cases) {
    const { store, storage } = createMemoryStorage();
    store.set(
      SHARED_AUTH_STORAGE_KEY,
      JSON.stringify({
        access_token: jwtA,
        refresh_token: "refresh-a-logout",
        token_type: "bearer",
        expires_in: 3600,
        expires_at: nowSec + 3600,
        user: userA,
      }),
    );

    const mockFetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.url;
      const method = init?.method ?? (input instanceof Request ? input.method : "GET");
      if (url.endsWith("/auth/v1/user") && (method === "GET" || method === "PUT")) {
        return new Response(JSON.stringify(userA), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.endsWith("/rest/v1/rpc/mcp_revoke_all_connections") && method === "POST") {
        return new Response(JSON.stringify({ revoked_count: 1 }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/auth/v1/logout") && method === "POST") {
        return testCase.respond();
      }
      return new Response("unexpected", { status: 500 });
    };

    const sharedClient = createRealSupabaseClient(
      "https://auth.pool.example",
      "sb_publishable_test",
      {
        auth: {
          storage: createSynchronizedAuthStorage(storage, SHARED_AUTH_STORAGE_KEY),
          storageKey: SHARED_AUTH_STORAGE_KEY,
          persistSession: true,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
        global: { fetch: mockFetch },
      },
    );
    const recoveryClient = createRealSupabaseClient(
      "https://auth.pool.example",
      "sb_publishable_test",
      {
        auth: {
          storageKey: `pool-recovery-logout-${testCase.name.replaceAll(/[^a-z0-9]+/gi, "-")}`,
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
          skipAutoInitialize: true,
          flowType: "implicit",
        },
        global: { fetch: mockFetch },
      },
    );
    makeClient = () => sharedClient;
    makeRecoveryClient = () => recoveryClient;

    let reasonAtSignedOut;
    const settledReasons = [];
    const { data: sub } = sharedClient.auth.onAuthStateChange((event) => {
      if (event === "SIGNED_OUT") {
        reasonAtSignedOut = sessionEndReason();
      }
    });
    const unsubscribe = subscribeSessionEnd((reason) => {
      settledReasons.push(reason);
    });

    try {
      const passwords = form({
        password: "new-password-123",
        confirmation: "new-password-123",
      });
      await assert.rejects(
        actions.resetPassword({}, passwords, { expectedUserId: userA.id }),
        /redirect:\/sign-in\?message=password-updated-signout-unconfirmed$/,
        testCase.name,
      );
      assert.equal(reasonAtSignedOut, "password-reset-pending", testCase.name);
      assert.notEqual(reasonAtSignedOut, "password-updated", testCase.name);
      assert.deepEqual(settledReasons, ["password-updated-signout-unconfirmed"], testCase.name);
      assert.equal(store.get(SHARED_AUTH_STORAGE_KEY), undefined, testCase.name);
    } finally {
      unsubscribe();
      sub.subscription.unsubscribe();
      await sharedClient.auth.dispose();
    }
  }
});

test("confirmation accepts only valid signup/recovery hashes and rejects expired/used links", async () => {
  await assert.rejects(
    actions.confirmEmail(form({ type: "invite", token_hash: "a".repeat(64) })),
    /redirect:\/auth\/error/,
  );
  assert.equal(auth.verifyOtp.mock.callCount(), 0);
  auth.verifyOtp.mock.mockImplementation(async () => ({
    error: { message: "expired" },
  }));
  await assert.rejects(
    actions.confirmEmail(
      form({ type: "recovery", token_hash: "a".repeat(64) }),
    ),
    /redirect:\/auth\/error/,
  );
  auth.verifyOtp.mock.mockImplementation(async () => ({ error: null }));
  await assert.rejects(
    actions.confirmEmail(
      form({ type: "recovery", token_hash: "a".repeat(64), next: "//evil" }),
    ),
    /redirect:\/reset-password/,
  );
});

test("signup verification stays isolated and sends a confirmed user to sign in", async () => {
  const tokenHash = "a".repeat(64);
  const data = form({ token_hash: tokenHash, type: "signup", next: "/app/rides" });
  await assert.rejects(
    actions.confirmEmail(form({ type: "signup", token_hash: "invalid" })),
    /redirect:\/auth\/error\?type=signup/,
  );
  assert.equal(emailAuth.verifyOtp.mock.callCount(), 0);
  await assert.rejects(actions.confirmEmail(data), /redirect:\/sign-in\?message=email-confirmed$/);
  assert.deepEqual(emailAuth.verifyOtp.mock.calls[0].arguments, [
    { token_hash: tokenHash, type: "signup" },
  ]);
  assert.equal(auth.verifyOtp.mock.callCount(), 0);
  assert.equal(auth.getUser.mock.callCount(), 0);
  assert.equal(auth.signOut.mock.callCount(), 0);
  emailAuth.verifyOtp.mock.mockImplementation(async () => ({
    error: { code: "otp_expired" },
  }));
  await assert.rejects(actions.confirmEmail(data), /redirect:\/auth\/error\?type=signup/);
  emailAuth.verifyOtp.mock.mockImplementation(async () => ({
    error: { status: 429 },
  }));
  assert.match((await actions.confirmEmail(data)).error, /Wait.*try again/);
});

test("callback rejects missing/provider/error codes and external return destinations", async () => {
  for (const input of [
    {},
    { code: "ignored", error: "denied" },
    { code: "expired" },
  ]) {
    auth.exchangeCodeForSession.mock.mockImplementation(async () => ({
      error: { message: "failed" },
    }));
    await assert.rejects(
      actions.exchangeAuthCode(input),
      /redirect:\/auth\/error/,
    );
  }
  auth.exchangeCodeForSession.mock.mockImplementation(async () => ({
    error: null,
  }));
  await assert.rejects(
    actions.exchangeAuthCode({ code: "valid", next: "//evil.example" }),
    /redirect:\/app$/,
  );
});

test("sign-out errors remain visible and regular sign-out ends only this session", async () => {
  auth.signOut.mock.mockImplementation(async () => ({
    error: { message: "offline" },
  }));
  const failed = (await actions.signOut()).error;
  assert.match(failed, /couldn.t sign you out/);
  assert.doesNotMatch(failed, /offline/);
  auth.signOut.mock.mockImplementation(async () => ({ error: null }));
  await assert.rejects(
    actions.signOut(),
    /redirect:\/sign-in\?message=signed-out/,
  );
  assert.deepEqual(auth.signOut.mock.calls.at(-1).arguments, [
    { scope: "local" },
  ]);
});
