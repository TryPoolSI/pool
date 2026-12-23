import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { createClient } from "@supabase/supabase-js";
import pg from "pg";
import { createSupabaseMcpProvider } from "../backend/mcp-schedule/supabase-provider.ts";

const CANONICAL_RESOURCE = "https://mcp.pool.test/mcp";

async function ok(db, fn, args = {}) {
  const { data, error } = await db.rpc(fn, args);
  assert.ifError(error);
  return data;
}

async function denied(db, fn, args = {}, code) {
  const { error } = await db.rpc(fn, args);
  assert.ok(error, `${fn} should be denied`);
  if (code) assert.equal(error.code, code, `${fn}: ${error.message}`);
}

function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function pkceS256(verifier) {
  return createHash("sha256")
    .update(verifier)
    .digest("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function sqlLiteral(value) {
  if (value === null || value === undefined) return "null";
  return `'${String(value).replaceAll("'", "''")}'`;
}

function runtimeCall(sql, statement) {
  const output = sql(`
    begin;
    set local role pool_mcp_runtime;
    do $$
    begin
      if current_user <> 'pool_mcp_runtime' then
        raise exception 'expected current_user=pool_mcp_runtime, got %', current_user;
      end if;
    end $$;
    ${statement}
    commit;
  `);
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !["BEGIN", "SET", "DO", "COMMIT"].includes(line));
  return JSON.parse(lines.at(-1));
}

function assertRuntimeDeniedSql(sql, statement, label) {
  const result = sql(`
    begin;
    set local role pool_mcp_runtime;
    do $$
    begin
      if current_user <> 'pool_mcp_runtime' then
        raise exception 'expected current_user=pool_mcp_runtime, got %', current_user;
      end if;
      begin
        ${statement};
        raise exception 'expected_insufficient_privilege: %', ${sqlLiteral(label)};
      exception
        when insufficient_privilege then
          null;
      end;
    end $$;
    select 'DENIED_OK';
    commit;
  `);
  const lines = result
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !["BEGIN", "SET", "DO", "COMMIT"].includes(line));
  assert.equal(lines.at(-1), "DENIED_OK", `pool_mcp_runtime must be denied: ${label}`);
}

function jwtSessionId(accessToken) {
  const payload = JSON.parse(
    Buffer.from(accessToken.split(".")[1], "base64url").toString("utf8"),
  );
  return payload.session_id;
}

function findRideByStart(rides, startIso) {
  const targetMs = Date.parse(startIso);
  return rides.find((ride) => Date.parse(ride.starts_at) === targetMs);
}

export async function mcpSchedulePermissionTests(status, sql, runtimeDbJwt) {
  assert.ok(runtimeDbJwt, "Signed pool_mcp_runtime JWT is required for MCP DB tests");

  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  const publishableKey = status.PUBLISHABLE_KEY || status.ANON_KEY;
  const anon = createClient(status.API_URL, publishableKey, options);
  const admin = createClient(status.API_URL, status.SERVICE_ROLE_KEY, options);
  const runtimeProvider = createSupabaseMcpProvider({
    supabaseUrl: status.API_URL,
    publishableKey,
    runtimeDbJwt,
  });

  async function user(label) {
    const email = `mcp-${label}-${crypto.randomUUID()}@example.test`;
    const password = `Pool-${crypto.randomUUID()}!`;
    const created = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });
    assert.ifError(created.error);
    const db = createClient(status.API_URL, publishableKey, options);
    const signedIn = await db.auth.signInWithPassword({ email, password });
    assert.ifError(signedIn.error);
    return {
      db,
      id: created.data.user.id,
      email,
      password,
      accessToken: signedIn.data.session.access_token,
      sessionId: jwtSessionId(signedIn.data.session.access_token),
    };
  }

  // 0. Assert current_user is truly pool_mcp_runtime inside runtimeCall.
  assert.equal(
    runtimeCall(sql, "select to_json(current_user::text)::text;"),
    "pool_mcp_runtime",
  );

  // 1. PostgreSQL catalog privilege audit (including inherited PUBLIC privileges).
  const schemaUsage = sql(`
    select coalesce(string_agg(n.nspname, ',' order by 1), '')
    from pg_namespace n
    where n.nspname in ('public', 'pool_private', 'auth', 'cron')
      and has_schema_privilege('pool_mcp_runtime', n.oid, 'USAGE');
  `);
  assert.deepEqual(
    schemaUsage ? schemaUsage.split(",").sort() : [],
    ["pool_private", "public"],
    `pool_mcp_runtime must only have USAGE on pool_private and public, found: ${schemaUsage}`,
  );

  const tablePrivs = sql(`
    with reachable as materialized (
      select n.nspname, c.relname, c.oid, c.relkind
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('public', 'pool_private', 'auth', 'cron')
        and has_schema_privilege('pool_mcp_runtime', n.oid, 'USAGE')
    )
    select coalesce(string_agg(nspname || '.' || relname, ',' order by 1), '')
    from reachable
    where case when relkind in ('r', 'v', 'm', 'p', 'f')
      then has_table_privilege(
        'pool_mcp_runtime',
        oid,
        'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER'
      )
      else false end;
  `);
  assert.equal(
    tablePrivs,
    "",
    `pool_mcp_runtime must have ZERO table/view privileges in reachable schemas, found: ${tablePrivs}`,
  );

  const seqPrivs = sql(`
    with reachable as materialized (
      select n.nspname, c.relname, c.oid, c.relkind
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in ('public', 'pool_private', 'auth', 'cron')
        and has_schema_privilege('pool_mcp_runtime', n.oid, 'USAGE')
    )
    select coalesce(string_agg(nspname || '.' || relname, ',' order by 1), '')
    from reachable
    where case when relkind = 'S'
      then has_sequence_privilege('pool_mcp_runtime', oid, 'USAGE,SELECT,UPDATE')
      else false end;
  `);
  assert.equal(
    seqPrivs,
    "",
    `pool_mcp_runtime must have ZERO sequence privileges in reachable schemas, found: ${seqPrivs}`,
  );

  const execPrivsRaw = sql(`
    select coalesce(string_agg(n.nspname || '.' || p.proname, ',' order by 1), '')
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname in ('public', 'pool_private')
      and has_function_privilege('pool_mcp_runtime', p.oid, 'EXECUTE');
  `);
  const execPrivs = execPrivsRaw ? execPrivsRaw.split(",").sort() : [];
  const expectedRuntimeFunctions = [
    "pool_private.mcp_create_auth_request",
    "pool_private.mcp_oauth_exchange_code",
    "pool_private.mcp_register_oauth_client",
    "pool_private.mcp_revoke_token_by_digest",
    "pool_private.mcp_runtime_status",
    "pool_private.mcp_schedule_for_token",
    "pool_private.mcp_validate_token_by_digest",
    "public.mcp_create_auth_request",
    "public.mcp_oauth_exchange_code",
    "public.mcp_register_oauth_client",
    "public.mcp_revoke_token_by_digest",
    "public.mcp_runtime_status",
    "public.mcp_schedule_for_token",
    "public.mcp_validate_token_by_digest",
  ].sort();
  assert.deepEqual(
    execPrivs,
    expectedRuntimeFunctions,
    "pool_mcp_runtime executable function allowlist drifted",
  );

  // Explicit table/function denial checks under SET LOCAL ROLE inside transactions.
  for (const [label, statement] of [
    ["select children", "perform 1 from public.children limit 1"],
    ["select ride_locations", "perform 1 from public.ride_locations limit 1"],
    ["select ride_riders", "perform 1 from public.ride_riders limit 1"],
    ["select rides", "perform 1 from public.rides limit 1"],
    ["select profiles", "perform 1 from public.profiles limit 1"],
    ["select vehicles", "perform 1 from public.vehicles limit 1"],
    ["select circles", "perform 1 from public.circles limit 1"],
    ["select account_details", "perform 1 from public.account_details limit 1"],
    ["select auth.users", "perform 1 from auth.users limit 1"],
    ["select auth.sessions", "perform 1 from auth.sessions limit 1"],
    ["select cron.job", "perform 1 from cron.job limit 1"],
    ["select mcp_oauth_clients", "perform 1 from pool_private.mcp_oauth_clients limit 1"],
    ["select mcp_oauth_auth_requests", "perform 1 from pool_private.mcp_oauth_auth_requests limit 1"],
    ["select mcp_agent_grants", "perform 1 from pool_private.mcp_agent_grants limit 1"],
    ["select mcp_grant_circles", "perform 1 from pool_private.mcp_grant_circles limit 1"],
    ["select mcp_oauth_codes", "perform 1 from pool_private.mcp_oauth_codes limit 1"],
    ["select mcp_access_tokens", "perform 1 from pool_private.mcp_access_tokens limit 1"],
    ["select mcp_audit_events", "perform 1 from pool_private.mcp_audit_events limit 1"],
    ["select mcp_runtime_controls", "perform 1 from pool_private.mcp_runtime_controls limit 1"],
    ["select mcp_account_security", "perform 1 from pool_private.mcp_account_security limit 1"],
    ["exec create_ride", "perform public.create_ride(null,null,null,null,null,null,null,null,null,null,null,null,null)"],
    ["exec calendar_feed_for_token", "perform public.calendar_feed_for_token('a')"],
    ["exec driver_status", "perform public.driver_status(null)"],
    ["exec set_mcp_kill_switch", "perform public.set_mcp_kill_switch(true, 'x')"],
    ["exec mcp_connections_overview", "perform public.mcp_connections_overview()"],
    ["exec mcp_approve_authorization", "perform public.mcp_approve_authorization('a', null, '[]'::jsonb, 7, true)"],
    ["exec mcp_pending_authorization", "perform public.mcp_pending_authorization('a')"],
    ["exec mcp_deny_authorization", "perform public.mcp_deny_authorization('a')"],
  ]) {
    assertRuntimeDeniedSql(sql, statement, label);
  }

  // Real PostgREST negative checks with pool_mcp_runtime JWT.
  for (const table of ["rides", "children", "profiles"]) {
    const res = await fetch(`${status.API_URL}/rest/v1/${table}?select=*&limit=1`, {
      headers: {
        apikey: publishableKey,
        Authorization: `Bearer ${runtimeDbJwt}`,
      },
    });
    assert.ok(
      res.status === 401 || res.status === 403,
      `PostgREST table ${table} should deny pool_mcp_runtime, got ${res.status}`,
    );
  }
  for (const [fn, args] of [
    ["calendar_feed_for_token", { p_token_digest: "a".repeat(64) }],
    ["set_mcp_kill_switch", { p_active: true, p_reason: "no" }],
    [
      "mcp_approve_authorization",
      {
        p_request_token: "a".repeat(64),
        p_family_period_id: "00000000-0000-4000-8000-000000000001",
        p_circle_bindings: [],
        p_expires_in_days: 7,
        p_adult_confirmed: true,
      },
    ],
    ["mcp_connections_overview", {}],
    ["mcp_consent_context", {}],
    ["mcp_revoke_all_connections", { p_reason: "account_recovery" }],
  ]) {
    const res = await fetch(`${status.API_URL}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: {
        apikey: publishableKey,
        Authorization: `Bearer ${runtimeDbJwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(args),
    });
    assert.ok(
      res.status === 401 || res.status === 403,
      `PostgREST RPC ${fn} should deny pool_mcp_runtime, got ${res.status}`,
    );
  }

  // Setup users, families, circles, children, vehicles, and rides.
  const [owner, invitee, driver, driver2, outsider] = await Promise.all([
    user("owner"),
    user("invitee"),
    user("driver"),
    user("driver2"),
    user("outsider"),
  ]);

  const familyA = await ok(owner.db, "create_family", {
    p_name: "MCP Alpha Family",
    p_display_name: "MCP Owner Parent",
  });
  const familyB = await ok(invitee.db, "create_family", {
    p_name: "MCP Beta Family",
    p_display_name: "MCP Invitee Parent",
  });
  const familyD = await ok(driver.db, "create_family", {
    p_name: "MCP Driver Family",
    p_display_name: "MCP Primary Driver",
  });
  const familyD2 = await ok(driver2.db, "create_family", {
    p_name: "MCP Swap Family",
    p_display_name: "MCP Backup Driver",
  });

  const circle1Name = "MCP Secret Soccer Circle";
  const circle2Name = "MCP Secret Swim Circle";
  const circle1 = await ok(owner.db, "create_circle", {
    p_family_id: familyA,
    p_name: circle1Name,
  });
  const circle2 = await ok(owner.db, "create_circle", {
    p_family_id: familyA,
    p_name: circle2Name,
  });

  for (const [targetUser, targetFamily, circleId, label] of [
    [invitee, familyB, circle1, "Invitee Parent"],
    [invitee, familyB, circle2, "Invitee Parent"],
    [driver, familyD, circle1, "Primary Driver"],
    [driver2, familyD2, circle1, "Backup Driver"],
  ]) {
    const [inv] = await ok(owner.db, "create_invitation", {
      p_kind: "circle",
      p_scope_id: circleId,
      p_email: targetUser.email,
    });
    await ok(targetUser.db, "accept_invitation", {
      p_kind: "circle",
      p_token: inv.token,
      p_family_id: targetFamily,
      p_display_name: label,
    });
  }

  // 2. Verify DEFAULT-DISABLED fail-closed DB kill switch state BEFORE enabling pilot.
  assert.deepEqual(await runtimeProvider.runtimeStatus(), {
    ok: true,
    kill_switch_active: true,
  });
  assert.deepEqual(
    runtimeCall(sql, "select public.mcp_runtime_status()::text;"),
    { kill_switch_active: true },
  );
  const defaultConsent = await ok(owner.db, "mcp_consent_context");
  assert.equal(defaultConsent.kill_switch_active, true);
  assert.equal(defaultConsent.eligible, false);
  assert.equal(defaultConsent.ineligible_reason, "kill_switch_active");
  assert.deepEqual(
    await runtimeProvider.registerClient({
      clientName: "Blocked Default Client",
      redirectUris: ["http://127.0.0.1:4444/callback"],
    }),
    { ok: false, error: "kill_switch_active" },
  );
  await denied(
    owner.db,
    "mcp_approve_authorization",
    {
      p_request_token: "a".repeat(64),
      p_family_period_id: defaultConsent.family.family_period_id,
      p_circle_bindings: [
        {
          circle_id: circle1,
          circle_period_id: defaultConsent.circles[0].circle_period_id,
        },
      ],
      p_expires_in_days: 7,
      p_adult_confirmed: true,
    },
    "PT503",
  );

  // Enable pilot requires canonical_resource (fail-closed if omitted).
  await denied(
    admin,
    "set_mcp_kill_switch",
    { p_active: false, p_reason: "" },
    "PT400",
  );
  await ok(admin, "set_mcp_kill_switch", {
    p_active: false,
    p_reason: "",
    p_canonical_resource: CANONICAL_RESOURCE,
  });
  assert.deepEqual(await runtimeProvider.runtimeStatus(), {
    ok: true,
    kill_switch_active: false,
  });

  // anon & authenticated must not execute runtime or operator RPCs.
  await denied(anon, "mcp_consent_context");
  await denied(anon, "mcp_connections_overview");
  await denied(anon, "mcp_pending_authorization", { p_request_token: "a".repeat(64) });
  await denied(anon, "mcp_runtime_status");
  await denied(anon, "mcp_register_oauth_client", {
    p_client_name: "No",
    p_redirect_uris: ["http://127.0.0.1:4444/cb"],
  });
  await denied(anon, "mcp_create_auth_request", {
    p_client_id: "pool-mcp-" + "0".repeat(32),
    p_redirect_uri: "http://127.0.0.1:4444/cb",
    p_code_challenge: pkceS256("v".repeat(48)),
    p_code_challenge_method: "S256",
    p_scope: "schedule:read",
    p_resource: CANONICAL_RESOURCE,
  });
  await denied(anon, "mcp_validate_token_by_digest", {
    p_token_digest: "a".repeat(64),
    p_expected_resource: CANONICAL_RESOURCE,
  });
  await denied(anon, "mcp_oauth_exchange_code", {
    p_code_digest: "a".repeat(64),
    p_client_id: "c",
    p_redirect_uri: "http://127.0.0.1:9999/cb",
    p_code_verifier: "v".repeat(43),
    p_resource: CANONICAL_RESOURCE,
  });
  await denied(anon, "mcp_schedule_for_token", { p_token_digest: "a".repeat(64) });
  await denied(anon, "mcp_revoke_token_by_digest", { p_token_digest: "a".repeat(64) });
  await denied(anon, "set_mcp_kill_switch", { p_active: true, p_reason: "no" });
  await denied(owner.db, "mcp_runtime_status");
  await denied(owner.db, "mcp_register_oauth_client", {
    p_client_name: "No",
    p_redirect_uris: ["http://127.0.0.1:4444/cb"],
  });
  await denied(owner.db, "mcp_schedule_for_token", { p_token_digest: "a".repeat(64) });
  await denied(owner.db, "set_mcp_kill_switch", { p_active: true, p_reason: "no" });
  assert.equal((await ok(outsider.db, "mcp_consent_context")).eligible, false);

  // Create rides with distinct start times so tests match rides without exposing ride_id.
  const secretChildA = "MCP Secret Child Alpha";
  const secretChildB = "MCP Secret Child Beta";
  const secretPickup = "742 MCP Secret Pickup Ln";
  const secretDest = "901 MCP Secret Dropoff Rd";
  const secretPickupSummary = "MCP Secret Corner";
  const secretDestSummary = "MCP Secret Fields";
  const secretVehicle = "MCP Secret Minivan";

  const childA = await ok(owner.db, "save_own_child", {
    p_id: crypto.randomUUID(),
    p_family_id: familyA,
    p_display_name: secretChildA,
    p_seat_requirement: "standard",
    p_revision: 0,
  });
  const childB = await ok(invitee.db, "save_own_child", {
    p_id: crypto.randomUUID(),
    p_family_id: familyB,
    p_display_name: secretChildB,
    p_seat_requirement: "booster",
    p_revision: 0,
  });
  const car1 = await ok(driver.db, "save_vehicle", {
    p_id: crypto.randomUUID(),
    p_label: secretVehicle,
    p_passenger_seats: 4,
    p_version: 0,
    p_retire: false,
  });
  const car2 = await ok(driver2.db, "save_vehicle", {
    p_id: crypto.randomUUID(),
    p_label: "MCP Backup Sedan",
    p_passenger_seats: 4,
    p_version: 0,
    p_retire: false,
  });

  const baseNow = Date.now();
  async function createConfirmedRide({
    circleId = circle1,
    offsetHours = 2,
    direction = "outbound",
    includeFamilyB = true,
    assignDriver = true,
    rideDriver = driver,
    rideDriverFamily = familyD,
    vehicleId = car1,
  } = {}) {
    const start = new Date(baseNow + offsetHours * 3600_000).toISOString();
    const end = new Date(baseNow + (offsetHours + 1) * 3600_000).toISOString();
    const rideId = await ok(owner.db, "create_ride", {
      p_id: crypto.randomUUID(),
      p_family_id: familyA,
      p_circle_id: circleId,
      p_pickup_summary: secretPickupSummary,
      p_destination_summary: secretDestSummary,
      p_pickup: secretPickup,
      p_destination: secretDest,
      p_direction: direction,
      p_timezone: "UTC",
      p_starts_at: start,
      p_ends_at: end,
      p_child_ids: [childA],
      p_invited_family_ids: includeFamilyB ? [familyB] : [],
    });
    let revision = 1;
    if (includeFamilyB) {
      await ok(invitee.db, "respond_to_ride_invitation", {
        p_ride_id: rideId,
        p_family_id: familyB,
        p_revision: revision,
        p_accept: true,
        p_child_ids: [childB],
      });
      revision += 1;
    }
    let proposalId = null;
    if (assignDriver) {
      proposalId = await ok(owner.db, "propose_driver", {
        p_id: crypto.randomUUID(),
        p_ride_id: rideId,
        p_family_id: familyA,
        p_revision: revision,
        p_driver_id: rideDriver.id,
        p_driver_family_id: rideDriverFamily,
        p_vehicle_id: vehicleId,
        p_vehicle_version: 1,
      });
      revision += 1;
      await ok(rideDriver.db, "accept_driver_proposal", {
        p_id: proposalId,
        p_revision: revision,
        p_available_seats: 4,
        p_restraints: true,
      });
    }
    return { rideId, revision, proposalId, start, end };
  }

  const ride1 = await createConfirmedRide({ offsetHours: 2 });
  await ok(owner.db, "designate_recipient", {
    p_ride_id: ride1.rideId,
    p_child_id: childA,
    p_recipient_id: owner.id,
    p_revision: ride1.revision,
    p_version: 0,
  });
  await ok(invitee.db, "designate_recipient", {
    p_ride_id: ride1.rideId,
    p_child_id: childB,
    p_recipient_id: invitee.id,
    p_revision: ride1.revision,
    p_version: 0,
  });
  const ride1Status = (await ok(owner.db, "driver_status", { p_ride_id: ride1.rideId }))[0];
  await ok(owner.db, "request_replacement", {
    p_id: crypto.randomUUID(),
    p_ride_id: ride1.rideId,
    p_family_id: familyA,
    p_revision: ride1.revision,
    p_driver_id: driver2.id,
    p_driver_family_id: familyD2,
    p_vehicle_id: car2,
    p_vehicle_version: 1,
    p_mode: "optional_swap",
    p_original_assignment_id: ride1Status.current_assignment_id,
    p_original_assignment_revision: ride1Status.current_assignment_revision,
    p_deadline: ride1Status.starts_at,
  });

  const ride2 = await createConfirmedRide({ offsetHours: 6, direction: "return" });
  const ride3 = await createConfirmedRide({ offsetHours: 10 });
  const ride4 = await createConfirmedRide({ offsetHours: 14 });
  const rideCircle2 = await createConfirmedRide({
    circleId: circle2,
    offsetHours: 18,
    assignDriver: false,
  });
  const rideDay10 = await createConfirmedRide({
    offsetHours: 10 * 24,
    assignDriver: false,
  });
  const rideDay35 = await createConfirmedRide({
    offsetHours: 35 * 24,
    assignDriver: false,
  });

  // 3. Persistent client registration & single-use server-side auth request checks (via PostgREST!).
  const registered = await runtimeProvider.registerClient({
    clientName: "PostgREST Test Assistant",
    redirectUris: ["http://127.0.0.1:4444/callback"],
  });
  assert.equal(registered.ok, true);
  assert.match(registered.client_id, /^pool-mcp-[a-f0-9]{32}$/);

  assert.deepEqual(
    await runtimeProvider.createAuthRequest({
      clientId: "pool-mcp-" + "f".repeat(32),
      redirectUri: "http://127.0.0.1:4444/callback",
      codeChallenge: pkceS256("v".repeat(48)),
      codeChallengeMethod: "S256",
      scope: "schedule:read",
      resource: CANONICAL_RESOURCE,
    }),
    { ok: false, error: "invalid_client" },
  );
  assert.deepEqual(
    await runtimeProvider.createAuthRequest({
      clientId: registered.client_id,
      redirectUri: "https://evil.example/cb",
      codeChallenge: pkceS256("v".repeat(48)),
      codeChallengeMethod: "S256",
      scope: "schedule:read",
      resource: CANONICAL_RESOURCE,
    }),
    { ok: false, error: "invalid_redirect_uri" },
  );
  assert.deepEqual(
    await runtimeProvider.createAuthRequest({
      clientId: registered.client_id,
      redirectUri: "http://127.0.0.1:4444/callback",
      codeChallenge: pkceS256("v".repeat(48)),
      codeChallengeMethod: "S256",
      scope: "schedule:read",
      resource: "not-a-uri",
    }),
    { ok: false, error: "invalid_target" },
  );
  // Syntactically valid FOREIGN HTTPS resource must be rejected by DB!
  assert.deepEqual(
    await runtimeProvider.createAuthRequest({
      clientId: registered.client_id,
      redirectUri: "http://127.0.0.1:4444/callback",
      codeChallenge: pkceS256("v".repeat(48)),
      codeChallengeMethod: "S256",
      scope: "schedule:read",
      resource: "https://foreign.example/mcp",
    }),
    { ok: false, error: "invalid_target" },
  );
  const foreignReqToken = "b".repeat(64);
  sql(`
    insert into pool_private.mcp_oauth_auth_requests (
      request_digest, client_id, redirect_uri, code_challenge, code_challenge_method,
      scope, resource, expires_at
    ) values (
      ${sqlLiteral(sha256Hex(foreignReqToken))},
      ${sqlLiteral(registered.client_id)},
      'http://127.0.0.1:4444/callback',
      ${sqlLiteral(pkceS256("f".repeat(48)))},
      'S256',
      'schedule:read',
      'https://foreign.example/mcp',
      now() + interval '10 minutes'
    );
  `);
  await denied(
    owner.db,
    "mcp_approve_authorization",
    {
      p_request_token: foreignReqToken,
      p_family_period_id: defaultConsent.family.family_period_id,
      p_circle_bindings: [
        { circle_id: circle1, circle_period_id: defaultConsent.circles[0].circle_period_id },
      ],
      p_expires_in_days: 7,
      p_adult_confirmed: true,
    },
    "PT400",
  );
  sql(`delete from pool_private.mcp_oauth_auth_requests where request_digest = ${sqlLiteral(sha256Hex(foreignReqToken))};`);

  // Denied auth request cannot be approved afterwards.
  const deniedReq = await runtimeProvider.createAuthRequest({
    clientId: registered.client_id,
    redirectUri: "http://127.0.0.1:4444/callback",
    codeChallenge: pkceS256("d".repeat(48)),
    codeChallengeMethod: "S256",
    scope: "schedule:read",
    resource: CANONICAL_RESOURCE,
    state: "deny-state",
  });
  assert.equal(deniedReq.ok, true);
  const pendingView = await ok(owner.db, "mcp_pending_authorization", {
    p_request_token: deniedReq.request_id,
  });
  assert.equal(pendingView.client_name, "PostgREST Test Assistant");
  assert.equal(pendingView.resource, CANONICAL_RESOURCE);
  assert.equal(pendingView.state, "deny-state");
  const deniedOut = await ok(owner.db, "mcp_deny_authorization", {
    p_request_token: deniedReq.request_id,
  });
  assert.equal(deniedOut.denied, true);
  await denied(
    owner.db,
    "mcp_approve_authorization",
    {
      p_request_token: deniedReq.request_id,
      p_family_period_id: defaultConsent.family.family_period_id,
      p_circle_bindings: [
        {
          circle_id: circle1,
          circle_period_id: defaultConsent.circles[0].circle_period_id,
        },
      ],
      p_expires_in_days: 7,
      p_adult_confirmed: true,
    },
    "PT410",
  );

  async function connectClient(
    userClient,
    circleIds,
    clientName = "Test Assistant",
    expiresInDays = 7,
    { exchange = true } = {},
  ) {
    const clientReg = await runtimeProvider.registerClient({
      clientName,
      redirectUris: ["http://127.0.0.1:4444/callback"],
    });
    assert.equal(clientReg.ok, true);
    const ctx = await ok(userClient.db, "mcp_consent_context");
    assert.equal(ctx.eligible, true);
    const bindings = ctx.circles
      .filter((c) => circleIds.includes(c.circle_id))
      .map((c) => ({ circle_id: c.circle_id, circle_period_id: c.circle_period_id }));
    const verifier = `verifier-${crypto.randomUUID()}-${crypto.randomUUID()}`;
    const challenge = pkceS256(verifier);
    const authReq = await runtimeProvider.createAuthRequest({
      clientId: clientReg.client_id,
      redirectUri: "http://127.0.0.1:4444/callback",
      codeChallenge: challenge,
      codeChallengeMethod: "S256",
      scope: "schedule:read",
      resource: CANONICAL_RESOURCE,
      state: "st-" + crypto.randomUUID(),
    });
    assert.equal(authReq.ok, true);

    // Ensure raw request token is never stored.
    const reqDigest = sha256Hex(authReq.request_id);
    assert.equal(
      sql(`select request_digest from pool_private.mcp_oauth_auth_requests where request_digest = ${sqlLiteral(reqDigest)}`),
      reqDigest,
    );
    assert.equal(
      sql(`select count(*) from pool_private.mcp_oauth_auth_requests where request_digest = ${sqlLiteral(authReq.request_id)}`),
      "0",
    );

    const approved = await ok(userClient.db, "mcp_approve_authorization", {
      p_request_token: authReq.request_id,
      p_family_period_id: ctx.family.family_period_id,
      p_circle_bindings: bindings,
      p_expires_in_days: expiresInDays,
      p_adult_confirmed: true,
    });
    assert.match(approved.code, /^[a-f0-9]{64}$/);
    assert.equal(approved.client_name, clientName);
    assert.equal(approved.redirect_uri, "http://127.0.0.1:4444/callback");

    // Replaying the consumed request_token must fail with PT410.
    await denied(
      userClient.db,
      "mcp_approve_authorization",
      {
        p_request_token: authReq.request_id,
        p_family_period_id: ctx.family.family_period_id,
        p_circle_bindings: bindings,
        p_expires_in_days: expiresInDays,
        p_adult_confirmed: true,
      },
      "PT410",
    );

    const codeDigest = sha256Hex(approved.code);
    assert.equal(
      sql(`select code_digest from pool_private.mcp_oauth_codes where code_digest = ${sqlLiteral(codeDigest)}`),
      codeDigest,
    );
    assert.equal(
      sql(`select count(*) from pool_private.mcp_oauth_codes where code_digest = ${sqlLiteral(approved.code)}`),
      "0",
    );

    if (!exchange) {
      return {
        grantId: approved.grant_id,
        code: approved.code,
        codeDigest,
        clientId: clientReg.client_id,
        redirectUri: "http://127.0.0.1:4444/callback",
        verifier,
        ctx,
      };
    }

    // Wrong verifier and wrong resource must fail.
    assert.deepEqual(
      await runtimeProvider.exchangeCode({
        codeDigest,
        clientId: clientReg.client_id,
        redirectUri: "http://127.0.0.1:4444/callback",
        codeVerifier: "x".repeat(43),
        resource: CANONICAL_RESOURCE,
      }),
      { ok: false, error: "invalid_grant" },
    );
    assert.deepEqual(
      await runtimeProvider.exchangeCode({
        codeDigest,
        clientId: clientReg.client_id,
        redirectUri: "http://127.0.0.1:4444/callback",
        codeVerifier: verifier,
        resource: "https://foreign.example/mcp",
      }),
      { ok: false, error: "invalid_grant" },
    );

    const exchanged = await runtimeProvider.exchangeCode({
      codeDigest,
      clientId: clientReg.client_id,
      redirectUri: "http://127.0.0.1:4444/callback",
      codeVerifier: verifier,
      resource: CANONICAL_RESOURCE,
    });
    assert.equal(exchanged.ok, true);
    assert.equal(exchanged.token_type, "Bearer");
    assert.equal(exchanged.scope, "schedule:read");
    assert.ok(exchanged.expires_in > 0 && exchanged.expires_in <= 3600);
    assert.equal("refresh_token" in exchanged, false);
    const tokenDigest = sha256Hex(exchanged.access_token);
    assert.equal(
      sql(`select token_digest from pool_private.mcp_access_tokens where token_digest = ${sqlLiteral(tokenDigest)}`),
      tokenDigest,
    );
    assert.deepEqual(
      await runtimeProvider.validateToken({
        tokenDigest,
        expectedResource: CANONICAL_RESOURCE,
      }),
      { ok: true },
    );
    assert.deepEqual(
      await runtimeProvider.validateToken({
        tokenDigest,
        expectedResource: "https://foreign.example/mcp",
      }),
      { ok: false, error: "invalid_token" },
    );
    return {
      grantId: approved.grant_id,
      code: approved.code,
      codeDigest,
      clientId: clientReg.client_id,
      redirectUri: "http://127.0.0.1:4444/callback",
      verifier,
      accessToken: exchanged.access_token,
      tokenDigest,
      ctx,
    };
  }

  async function querySchedule(tokenDigest, { days = 7, role = "all", limit = 50, resource = CANONICAL_RESOURCE } = {}) {
    return runtimeProvider.getSchedule({
      tokenDigest,
      windowDays: days,
      role,
      limit,
      expectedResource: resource,
    });
  }

  // 4. Authorization code replay revokes the entire parent grant immediately.
  const replayConn = await connectClient(invitee, [circle1], "Replay Probe");
  const replayAttempt = await runtimeProvider.exchangeCode({
    codeDigest: replayConn.codeDigest,
    clientId: replayConn.clientId,
    redirectUri: replayConn.redirectUri,
    codeVerifier: replayConn.verifier,
    resource: CANONICAL_RESOURCE,
  });
  assert.deepEqual(replayAttempt, { ok: false, error: "invalid_grant" });
  assert.equal(
    sql(`select revoked_reason from pool_private.mcp_agent_grants where id = ${sqlLiteral(replayConn.grantId)}`),
    "code_replay",
  );
  assert.deepEqual(await querySchedule(replayConn.tokenDigest), {
    ok: false,
    error: "grant_revoked",
  });

  // 5. Connect driver, driver2, and invitee; verify zero ride_id exposure and strict 7 keys.
  const driverConn = await connectClient(driver, [circle1], "Driver Assistant");
  const driver2Conn = await connectClient(driver2, [circle1], "Backup Assistant");
  const inviteeConn = await connectClient(invitee, [circle1, circle2], "Family Assistant");

  const allowedRideKeys = [
    "circle_label",
    "direction",
    "ends_at",
    "role",
    "starts_at",
    "status",
    "timezone",
  ];

  const driverBaseline = await querySchedule(driverConn.tokenDigest, { days: 7, role: "driver" });
  const inviteeBaseline = await querySchedule(inviteeConn.tokenDigest, { days: 7, role: "all" });
  assert.equal(driverBaseline.ok, true);
  assert.equal(inviteeBaseline.ok, true);
  assert.equal(driverBaseline.limit, 50);

  for (const ride of [...driverBaseline.rides, ...inviteeBaseline.rides]) {
    assert.deepEqual(Object.keys(ride).sort(), allowedRideKeys);
    assert.match(ride.circle_label, /^Circle [1-9][0-9]*$/);
  }

  const serializedBaseline = JSON.stringify({ driverBaseline, inviteeBaseline });
  for (const secret of [
    secretChildA,
    secretChildB,
    secretPickup,
    secretDest,
    secretPickupSummary,
    secretDestSummary,
    secretVehicle,
    circle1Name,
    circle2Name,
    ride1.rideId,
    ride2.rideId,
    ride3.rideId,
    ride4.rideId,
    rideCircle2.rideId,
  ]) {
    assert.ok(!serializedBaseline.includes(secret), `Secret/ID leaked in MCP schedule: ${secret}`);
  }

  const ride1DriverBefore = findRideByStart(driverBaseline.rides, ride1.start);
  const ride1InviteeBefore = findRideByStart(inviteeBaseline.rides, ride1.start);
  assert.equal(ride1DriverBefore?.status, "confirmed");
  assert.equal(ride1DriverBefore?.role, "driver");
  assert.equal(ride1InviteeBefore?.status, "confirmed");
  assert.equal(ride1InviteeBefore?.role, "family");

  // Wrong resource audience rejected on schedule read too.
  assert.deepEqual(
    await querySchedule(driverConn.tokenDigest, { resource: "https://foreign.example/mcp" }),
    { ok: false, error: "invalid_token" },
  );

  // 6. Early pickup & completion invariance.
  await ok(driver.db, "record_pickup", {
    p_request_id: crypto.randomUUID(),
    p_ride_id: ride1.rideId,
    p_child_id: childA,
    p_revision: ride1.revision,
    p_version: 1,
  });
  assert.deepEqual(
    (await querySchedule(driverConn.tokenDigest, { days: 7, role: "driver" })).rides,
    driverBaseline.rides,
    "Early pickup changed driver schedule",
  );
  assert.deepEqual(
    (await querySchedule(inviteeConn.tokenDigest, { days: 7, role: "all" })).rides,
    inviteeBaseline.rides,
    "Early pickup changed family schedule",
  );

  await ok(driver.db, "record_pickup", {
    p_request_id: crypto.randomUUID(),
    p_ride_id: ride1.rideId,
    p_child_id: childB,
    p_revision: ride1.revision,
    p_version: 1,
  });
  for (const childId of [childA, childB]) {
    await ok(driver.db, "report_arrival", {
      p_request_id: crypto.randomUUID(),
      p_ride_id: ride1.rideId,
      p_child_id: childId,
      p_revision: ride1.revision,
      p_version: 2,
    });
  }
  await ok(owner.db, "confirm_handoff", {
    p_request_id: crypto.randomUUID(),
    p_ride_id: ride1.rideId,
    p_child_id: childA,
    p_revision: ride1.revision,
    p_version: 3,
  });
  await ok(invitee.db, "confirm_handoff", {
    p_request_id: crypto.randomUUID(),
    p_ride_id: ride1.rideId,
    p_child_id: childB,
    p_revision: ride1.revision,
    p_version: 3,
  });
  assert.deepEqual(
    (await querySchedule(driverConn.tokenDigest, { days: 7, role: "driver" })).rides,
    driverBaseline.rides,
    "Completion changed driver schedule",
  );
  assert.deepEqual(
    (await querySchedule(inviteeConn.tokenDigest, { days: 7, role: "all" })).rides,
    inviteeBaseline.rides,
    "Completion changed family schedule",
  );

  // 7. Reassignment, withdrawal, cancellation take effect immediately.
  const ride2Status = (await ok(owner.db, "driver_status", { p_ride_id: ride2.rideId }))[0];
  const swapId = await ok(owner.db, "request_replacement", {
    p_id: crypto.randomUUID(),
    p_ride_id: ride2.rideId,
    p_family_id: familyA,
    p_revision: ride2.revision,
    p_driver_id: driver2.id,
    p_driver_family_id: familyD2,
    p_vehicle_id: car2,
    p_vehicle_version: 1,
    p_mode: "optional_swap",
    p_original_assignment_id: ride2Status.current_assignment_id,
    p_original_assignment_revision: ride2Status.current_assignment_revision,
    p_deadline: ride2Status.starts_at,
  });
  await ok(driver2.db, "accept_driver_proposal", {
    p_id: swapId,
    p_revision: ride2.revision,
    p_available_seats: 4,
    p_restraints: true,
  });
  assert.equal(
    Boolean(
      findRideByStart(
        (await querySchedule(driverConn.tokenDigest, { days: 7, role: "driver" })).rides,
        ride2.start,
      ),
    ),
    false,
    "Reassigned driver must lose the ride immediately",
  );
  assert.equal(
    findRideByStart(
      (await querySchedule(driver2Conn.tokenDigest, { days: 7, role: "driver" })).rides,
      ride2.start,
    )?.status,
    "confirmed",
  );

  await ok(driver.db, "withdraw_driver", { p_id: ride4.proposalId, p_revision: ride4.revision });
  assert.equal(
    findRideByStart((await querySchedule(inviteeConn.tokenDigest, { days: 7 })).rides, ride4.start)
      ?.status,
    "needs_driver",
  );

  await ok(owner.db, "cancel_ride", {
    p_ride_id: ride3.rideId,
    p_family_id: familyA,
    p_revision: ride3.revision,
  });
  assert.equal(
    findRideByStart(
      (await querySchedule(driverConn.tokenDigest, { days: 7, role: "driver" })).rides,
      ride3.start,
    )?.status,
    "cancelled",
  );
  assert.equal(
    findRideByStart((await querySchedule(inviteeConn.tokenDigest, { days: 7 })).rides, ride3.start)
      ?.status,
    "cancelled",
  );

  // 8. Circle removal & rejoin period binding.
  const staleCircle2Period = inviteeConn.ctx.circles.find(
    (c) => c.circle_id === circle2,
  ).circle_period_id;
  assert.ok(
    findRideByStart((await querySchedule(inviteeConn.tokenDigest, { days: 7 })).rides, rideCircle2.start),
  );
  await ok(owner.db, "remove_circle_family", {
    p_circle_id: circle2,
    p_family_id: familyB,
  });
  const afterRemove = await querySchedule(inviteeConn.tokenDigest, { days: 7 });
  assert.equal(Boolean(findRideByStart(afterRemove.rides, rideCircle2.start)), false);
  assert.ok(findRideByStart(afterRemove.rides, ride1.start));

  const [rejoinInv] = await ok(owner.db, "create_invitation", {
    p_kind: "circle",
    p_scope_id: circle2,
    p_email: invitee.email,
  });
  await ok(invitee.db, "accept_invitation", {
    p_kind: "circle",
    p_token: rejoinInv.token,
    p_family_id: familyB,
    p_display_name: "Invitee Parent",
  });
  assert.equal(
    Boolean(
      findRideByStart(
        (await querySchedule(inviteeConn.tokenDigest, { days: 7 })).rides,
        rideCircle2.start,
      ),
    ),
    false,
    "Rejoining a circle must require fresh consent",
  );
  const staleReq = await runtimeProvider.createAuthRequest({
    clientId: registered.client_id,
    redirectUri: "http://127.0.0.1:4444/callback",
    codeChallenge: pkceS256("s".repeat(48)),
    codeChallengeMethod: "S256",
    scope: "schedule:read",
    resource: CANONICAL_RESOURCE,
  });
  await denied(
    invitee.db,
    "mcp_approve_authorization",
    {
      p_request_token: staleReq.request_id,
      p_family_period_id: inviteeConn.ctx.family.family_period_id,
      p_circle_bindings: [
        { circle_id: circle2, circle_period_id: staleCircle2Period },
      ],
      p_expires_in_days: 7,
      p_adult_confirmed: true,
    },
    "PT409",
  );

  // 9. Window defaults (7d), hard cap (30d), and limit/truncation behavior.
  assert.equal(
    Boolean(
      findRideByStart(
        (await querySchedule(inviteeConn.tokenDigest, { days: 7 })).rides,
        rideDay10.start,
      ),
    ),
    false,
  );
  const thirtyDay = await querySchedule(inviteeConn.tokenDigest, { days: 90 });
  assert.equal(thirtyDay.window.days, 30);
  assert.ok(findRideByStart(thirtyDay.rides, rideDay10.start));
  assert.equal(Boolean(findRideByStart(thirtyDay.rides, rideDay35.start)), false);

  const ownerConn = await connectClient(owner, [circle1], "Owner Bulk Assistant");
  sql(`
    with seq as (select generate_series(1, 52) as n),
    new_rides as (
      insert into public.rides (
        id, circle_id, creator_family_id, created_by,
        pickup_summary, destination_summary, direction,
        starts_at, ends_at, timezone, creation_digest
      )
      select
        gen_random_uuid(),
        ${sqlLiteral(circle1)},
        ${sqlLiteral(familyA)},
        ${sqlLiteral(owner.id)},
        'Bulk Pickup',
        'Bulk Dropoff',
        'outbound',
        now() + make_interval(hours => 48 + n * 2),
        now() + make_interval(hours => 49 + n * 2),
        'UTC',
        extensions.digest(gen_random_uuid()::text, 'sha256')
      from seq
      returning id
    )
    insert into public.ride_families (ride_id, circle_id, family_id, status, responded_at)
    select id, ${sqlLiteral(circle1)}, ${sqlLiteral(familyA)}, 'joined', now()
    from new_rides;
  `);
  const smallLimit = await querySchedule(ownerConn.tokenDigest, { days: 30, limit: 5 });
  assert.equal(smallLimit.rides.length, 5);
  assert.equal(smallLimit.limit, 5);
  assert.equal(smallLimit.truncated, true);
  const bulk = await querySchedule(ownerConn.tokenDigest, { days: 30, limit: 200 });
  assert.equal(bulk.rides.length, 50);
  assert.equal(bulk.limit, 50);
  assert.equal(bulk.truncated, true);

  // 10. Kill switch during active pilot (revoke MUST stay operational!).
  await ok(admin, "set_mcp_kill_switch", {
    p_active: true,
    p_reason: "maintenance",
  });
  assert.deepEqual(await querySchedule(inviteeConn.tokenDigest), {
    ok: false,
    error: "kill_switch_active",
  });
  assert.deepEqual(
    await runtimeProvider.validateToken({
      tokenDigest: inviteeConn.tokenDigest,
      expectedResource: CANONICAL_RESOURCE,
    }),
    { ok: false, error: "kill_switch_active" },
  );
  assert.deepEqual(await runtimeProvider.runtimeStatus(), {
    ok: true,
    kill_switch_active: true,
  });
  await denied(
    owner.db,
    "mcp_approve_authorization",
    {
      p_request_token: staleReq.request_id,
      p_family_period_id: ownerConn.ctx.family.family_period_id,
      p_circle_bindings: [
        {
          circle_id: circle1,
          circle_period_id: ownerConn.ctx.circles[0].circle_period_id,
        },
      ],
      p_expires_in_days: 7,
      p_adult_confirmed: true,
    },
    "PT503",
  );
  // Revoke works even while kill switch is active.
  assert.deepEqual(
    await runtimeProvider.revokeToken(driverConn.tokenDigest, "client_disconnect"),
    { ok: true },
  );
  await ok(admin, "set_mcp_kill_switch", { p_active: false, p_reason: "" });
  assert.deepEqual(await querySchedule(driverConn.tokenDigest), {
    ok: false,
    error: "grant_revoked",
  });

  // 11. Concurrent PostgreSQL transaction tests (single-snapshot consistency & zero deadlocks).
  const concConn = await connectClient(owner, [circle1], "Concurrent Probe");
  const blocker = new pg.Client({ connectionString: status.DB_URL });
  const reader = new pg.Client({ connectionString: status.DB_URL });
  await Promise.all([blocker.connect(), reader.connect()]);
  try {
    await blocker.query("begin");
    await blocker.query("set local role authenticated");
    await blocker.query(
      "select set_config('request.jwt.claims', $1, true)",
      [JSON.stringify({ sub: owner.id, role: "authenticated", session_id: owner.sessionId })],
    );
    await blocker.query("select public.mcp_revoke_connection($1, 'user_revoked')", [
      concConn.grantId,
    ]);

    const readerPromise = (async () => {
      await reader.query("begin");
      await reader.query("set local role pool_mcp_runtime");
      const res = await reader.query(
        "select public.mcp_schedule_for_token($1, null, 7, 'all', 50, $2) as result",
        [concConn.tokenDigest, CANONICAL_RESOURCE],
      );
      await reader.query("commit");
      return res.rows[0].result;
    })();

    await new Promise((resolveWait) => setTimeout(resolveWait, 150));
    await blocker.query("commit");
    const readerResult = await readerPromise;
    assert.deepEqual(
      readerResult,
      { ok: false, error: "grant_revoked" },
      "Concurrent read after committed revocation must observe grant_revoked in one snapshot",
    );
  } finally {
    await Promise.all([blocker.end(), reader.end()]);
  }

  // Stress test: 10 parallel mixed reads & revocations -> zero deadlocks (40P01).
  const stressConn = await connectClient(owner, [circle1], "Deadlock Stress");
  const stressTasks = Array.from({ length: 10 }, async (_, idx) => {
    const client = new pg.Client({ connectionString: status.DB_URL });
    await client.connect();
    try {
      await client.query("begin");
      if (idx % 3 === 0) {
        await client.query("set local role pool_mcp_runtime");
        await client.query(
          "select public.mcp_revoke_token_by_digest($1, 'client_disconnect')",
          [stressConn.tokenDigest],
        );
      } else {
        await client.query("set local role pool_mcp_runtime");
        await client.query(
          "select public.mcp_schedule_for_token($1, null, 7, 'all', 50, $2)",
          [stressConn.tokenDigest, CANONICAL_RESOURCE],
        );
      }
      await client.query("commit");
    } finally {
      await client.end();
    }
  });
  await Promise.all(stressTasks);

  // 12. Connection lifecycle statuses & history truncation separation.
  const pendingConn = await connectClient(owner, [circle1], "Pending Code Assistant", 7, {
    exchange: false,
  });
  const activeConn = await connectClient(owner, [circle1], "Still Active Assistant");
  const expiredTokenConn = await connectClient(owner, [circle1], "Expired Token Assistant");
  sql(`
    update pool_private.mcp_access_tokens
    set created_at = now() - interval '2 hours',
        expires_at = now() - interval '1 hour'
    where token_digest = ${sqlLiteral(expiredTokenConn.tokenDigest)};
  `);
  const expiredCodeConn = await connectClient(owner, [circle1], "Expired Code Assistant", 7, {
    exchange: false,
  });
  sql(`
    update pool_private.mcp_oauth_codes
    set created_at = now() - interval '10 minutes',
        expires_at = now() - interval '5 minutes'
    where code_digest = ${sqlLiteral(expiredCodeConn.codeDigest)};
  `);
  const beforeHistory = await ok(owner.db, "mcp_connections_overview");
  assert.equal(
    beforeHistory.connections.find((c) => c.grant_id === activeConn.grantId)?.status,
    "active",
  );
  assert.equal(
    beforeHistory.connections.find((c) => c.grant_id === pendingConn.grantId)?.status,
    "pending",
  );
  assert.equal(
    beforeHistory.connections.find((c) => c.grant_id === expiredTokenConn.grantId)?.status,
    "expired",
  );
  assert.equal(
    beforeHistory.connections.find((c) => c.grant_id === expiredCodeConn.grantId)?.status,
    "expired",
  );

  // Insert 55 newer revoked grants so naive limit 50 would hide activeConn/pendingConn.
  sql(`
    insert into pool_private.mcp_agent_grants (
      user_id, family_id, family_period_id, client_id, client_name, redirect_uri,
      scope, resource, credential_epoch, adult_confirmed_at, created_at, expires_at,
      effective_expires_at, revoked_at, revoked_reason
    )
    select
      ${sqlLiteral(owner.id)},
      ${sqlLiteral(familyA)},
      ${sqlLiteral(ownerConn.ctx.family.family_period_id)},
      ${sqlLiteral(registered.client_id)},
      'Old History ' || n,
      'http://127.0.0.1:4444/callback',
      'schedule:read',
      ${sqlLiteral(CANONICAL_RESOURCE)},
      pool_private.mcp_credential_epoch(${sqlLiteral(owner.id)}),
      now(),
      now() + make_interval(secs => n),
      now() + interval '7 days',
      now() + make_interval(secs => n + 300),
      now(),
      'user_revoked'
    from generate_series(1, 55) as n;
  `);
  const overview = await ok(owner.db, "mcp_connections_overview");
  assert.equal(overview.history_truncated, true);
  assert.equal(
    overview.connections.find((c) => c.grant_id === activeConn.grantId)?.status,
    "active",
    "Active connection must never be hidden behind 50+ history rows",
  );
  assert.equal(
    overview.connections.find((c) => c.grant_id === pendingConn.grantId)?.status,
    "pending",
    "Pending connection must never be hidden behind 50+ history rows",
  );
  assert.equal(
    overview.connections.filter((c) => c.status === "expired" || c.status === "revoked").length,
    50,
  );

  // 13. Stale & revoked auth.sessions rejection on approval RPC.
  const freshReq = await runtimeProvider.createAuthRequest({
    clientId: registered.client_id,
    redirectUri: "http://127.0.0.1:4444/callback",
    codeChallenge: pkceS256("q".repeat(48)),
    codeChallengeMethod: "S256",
    scope: "schedule:read",
    resource: CANONICAL_RESOURCE,
  });
  sql(`update auth.sessions set created_at = now() - interval '13 hours' where id = ${sqlLiteral(invitee.sessionId)}`);
  await denied(
    invitee.db,
    "mcp_approve_authorization",
    {
      p_request_token: freshReq.request_id,
      p_family_period_id: inviteeConn.ctx.family.family_period_id,
      p_circle_bindings: [
        { circle_id: circle1, circle_period_id: inviteeConn.ctx.circles[0].circle_period_id },
      ],
      p_expires_in_days: 7,
      p_adult_confirmed: true,
    },
    "PT401",
  );
  sql(`update auth.sessions set created_at = now(), not_after = now() - interval '1 minute' where id = ${sqlLiteral(invitee.sessionId)}`);
  await denied(
    invitee.db,
    "mcp_approve_authorization",
    {
      p_request_token: freshReq.request_id,
      p_family_period_id: inviteeConn.ctx.family.family_period_id,
      p_circle_bindings: [
        { circle_id: circle1, circle_period_id: inviteeConn.ctx.circles[0].circle_period_id },
      ],
      p_expires_in_days: 7,
      p_adult_confirmed: true,
    },
    "PT401",
  );
  sql(`update auth.sessions set not_after = null where id = ${sqlLiteral(invitee.sessionId)}`);

  // Deleted session row rejected with PT401.
  const ephemeralUser = await user("deleted-session");
  sql(`delete from auth.sessions where id = ${sqlLiteral(ephemeralUser.sessionId)}`);
  await denied(
    ephemeralUser.db,
    "mcp_pending_authorization",
    { p_request_token: freshReq.request_id },
    "PT401",
  );

  // 14. Automatic server-side password-change revocation trigger (without explicit RPC call!).
  const triggerUser = await user("pw-trigger");
  const triggerFamily = await ok(triggerUser.db, "create_family", {
    p_name: "Trigger Family",
    p_display_name: "Trigger Parent",
  });
  const triggerCircle = await ok(triggerUser.db, "create_circle", {
    p_family_id: triggerFamily,
    p_name: "Trigger Circle",
  });
  const trigActive = await connectClient(triggerUser, [triggerCircle], "Trigger Active");
  const trigUnredeemed = await connectClient(triggerUser, [triggerCircle], "Trigger Pending", 7, {
    exchange: false,
  });
  const trigPendingReq = await runtimeProvider.createAuthRequest({
    clientId: registered.client_id,
    redirectUri: "http://127.0.0.1:4444/callback",
    codeChallenge: pkceS256("t".repeat(48)),
    codeChallengeMethod: "S256",
    scope: "schedule:read",
    resource: CANONICAL_RESOURCE,
  });
  // Slight pause so credentials_reset_at is strictly after created_at.
  await new Promise((r) => setTimeout(r, 20));
  const pwUpdate = await triggerUser.db.auth.updateUser({
    password: `Pool-rotated-${crypto.randomUUID()}!`,
  });
  assert.ifError(pwUpdate.error);
  assert.equal(
    sql(
      `select count(*) from auth.sessions where id = ${sqlLiteral(triggerUser.sessionId)}`,
    ),
    "1",
    "User-initiated password update must keep the current auth.sessions row alive",
  );

  assert.equal(
    sql(`select revoked_reason from pool_private.mcp_agent_grants where id = ${sqlLiteral(trigActive.grantId)}`),
    "account_recovery",
  );
  assert.equal(
    sql(`select revoked_reason from pool_private.mcp_agent_grants where id = ${sqlLiteral(trigUnredeemed.grantId)}`),
    "account_recovery",
  );
  assert.deepEqual(
    await runtimeProvider.validateToken({
      tokenDigest: trigActive.tokenDigest,
      expectedResource: CANONICAL_RESOURCE,
    }),
    { ok: false, error: "grant_revoked" },
  );
  assert.deepEqual(await querySchedule(trigActive.tokenDigest), {
    ok: false,
    error: "grant_revoked",
  });
  assert.deepEqual(
    await runtimeProvider.exchangeCode({
      codeDigest: trigUnredeemed.codeDigest,
      clientId: trigUnredeemed.clientId,
      redirectUri: trigUnredeemed.redirectUri,
      codeVerifier: trigUnredeemed.verifier,
      resource: CANONICAL_RESOURCE,
    }),
    { ok: false, error: "invalid_grant" },
  );
  await denied(
    triggerUser.db,
    "mcp_pending_authorization",
    { p_request_token: trigPendingReq.request_id },
    "PT401",
  );
  const triggerFollowup = await ok(triggerUser.db, "mcp_revoke_all_connections", {
    p_reason: "account_recovery",
  });
  assert.equal(triggerFollowup.revoked_count, 0);

  // Admin password reset deletes all auth.sessions rows in GoTrue v2.197.0,
  // so subsequent account_recovery RPC calls with the deleted session fail PT401.
  const adminPwUpdate = await admin.auth.admin.updateUserById(triggerUser.id, {
    password: `Pool-admin-rotated-${crypto.randomUUID()}!`,
  });
  assert.ifError(adminPwUpdate.error);
  assert.equal(
    sql(
      `select count(*) from auth.sessions where id = ${sqlLiteral(triggerUser.sessionId)}`,
    ),
    "0",
  );
  await denied(
    triggerUser.db,
    "mcp_revoke_all_connections",
    { p_reason: "account_recovery" },
    "PT401",
  );

  // 15. Expiry, user disconnect, banned/deleted, and explicit account recovery RPC.
  sql(`
    update pool_private.mcp_agent_grants
    set created_at = now() - interval '8 days',
        expires_at = now() - interval '1 minute',
        effective_expires_at = now() - interval '1 minute'
    where id = ${sqlLiteral(driver2Conn.grantId)};
  `);
  assert.deepEqual(await querySchedule(driver2Conn.tokenDigest), {
    ok: false,
    error: "grant_expired",
  });

  await ok(invitee.db, "mcp_revoke_connection", {
    p_grant_id: inviteeConn.grantId,
    p_reason: "user_revoked",
  });
  assert.deepEqual(await querySchedule(inviteeConn.tokenDigest), {
    ok: false,
    error: "grant_revoked",
  });

  sql(`update auth.users set banned_until = now() + interval '1 hour' where id = ${sqlLiteral(owner.id)}`);
  assert.deepEqual(await querySchedule(ownerConn.tokenDigest), {
    ok: false,
    error: "account_ineligible",
  });
  sql(`update auth.users set banned_until = null, deleted_at = now() where id = ${sqlLiteral(owner.id)}`);
  assert.deepEqual(await querySchedule(ownerConn.tokenDigest), {
    ok: false,
    error: "account_ineligible",
  });
  sql(`update auth.users set deleted_at = null where id = ${sqlLiteral(owner.id)}`);

  // Defense-in-depth: account_recovery requires a recorded recent password reset (<= 15 minutes).
  await denied(
    owner.db,
    "mcp_revoke_all_connections",
    { p_reason: "account_recovery" },
    "PT409",
  );
  assert.equal((await querySchedule(ownerConn.tokenDigest)).ok, true);

  sql(`
    insert into pool_private.mcp_account_security (user_id, credentials_reset_at)
    values (${sqlLiteral(owner.id)}, now() - interval '20 minutes')
    on conflict (user_id) do update set credentials_reset_at = now() - interval '20 minutes';
  `);
  await denied(
    owner.db,
    "mcp_revoke_all_connections",
    { p_reason: "account_recovery" },
    "PT409",
  );
  assert.equal((await querySchedule(ownerConn.tokenDigest)).ok, true);

  sql(`
    update pool_private.mcp_account_security
    set credentials_reset_at = now()
    where user_id = ${sqlLiteral(owner.id)};
  `);
  const recoveryResult = await ok(owner.db, "mcp_revoke_all_connections", {
    p_reason: "account_recovery",
  });
  assert.ok(recoveryResult.revoked_count >= 1);
  assert.deepEqual(await querySchedule(ownerConn.tokenDigest), {
    ok: false,
    error: "grant_revoked",
  });

  // 16. Round 2 hardening regression tests:
  //     a) Blocked approval revalidation (logout, password recovery, kill switch) + password trigger timestamp race.
  async function waitForBlocked(pid) {
    const monitor = new pg.Client({ connectionString: status.DB_URL });
    await monitor.connect();
    try {
      for (let i = 0; i < 80; i++) {
        const res = await monitor.query(
          "select wait_event_type from pg_stat_activity where pid = $1",
          [pid],
        );
        if (res.rows[0]?.wait_event_type === "Lock") return;
        await new Promise((r) => setTimeout(r, 25));
      }
      throw new Error(`Backend pid ${pid} did not block on a lock in time`);
    } finally {
      await monitor.end();
    }
  }

  for (const scenario of ["logout", "password_recovery", "kill_switch"]) {
    const raceUser = await user(`approve-race-${scenario}`);
    const raceFamily = await ok(raceUser.db, "create_family", {
      p_name: `Race Family ${scenario}`,
      p_display_name: "Race Parent",
    });
    const raceCircle = await ok(raceUser.db, "create_circle", {
      p_family_id: raceFamily,
      p_name: `Race Circle ${scenario}`,
    });
    const raceCtx = await ok(raceUser.db, "mcp_consent_context");
    const raceReq = await runtimeProvider.createAuthRequest({
      clientId: registered.client_id,
      redirectUri: "http://127.0.0.1:4444/callback",
      codeChallenge: pkceS256(`race-${scenario}-`.padEnd(48, "r")),
      codeChallengeMethod: "S256",
      scope: "schedule:read",
      resource: CANONICAL_RESOURCE,
    });
    assert.equal(raceReq.ok, true);
    const raceReqDigest = sha256Hex(raceReq.request_id);

    const blocker = new pg.Client({ connectionString: status.DB_URL });
    const approver = new pg.Client({ connectionString: status.DB_URL });
    await Promise.all([blocker.connect(), approver.connect()]);
    try {
      const approverPid = (await approver.query("select pg_backend_pid() as pid")).rows[0].pid;
      await blocker.query("begin");
      await blocker.query(
        "select pg_advisory_xact_lock(hashtextextended('pool_mcp_account:' || $1, 0))",
        [raceUser.id],
      );
      if (scenario === "logout") {
        await blocker.query("delete from auth.sessions where id = $1", [raceUser.sessionId]);
      } else if (scenario === "password_recovery") {
        await blocker.query(
          "update auth.users set encrypted_password = $2 where id = $1",
          [raceUser.id, `$2a$10$racechanged${crypto.randomUUID().replaceAll("-", "")}`],
        );
      } else {
        await blocker.query("select public.set_mcp_kill_switch(true, 'approval_race')");
      }

      const approvePromise = (async () => {
        try {
          await approver.query("begin");
          await approver.query("set local role authenticated");
          await approver.query(
            "select set_config('request.jwt.claims', $1, true)",
            [JSON.stringify({ sub: raceUser.id, role: "authenticated", session_id: raceUser.sessionId })],
          );
          await approver.query(
            "select public.mcp_approve_authorization($1, $2, $3::jsonb, 7, true)",
            [
              raceReq.request_id,
              raceCtx.family.family_period_id,
              JSON.stringify([
                {
                  circle_id: raceCircle,
                  circle_period_id: raceCtx.circles[0].circle_period_id,
                },
              ]),
            ],
          );
          await approver.query("commit");
          return { ok: true };
        } catch (err) {
          await approver.query("rollback").catch(() => {});
          return { ok: false, code: err.code, message: err.message };
        }
      })();

      await waitForBlocked(approverPid);
      await blocker.query("commit");
      const result = await approvePromise;
      assert.equal(result.ok, false, `Approval must fail when ${scenario} commits while blocked`);
      const expectedCode = scenario === "kill_switch" ? "PT503" : "PT401";
      assert.equal(result.code, expectedCode, `${scenario}: got ${result.code} ${result.message}`);
      assert.equal(
        sql(`select consumed_at is null from pool_private.mcp_oauth_auth_requests where request_digest = ${sqlLiteral(raceReqDigest)}`),
        "t",
        `${scenario}: auth request must stay unconsumed`,
      );
      assert.equal(
        sql(`select count(*) from pool_private.mcp_agent_grants where user_id = ${sqlLiteral(raceUser.id)}`),
        "0",
        `${scenario}: zero grants may be minted`,
      );
    } finally {
      await Promise.all([blocker.end(), approver.end()]);
      if (scenario === "kill_switch") {
        await ok(admin, "set_mcp_kill_switch", {
          p_active: false,
          p_reason: "",
          p_canonical_resource: CANONICAL_RESOURCE,
        });
      }
    }
  }

  //     b) Password trigger timestamp race: lock held before creating auth request.
  {
    const tsUser = await user("pw-ts-race");
    const tsFamily = await ok(tsUser.db, "create_family", {
      p_name: "TS Race Family",
      p_display_name: "TS Parent",
    });
    const tsCircle = await ok(tsUser.db, "create_circle", {
      p_family_id: tsFamily,
      p_name: "TS Race Circle",
    });
    const tsCtx = await ok(tsUser.db, "mcp_consent_context");

    const holder = new pg.Client({ connectionString: status.DB_URL });
    const updater = new pg.Client({ connectionString: status.DB_URL });
    await Promise.all([holder.connect(), updater.connect()]);
    try {
      const updaterPid = (await updater.query("select pg_backend_pid() as pid")).rows[0].pid;
      await holder.query("begin");
      await holder.query(
        "select pg_advisory_xact_lock(hashtextextended('pool_mcp_account:' || $1, 0))",
        [tsUser.id],
      );
      const updatePromise = updater.query(
        "update auth.users set encrypted_password = $2 where id = $1",
        [tsUser.id, `$2a$10$tschanged${crypto.randomUUID().replaceAll("-", "")}`],
      );
      await waitForBlocked(updaterPid);

      const midReq = await runtimeProvider.createAuthRequest({
        clientId: registered.client_id,
        redirectUri: "http://127.0.0.1:4444/callback",
        codeChallenge: pkceS256("ts-race-verifier-".padEnd(48, "t")),
        codeChallengeMethod: "S256",
        scope: "schedule:read",
        resource: CANONICAL_RESOURCE,
      });
      assert.equal(midReq.ok, true);
      await new Promise((r) => setTimeout(r, 20));
      await holder.query("commit");
      await updatePromise;

      const cmp = sql(`
        select (s.credentials_reset_at >= r.created_at)::text
        from pool_private.mcp_account_security s
        join pool_private.mcp_oauth_auth_requests r
          on r.request_digest = ${sqlLiteral(sha256Hex(midReq.request_id))}
        where s.user_id = ${sqlLiteral(tsUser.id)};
      `);
      assert.equal(cmp, "true", "Trigger must capture credentials_reset_at AFTER acquiring advisory lock");
      await denied(
        tsUser.db,
        "mcp_approve_authorization",
        {
          p_request_token: midReq.request_id,
          p_family_period_id: tsCtx.family.family_period_id,
          p_circle_bindings: [{ circle_id: tsCircle, circle_period_id: tsCtx.circles[0].circle_period_id }],
          p_expires_in_days: 7,
          p_adult_confirmed: true,
        },
        "PT401",
      );
    } finally {
      await Promise.all([holder.end(), updater.end()]);
    }
  }

  //     c) Blocked-exchange and blocked-read expiry-crossing tests (post-lock clock_timestamp()).
  {
    const exUser = await user("expiry-cross");
    const exFamily = await ok(exUser.db, "create_family", {
      p_name: "Expiry Family",
      p_display_name: "Expiry Parent",
    });
    const exCircle = await ok(exUser.db, "create_circle", {
      p_family_id: exFamily,
      p_name: "Expiry Circle",
    });
    const pendingExpConn = await connectClient(exUser, [exCircle], "Blocked Exchange", 7, {
      exchange: false,
    });
    sql(`
      update pool_private.mcp_oauth_codes
      set created_at = clock_timestamp() - interval '1 second',
          expires_at = clock_timestamp() + interval '350 milliseconds'
      where code_digest = ${sqlLiteral(pendingExpConn.codeDigest)};
    `);
    const blocker = new pg.Client({ connectionString: status.DB_URL });
    const exchanger = new pg.Client({ connectionString: status.DB_URL });
    await Promise.all([blocker.connect(), exchanger.connect()]);
    try {
      const exPid = (await exchanger.query("select pg_backend_pid() as pid")).rows[0].pid;
      await blocker.query("begin");
      await blocker.query("select 1 from pool_private.mcp_agent_grants where id = $1 for update", [
        pendingExpConn.grantId,
      ]);
      const exPromise = (async () => {
        await exchanger.query("begin");
        await exchanger.query("set local role pool_mcp_runtime");
        const r = await exchanger.query(
          "select public.mcp_oauth_exchange_code($1, $2, $3, $4, $5) as res",
          [
            pendingExpConn.codeDigest,
            pendingExpConn.clientId,
            pendingExpConn.redirectUri,
            pendingExpConn.verifier,
            CANONICAL_RESOURCE,
          ],
        );
        await exchanger.query("commit");
        return r.rows[0].res;
      })();
      await waitForBlocked(exPid);
      await new Promise((r) => setTimeout(r, 500));
      await blocker.query("rollback");
      assert.deepEqual(await exPromise, { ok: false, error: "invalid_grant" });
    } finally {
      await Promise.all([blocker.end(), exchanger.end()]);
    }

    const tokExpConn = await connectClient(exUser, [exCircle], "Blocked Read");
    sql(`
      update pool_private.mcp_access_tokens
      set created_at = clock_timestamp() - interval '1 second',
          expires_at = clock_timestamp() + interval '350 milliseconds'
      where token_digest = ${sqlLiteral(tokExpConn.tokenDigest)};
    `);
    const blocker2 = new pg.Client({ connectionString: status.DB_URL });
    const reader2 = new pg.Client({ connectionString: status.DB_URL });
    const validator2 = new pg.Client({ connectionString: status.DB_URL });
    await Promise.all([blocker2.connect(), reader2.connect(), validator2.connect()]);
    try {
      const rPid = (await reader2.query("select pg_backend_pid() as pid")).rows[0].pid;
      const vPid = (await validator2.query("select pg_backend_pid() as pid")).rows[0].pid;
      await blocker2.query("begin");
      await blocker2.query("select 1 from pool_private.mcp_agent_grants where id = $1 for update", [
        tokExpConn.grantId,
      ]);
      const rPromise = (async () => {
        await reader2.query("begin");
        await reader2.query("set local role pool_mcp_runtime");
        const r = await reader2.query(
          "select public.mcp_schedule_for_token($1, null, 7, 'all', 50, $2) as res",
          [tokExpConn.tokenDigest, CANONICAL_RESOURCE],
        );
        await reader2.query("commit");
        return r.rows[0].res;
      })();
      const vPromise = (async () => {
        await validator2.query("begin");
        await validator2.query("set local role pool_mcp_runtime");
        const r = await validator2.query(
          "select public.mcp_validate_token_by_digest($1, $2) as res",
          [tokExpConn.tokenDigest, CANONICAL_RESOURCE],
        );
        await validator2.query("commit");
        return r.rows[0].res;
      })();
      await Promise.all([waitForBlocked(rPid), waitForBlocked(vPid)]);
      await new Promise((r) => setTimeout(r, 500));
      await blocker2.query("rollback");
      assert.deepEqual(await rPromise, { ok: false, error: "invalid_token" });
      assert.deepEqual(await vPromise, { ok: false, error: "invalid_token" });
    } finally {
      await Promise.all([blocker2.end(), reader2.end(), validator2.end()]);
    }
  }

  //     d) Concurrent pruning + multi-grant password recovery -> zero deadlocks.
  {
    const pruneUser = await user("prune-race");
    const pruneFamily = await ok(pruneUser.db, "create_family", {
      p_name: "Prune Family",
      p_display_name: "Prune Parent",
    });
    const pruneCircle = await ok(pruneUser.db, "create_circle", {
      p_family_id: pruneFamily,
      p_name: "Prune Circle",
    });
    for (let i = 0; i < 4; i++) {
      const c = await connectClient(pruneUser, [pruneCircle], `Prune Grant ${i}`, 7, {
        exchange: i % 2 === 0,
      });
      sql(`
        update pool_private.mcp_oauth_codes
        set created_at = now() - interval '2 days' - interval '5 minutes',
            expires_at = now() - interval '2 days'
        where grant_id = ${sqlLiteral(c.grantId)};
      `);
    }
    const tasks = [];
    for (let i = 0; i < 4; i++) {
      tasks.push(
        (async () => {
          const client = new pg.Client({ connectionString: status.DB_URL });
          await client.connect();
          try {
            await client.query("select pool_private.mcp_prune_expired_records()");
          } finally {
            await client.end();
          }
        })(),
      );
      tasks.push(
        (async () => {
          const client = new pg.Client({ connectionString: status.DB_URL });
          await client.connect();
          try {
            await client.query(
              "update auth.users set encrypted_password = $2 where id = $1",
              [pruneUser.id, `$2a$10$prunerec${i}${crypto.randomUUID().replaceAll("-", "")}`],
            );
          } finally {
            await client.end();
          }
        })(),
      );
    }
    await Promise.all(tasks);
  }

  //     e) Signed-out JWT & pre-reset session cannot advance credentials_reset_at or revoke newer grants.
  {
    const cutUser = await user("cutoff-guard");
    const cutFamily = await ok(cutUser.db, "create_family", {
      p_name: "Cutoff Family",
      p_display_name: "Cutoff Parent",
    });
    const cutCircle = await ok(cutUser.db, "create_circle", {
      p_family_id: cutFamily,
      p_name: "Cutoff Circle",
    });
    const freshSignIn = await createClient(status.API_URL, publishableKey, options).auth.signInWithPassword({
      email: cutUser.email,
      password: cutUser.password,
    });
    assert.ifError(freshSignIn.error);
    const newerDb = createClient(status.API_URL, publishableKey, options);
    await newerDb.auth.setSession(freshSignIn.data.session);
    const newerConn = await connectClient({ db: newerDb }, [cutCircle], "Newer Session Agent");

    // Sign out first session -> non-expired JWT must fail PT401 and leave cutoff & newer grant intact.
    sql(`delete from auth.sessions where id = ${sqlLiteral(cutUser.sessionId)}`);
    await denied(cutUser.db, "mcp_revoke_all_connections", { p_reason: "account_recovery" }, "PT401");
    await denied(cutUser.db, "mcp_revoke_connection", { p_grant_id: newerConn.grantId, p_reason: "user_revoked" }, "PT401");
    assert.equal(
      sql(`select count(*) from pool_private.mcp_account_security where user_id = ${sqlLiteral(cutUser.id)}`),
      "0",
    );
    assert.deepEqual(
      await runtimeProvider.validateToken({ tokenDigest: newerConn.tokenDigest, expectedResource: CANONICAL_RESOURCE }),
      { ok: true },
    );

    // Pre-reset live session must NOT revoke grants created after a password reset.
    const preResetTime = new Date(Date.now() - 10_000).toISOString();
    sql(`
      insert into pool_private.mcp_account_security (user_id, credentials_reset_at)
      values (${sqlLiteral(cutUser.id)}, now() - interval '5 seconds')
      on conflict (user_id) do update set credentials_reset_at = now() - interval '5 seconds';
      insert into auth.sessions (id, user_id, created_at, updated_at)
      values (${sqlLiteral(cutUser.sessionId)}, ${sqlLiteral(cutUser.id)}, ${sqlLiteral(preResetTime)}, now());
    `);
    const beforeReset = sql(`select credentials_reset_at::text from pool_private.mcp_account_security where user_id = ${sqlLiteral(cutUser.id)}`);
    const postRevoke = await ok(cutUser.db, "mcp_revoke_all_connections", { p_reason: "account_recovery" });
    assert.equal(postRevoke.revoked_count, 0);
    assert.equal(
      sql(`select credentials_reset_at::text from pool_private.mcp_account_security where user_id = ${sqlLiteral(cutUser.id)}`),
      beforeReset,
    );
    assert.deepEqual(
      await runtimeProvider.validateToken({ tokenDigest: newerConn.tokenDigest, expectedResource: CANONICAL_RESOURCE }),
      { ok: true },
    );
  }

  //     f) DB capacity caps for unreferenced clients and pending auth requests.
  {
    const curUnref = Number(
      sql(`select count(*) from pool_private.mcp_oauth_clients c where not exists (select 1 from pool_private.mcp_agent_grants g where g.client_id = c.client_id)`),
    );
    const curPending = Number(
      sql(`select count(*) from pool_private.mcp_oauth_auth_requests where consumed_at is null and expires_at > clock_timestamp()`),
    );
    sql(`
      update pool_private.mcp_runtime_controls
      set max_unreferenced_clients = ${Math.max(1, curUnref)},
          max_pending_auth_requests = ${Math.max(1, curPending)}
      where singleton = true;
    `);
    try {
      if (curUnref >= 1) {
        const capReg = await runtimeProvider.registerClient({
          clientName: "Over Cap",
          redirectUris: ["https://cap.example/cb"],
        });
        assert.equal(capReg.ok, false);
        assert.equal(capReg.error, "capacity_exceeded");
        assert.ok(
          Number.isInteger(capReg.retry_after_seconds) &&
            capReg.retry_after_seconds >= 1 &&
            capReg.retry_after_seconds <= 3600,
          `Expected accurate register retry_after_seconds, got ${capReg.retry_after_seconds}`,
        );

        // Backdate an ungranted client with NO active unexpired auth request past the 1h abandonment window
        // while keeping an ungranted client with an active auth request intact -> onboarding recovers cleanly.
        const abandonedClientId = `pool-mcp-${"a".repeat(32)}`;
        const activeAuthClientId = `pool-mcp-${"b".repeat(32)}`;
        sql(`
          insert into pool_private.mcp_oauth_clients (client_id, client_name, redirect_uris, created_at)
          values
            (${sqlLiteral(abandonedClientId)}, 'Abandoned Client', array['https://abandoned.example/cb'], now() - interval '65 minutes'),
            (${sqlLiteral(activeAuthClientId)}, 'Active Auth Client', array['https://active-auth.example/cb'], now() - interval '65 minutes');
          insert into pool_private.mcp_oauth_auth_requests (
            request_digest, client_id, redirect_uri, code_challenge, code_challenge_method,
            scope, resource, expires_at
          ) values (
            ${sqlLiteral(sha256Hex("c".repeat(64)))},
            ${sqlLiteral(activeAuthClientId)},
            'https://active-auth.example/cb',
            ${sqlLiteral(pkceS256("active-auth-db-".padEnd(48, "a")))},
            'S256',
            'schedule:read',
            ${sqlLiteral(CANONICAL_RESOURCE)},
            now() + interval '5 minutes'
          );
          update pool_private.mcp_runtime_controls
          set max_unreferenced_clients = ${curUnref + 2}
          where singleton = true;
        `);
        const reclaimedReg = await runtimeProvider.registerClient({
          clientName: "Recovered After Abandonment",
          redirectUris: ["https://recovered.example/cb"],
        });
        assert.equal(reclaimedReg.ok, true);
        assert.equal(
          sql(`select count(*) from pool_private.mcp_oauth_clients where client_id = ${sqlLiteral(abandonedClientId)}`),
          "0",
          "Abandoned ungranted client must be reclaimed automatically",
        );
        assert.equal(
          sql(`select count(*) from pool_private.mcp_oauth_clients where client_id = ${sqlLiteral(activeAuthClientId)}`),
          "1",
          "Ungranted client with active unexpired auth request must NOT be reclaimed",
        );
      }
      if (curPending >= 1) {
        const capAuth = await runtimeProvider.createAuthRequest({
          clientId: registered.client_id,
          redirectUri: "http://127.0.0.1:4444/callback",
          codeChallenge: pkceS256("cap-verifier-".padEnd(48, "c")),
          codeChallengeMethod: "S256",
          scope: "schedule:read",
          resource: CANONICAL_RESOURCE,
        });
        assert.equal(capAuth.ok, false);
        assert.equal(capAuth.error, "capacity_exceeded");
        assert.ok(
          Number.isInteger(capAuth.retry_after_seconds) &&
            capAuth.retry_after_seconds >= 1 &&
            capAuth.retry_after_seconds <= 600,
          `Expected accurate auth request retry_after_seconds, got ${capAuth.retry_after_seconds}`,
        );
      }
    } finally {
      sql(`
        update pool_private.mcp_runtime_controls
        set max_unreferenced_clients = 1000,
            max_pending_auth_requests = 500
        where singleton = true;
      `);
    }
  }

  //     g) Post-pruning effective_expires_at stability + 90-day historical grant/client retention.
  {
    const histUser = await user("history-prune");
    const histFamily = await ok(histUser.db, "create_family", {
      p_name: "History Family",
      p_display_name: "History Parent",
    });
    const histCircle = await ok(histUser.db, "create_circle", {
      p_family_id: histFamily,
      p_name: "History Circle",
    });
    const prunedConn = await connectClient(histUser, [histCircle], "Pruned Code Expiry", 7, {
      exchange: false,
    });
    sql(`
      update pool_private.mcp_oauth_codes
      set created_at = now() - interval '2 days' - interval '5 minutes',
          expires_at = now() - interval '2 days'
      where grant_id = ${sqlLiteral(prunedConn.grantId)};
      update pool_private.mcp_agent_grants
      set created_at = now() - interval '3 days',
          adult_confirmed_at = now() - interval '3 days',
          expires_at = now() + interval '4 days',
          effective_expires_at = now() - interval '2 days'
      where id = ${sqlLiteral(prunedConn.grantId)};
    `);
    const beforePruneOverview = await ok(histUser.db, "mcp_connections_overview");
    const beforeEntry = beforePruneOverview.connections.find((c) => c.grant_id === prunedConn.grantId);
    assert.ok(beforeEntry);
    assert.equal(beforeEntry.status, "expired");
    assert.equal(beforeEntry.client_id, prunedConn.clientId);
    assert.equal(beforeEntry.redirect_uri, prunedConn.redirectUri);

    const oldClientId = `pool-mcp-${"e".repeat(32)}`;
    const recentClientId = `pool-mcp-${"d".repeat(32)}`;
    sql(`
      insert into pool_private.mcp_oauth_clients (client_id, client_name, redirect_uris, created_at)
      values
        (${sqlLiteral(oldClientId)}, 'Day Old Orphan', array['https://orphan.example/cb'], now() - interval '25 hours'),
        (${sqlLiteral(recentClientId)}, 'Fresh Orphan', array['https://fresh-orphan.example/cb'], now() - interval '2 hours');
    `);
    const ancientGrantId = crypto.randomUUID();
    sql(`
      insert into pool_private.mcp_agent_grants (
        id, user_id, family_id, family_period_id, client_id, client_name, redirect_uri,
        scope, resource, credential_epoch, adult_confirmed_at, created_at, expires_at,
        effective_expires_at, revoked_at, revoked_reason
      ) values (
        ${sqlLiteral(ancientGrantId)},
        ${sqlLiteral(histUser.id)},
        ${sqlLiteral(histFamily)},
        ${sqlLiteral(prunedConn.ctx.family.family_period_id)},
        ${sqlLiteral(prunedConn.clientId)},
        'Ancient Grant',
        'http://127.0.0.1:4444/callback',
        'schedule:read',
        ${sqlLiteral(CANONICAL_RESOURCE)},
        pool_private.mcp_credential_epoch(${sqlLiteral(histUser.id)}),
        now() - interval '120 days',
        now() - interval '120 days',
        now() - interval '113 days',
        now() - interval '119 days',
        now() - interval '95 days',
        'user_revoked'
      );
    `);

    const pruneResult = JSON.parse(sql("select pool_private.mcp_prune_expired_records()::text;"));
    assert.ok(pruneResult.codes_deleted >= 1);
    assert.ok(pruneResult.grants_deleted >= 1);
    assert.ok(pruneResult.clients_deleted >= 1);
    assert.equal(
      sql(`select count(*) from pool_private.mcp_oauth_codes where grant_id = ${sqlLiteral(prunedConn.grantId)}`),
      "0",
    );
    const afterPruneOverview = await ok(histUser.db, "mcp_connections_overview");
    const afterEntry = afterPruneOverview.connections.find((c) => c.grant_id === prunedConn.grantId);
    assert.ok(afterEntry);
    assert.equal(
      Date.parse(afterEntry.effective_expires_at),
      Date.parse(beforeEntry.effective_expires_at),
      "Pruning codes must preserve the exact historical effective_expires_at",
    );
    assert.equal(
      sql(`select count(*) from pool_private.mcp_agent_grants where id = ${sqlLiteral(ancientGrantId)}`),
      "0",
    );
    assert.equal(
      sql(`select count(*) from pool_private.mcp_oauth_clients where client_id = ${sqlLiteral(oldClientId)}`),
      "0",
    );
    assert.equal(
      sql(`select count(*) from pool_private.mcp_oauth_clients where client_id = ${sqlLiteral(recentClientId)}`),
      "1",
    );
  }

  // 16b. Round 3 hardening regression tests:
  //      a) Blocked bulk revocation rejects cleanly with PT401 if session ends while waiting on grant locks.
  for (const reason of ["user_revoked", "account_recovery"]) {
    const bulkUser = await user(`bulk-logout-${reason}`);
    const bulkFamily = await ok(bulkUser.db, "create_family", {
      p_name: `Bulk Race Family ${reason}`,
      p_display_name: "Bulk Race Parent",
    });
    const bulkCircle = await ok(bulkUser.db, "create_circle", {
      p_family_id: bulkFamily,
      p_name: `Bulk Race Circle ${reason}`,
    });
    const bulkConn = await connectClient(bulkUser, [bulkCircle], `Bulk Race ${reason}`);

    const blocker = new pg.Client({ connectionString: status.DB_URL });
    const revoker = new pg.Client({ connectionString: status.DB_URL });
    await Promise.all([blocker.connect(), revoker.connect()]);
    try {
      const revokerPid = (await revoker.query("select pg_backend_pid() as pid")).rows[0].pid;
      await blocker.query("begin");
      await blocker.query(
        "select 1 from pool_private.mcp_agent_grants where id = $1 for update",
        [bulkConn.grantId],
      );

      const revokePromise = (async () => {
        try {
          await revoker.query("begin");
          await revoker.query("set local role authenticated");
          await revoker.query(
            "select set_config('request.jwt.claims', $1, true)",
            [JSON.stringify({ sub: bulkUser.id, role: "authenticated", session_id: bulkUser.sessionId })],
          );
          await revoker.query("select public.mcp_revoke_all_connections($1)", [reason]);
          await revoker.query("commit");
          return { ok: true };
        } catch (err) {
          await revoker.query("rollback").catch(() => {});
          return { ok: false, code: err.code, message: err.message };
        }
      })();

      await waitForBlocked(revokerPid);
      await blocker.query("delete from auth.sessions where id = $1", [bulkUser.sessionId]);
      await blocker.query("commit");

      const result = await revokePromise;
      assert.equal(result.ok, false, `Blocked bulk revoke (${reason}) must fail after concurrent logout`);
      assert.equal(result.code, "PT401", `Expected PT401 for ${reason}, got ${result.code} ${result.message}`);
      assert.equal(
        sql(`select revoked_at is null from pool_private.mcp_agent_grants where id = ${sqlLiteral(bulkConn.grantId)}`),
        "t",
        `Grant must remain unrevoked after rejected bulk revoke (${reason})`,
      );
      assert.deepEqual(
        await runtimeProvider.validateToken({
          tokenDigest: bulkConn.tokenDigest,
          expectedResource: CANONICAL_RESOURCE,
        }),
        { ok: true },
      );
    } finally {
      await Promise.all([blocker.end(), revoker.end()]);
    }
  }

  //      b) Expired historical grants are untouched by bulk disconnect & password recovery,
  //         and retention anchors strictly to LEAST(COALESCE(revoked_at, effective_expires_at), effective_expires_at).
  {
    const agedUser = await user("aged-grants");
    const agedFamily = await ok(agedUser.db, "create_family", {
      p_name: "Aged Family",
      p_display_name: "Aged Parent",
    });
    const agedCircle = await ok(agedUser.db, "create_circle", {
      p_family_id: agedFamily,
      p_name: "Aged Circle",
    });
    const activeForBulk = await connectClient(agedUser, [agedCircle], "Active Bulk");
    const agedBulkId = crypto.randomUUID();
    const agedPwId = crypto.randomUUID();
    const earlyExpiredRevokedId = crypto.randomUUID();
    sql(`
      insert into pool_private.mcp_agent_grants (
        id, user_id, family_id, family_period_id, client_id, client_name, redirect_uri,
        scope, resource, credential_epoch, adult_confirmed_at, created_at, expires_at,
        effective_expires_at, revoked_at, revoked_reason
      ) values
        (
          ${sqlLiteral(agedBulkId)},
          ${sqlLiteral(agedUser.id)},
          ${sqlLiteral(agedFamily)},
          ${sqlLiteral(activeForBulk.ctx.family.family_period_id)},
          ${sqlLiteral(activeForBulk.clientId)},
          'Aged Bulk Expired',
          'http://127.0.0.1:4444/callback',
          'schedule:read',
          ${sqlLiteral(CANONICAL_RESOURCE)},
          pool_private.mcp_credential_epoch(${sqlLiteral(agedUser.id)}),
          now() - interval '95 days',
          now() - interval '95 days',
          now() - interval '88 days',
          now() - interval '89 days',
          null,
          null
        ),
        (
          ${sqlLiteral(agedPwId)},
          ${sqlLiteral(agedUser.id)},
          ${sqlLiteral(agedFamily)},
          ${sqlLiteral(activeForBulk.ctx.family.family_period_id)},
          ${sqlLiteral(activeForBulk.clientId)},
          'Aged PW Expired',
          'http://127.0.0.1:4444/callback',
          'schedule:read',
          ${sqlLiteral(CANONICAL_RESOURCE)},
          pool_private.mcp_credential_epoch(${sqlLiteral(agedUser.id)}),
          now() - interval '95 days',
          now() - interval '95 days',
          now() - interval '88 days',
          now() - interval '89 days',
          null,
          null
        ),
        (
          ${sqlLiteral(earlyExpiredRevokedId)},
          ${sqlLiteral(agedUser.id)},
          ${sqlLiteral(agedFamily)},
          ${sqlLiteral(activeForBulk.ctx.family.family_period_id)},
          ${sqlLiteral(activeForBulk.clientId)},
          'Rewritten Late Revoke',
          'http://127.0.0.1:4444/callback',
          'schedule:read',
          ${sqlLiteral(CANONICAL_RESOURCE)},
          pool_private.mcp_credential_epoch(${sqlLiteral(agedUser.id)}),
          now() - interval '100 days',
          now() - interval '100 days',
          now() - interval '90 days',
          now() - interval '91 days',
          now() - interval '1 day',
          'user_revoked'
        );
    `);

    const bulkRes = await ok(agedUser.db, "mcp_revoke_all_connections", {
      p_reason: "user_revoked",
    });
    assert.equal(bulkRes.revoked_count, 1, "Bulk disconnect must not count already-expired historical grants");
    assert.equal(
      sql(`select revoked_at is null and revoked_reason is null from pool_private.mcp_agent_grants where id = ${sqlLiteral(agedBulkId)}`),
      "t",
    );
    assert.equal(
      sql(`select count(*) from pool_private.mcp_audit_events where grant_id = ${sqlLiteral(agedBulkId)} and event_kind = 'grant_revoked'`),
      "0",
    );

    const activeForPw = await connectClient(agedUser, [agedCircle], "Active PW");
    const pwRes = await admin.auth.admin.updateUserById(agedUser.id, {
      password: `Pool-aged-pw-${crypto.randomUUID()}!`,
    });
    assert.ifError(pwRes.error);
    assert.equal(
      sql(`select revoked_reason from pool_private.mcp_agent_grants where id = ${sqlLiteral(activeForPw.grantId)}`),
      "account_recovery",
    );
    assert.equal(
      sql(`select revoked_at is null and revoked_reason is null from pool_private.mcp_agent_grants where id = ${sqlLiteral(agedPwId)}`),
      "t",
    );
    assert.equal(
      sql(`select count(*) from pool_private.mcp_audit_events where grant_id = ${sqlLiteral(agedPwId)} and event_kind = 'grant_revoked'`),
      "0",
    );

    // Retention anchor: earlyExpiredRevokedId (effective_expires_at -91d, revoked_at -1d) is pruned NOW,
    // and agedBulkId / agedPwId (effective_expires_at -89d) are pruned at now() + 2 days.
    sql("select pool_private.mcp_prune_expired_records();");
    assert.equal(
      sql(`select count(*) from pool_private.mcp_agent_grants where id = ${sqlLiteral(earlyExpiredRevokedId)}`),
      "0",
      "Retention must anchor to LEAST(revoked_at, effective_expires_at)",
    );
    assert.equal(
      sql(`select count(*) from pool_private.mcp_agent_grants where id in (${sqlLiteral(agedBulkId)}, ${sqlLiteral(agedPwId)})`),
      "2",
    );
    sql("select pool_private.mcp_prune_expired_records(clock_timestamp() + interval '2 days');");
    assert.equal(
      sql(`select count(*) from pool_private.mcp_agent_grants where id in (${sqlLiteral(agedBulkId)}, ${sqlLiteral(agedPwId)})`),
      "0",
    );
  }

  //      c) Whitespace-padded redirect_uri, resource, and client_id are rejected across SQL RPCs.
  {
    const wsClient = await runtimeProvider.registerClient({
      clientName: "WS SQL Probe",
      redirectUris: ["https://ws-sql.example/cb"],
    });
    assert.equal(wsClient.ok, true);
    assert.equal(
      (
        await runtimeProvider.registerClient({
          clientName: "WS Padded Register",
          redirectUris: [" https://ws-sql.example/cb "],
        })
      ).error,
      "invalid_redirect_uri",
    );
    assert.equal(
      (
        await runtimeProvider.createAuthRequest({
          clientId: ` ${wsClient.client_id}`,
          redirectUri: "https://ws-sql.example/cb",
          codeChallenge: pkceS256("ws-sql-verifier-".padEnd(48, "w")),
          codeChallengeMethod: "S256",
          scope: "schedule:read",
          resource: CANONICAL_RESOURCE,
        })
      ).error,
      "invalid_client",
    );
    assert.equal(
      (
        await runtimeProvider.createAuthRequest({
          clientId: wsClient.client_id,
          redirectUri: "https://ws-sql.example/cb ",
          codeChallenge: pkceS256("ws-sql-verifier-".padEnd(48, "w")),
          codeChallengeMethod: "S256",
          scope: "schedule:read",
          resource: CANONICAL_RESOURCE,
        })
      ).error,
      "invalid_redirect_uri",
    );
    assert.equal(
      (
        await runtimeProvider.createAuthRequest({
          clientId: wsClient.client_id,
          redirectUri: "https://ws-sql.example/cb",
          codeChallenge: pkceS256("ws-sql-verifier-".padEnd(48, "w")),
          codeChallengeMethod: "S256",
          scope: "schedule:read",
          resource: ` ${CANONICAL_RESOURCE} `,
        })
      ).error,
      "invalid_target",
    );
    await denied(
      admin,
      "set_mcp_kill_switch",
      { p_active: false, p_reason: "", p_canonical_resource: ` ${CANONICAL_RESOURCE}` },
      "PT400",
    );
    const wsUser = await user("ws-sql");
    const wsFamily = await ok(wsUser.db, "create_family", {
      p_name: "WS Family",
      p_display_name: "WS Parent",
    });
    const wsCircle = await ok(wsUser.db, "create_circle", {
      p_family_id: wsFamily,
      p_name: "WS Circle",
    });
    const wsPending = await connectClient(wsUser, [wsCircle], "WS Pending", 7, {
      exchange: false,
    });
    assert.deepEqual(
      await runtimeProvider.exchangeCode({
        codeDigest: wsPending.codeDigest,
        clientId: ` ${wsPending.clientId}`,
        redirectUri: wsPending.redirectUri,
        codeVerifier: wsPending.verifier,
        resource: CANONICAL_RESOURCE,
      }),
      { ok: false, error: "invalid_grant" },
    );
    assert.deepEqual(
      await runtimeProvider.exchangeCode({
        codeDigest: wsPending.codeDigest,
        clientId: wsPending.clientId,
        redirectUri: `${wsPending.redirectUri} `,
        codeVerifier: wsPending.verifier,
        resource: CANONICAL_RESOURCE,
      }),
      { ok: false, error: "invalid_grant" },
    );
    assert.deepEqual(
      await runtimeProvider.exchangeCode({
        codeDigest: wsPending.codeDigest,
        clientId: wsPending.clientId,
        redirectUri: wsPending.redirectUri,
        codeVerifier: wsPending.verifier,
        resource: ` ${CANONICAL_RESOURCE}`,
      }),
      { ok: false, error: "invalid_grant" },
    );
    const wsExchanged = await runtimeProvider.exchangeCode({
      codeDigest: wsPending.codeDigest,
      clientId: wsPending.clientId,
      redirectUri: wsPending.redirectUri,
      codeVerifier: wsPending.verifier,
      resource: CANONICAL_RESOURCE,
    });
    assert.equal(wsExchanged.ok, true);
    const wsTokenDigest = sha256Hex(wsExchanged.access_token);
    assert.deepEqual(
      await runtimeProvider.validateToken({
        tokenDigest: wsTokenDigest,
        expectedResource: `${CANONICAL_RESOURCE} `,
      }),
      { ok: false, error: "invalid_token" },
    );
    assert.deepEqual(
      await runtimeProvider.getSchedule({
        tokenDigest: wsTokenDigest,
        expectedResource: ` ${CANONICAL_RESOURCE}`,
      }),
      { ok: false, error: "invalid_token" },
    );
  }

  //     h) Real GoTrue refreshSession() regression test (refreshed_at keeps session fresh, >12h created_at still fails).
  {
    const refUser = await user("session-refresh");
    const refReq = await runtimeProvider.createAuthRequest({
      clientId: registered.client_id,
      redirectUri: "http://127.0.0.1:4444/callback",
      codeChallenge: pkceS256("refresh-verifier-".padEnd(48, "s")),
      codeChallengeMethod: "S256",
      scope: "schedule:read",
      resource: CANONICAL_RESOURCE,
    });
    assert.equal(refReq.ok, true);
    sql(`
      update auth.sessions
      set created_at = now() - interval '2 hours',
          updated_at = now() - interval '2 hours',
          refreshed_at = null
      where id = ${sqlLiteral(refUser.sessionId)};
    `);
    await denied(
      refUser.db,
      "mcp_pending_authorization",
      { p_request_token: refReq.request_id },
      "PT401",
    );
    const refreshed = await refUser.db.auth.refreshSession();
    assert.ifError(refreshed.error);
    const refreshedAt = sql(
      `select refreshed_at::text from auth.sessions where id = ${sqlLiteral(refUser.sessionId)}`,
    );
    assert.ok(refreshedAt, "Expected GoTrue refreshSession() to populate auth.sessions.refreshed_at");
    // Re-age updated_at while keeping refreshed_at fresh -> must STILL succeed.
    sql(`
      update auth.sessions
      set updated_at = now() - interval '2 hours'
      where id = ${sqlLiteral(refUser.sessionId)};
    `);
    const okAfterRefresh = await ok(refUser.db, "mcp_pending_authorization", {
      p_request_token: refReq.request_id,
    });
    assert.equal(okAfterRefresh.client_id, registered.client_id);
    // Aging created_at past 12h must still reject even with fresh refreshed_at.
    sql(`
      update auth.sessions
      set created_at = now() - interval '13 hours'
      where id = ${sqlLiteral(refUser.sessionId)};
    `);
    await denied(
      refUser.db,
      "mcp_pending_authorization",
      { p_request_token: refReq.request_id },
      "PT401",
    );
  }

  // 16c. Round 4 hardening regression tests:
  //      a) Bulk disconnect and password recovery serialize behind an in-flight token exchange
  //         crossing code expiry and revoke the newly minted 1-hour access token.
  for (const mode of ["bulk_disconnect", "password_recovery"]) {
    const raceUser = await user(`inflight-exp-${mode}`);
    const raceFamily = await ok(raceUser.db, "create_family", {
      p_name: `Inflight Expiry Family ${mode}`,
      p_display_name: "Inflight Parent",
    });
    const raceCircle = await ok(raceUser.db, "create_circle", {
      p_family_id: raceFamily,
      p_name: `Inflight Expiry Circle ${mode}`,
    });
    const pendingConn = await connectClient(raceUser, [raceCircle], `Inflight ${mode}`, 7, {
      exchange: false,
    });
    sql(`
      update pool_private.mcp_agent_grants
      set created_at = clock_timestamp() - interval '2 seconds',
          adult_confirmed_at = clock_timestamp() - interval '2 seconds',
          effective_expires_at = clock_timestamp() + interval '400 milliseconds'
      where id = ${sqlLiteral(pendingConn.grantId)};
      update pool_private.mcp_oauth_codes
      set created_at = clock_timestamp() - interval '1 second',
          expires_at = clock_timestamp() + interval '400 milliseconds'
      where code_digest = ${sqlLiteral(pendingConn.codeDigest)};
    `);

    const exchanger = new pg.Client({ connectionString: status.DB_URL });
    const revoker = new pg.Client({ connectionString: status.DB_URL });
    await Promise.all([exchanger.connect(), revoker.connect()]);
    try {
      const revokerPid = (await revoker.query("select pg_backend_pid() as pid")).rows[0].pid;
      await exchanger.query("begin");
      await exchanger.query("set local role pool_mcp_runtime");
      const exRes = (
        await exchanger.query(
          "select public.mcp_oauth_exchange_code($1, $2, $3, $4, $5) as res",
          [
            pendingConn.codeDigest,
            pendingConn.clientId,
            pendingConn.redirectUri,
            pendingConn.verifier,
            CANONICAL_RESOURCE,
          ],
        )
      ).rows[0].res;
      assert.equal(exRes.ok, true, `${mode}: in-flight exchange must succeed before code expiry`);
      const mintedDigest = sha256Hex(exRes.access_token);

      // Hold the exchange transaction uncommitted until AFTER the original code expiry.
      await new Promise((r) => setTimeout(r, 600));

      const revokePromise = (async () => {
        await revoker.query("begin");
        if (mode === "bulk_disconnect") {
          await revoker.query("set local role authenticated");
          await revoker.query(
            "select set_config('request.jwt.claims', $1, true)",
            [
              JSON.stringify({
                sub: raceUser.id,
                role: "authenticated",
                session_id: raceUser.sessionId,
              }),
            ],
          );
          const r = await revoker.query(
            "select public.mcp_revoke_all_connections('user_revoked') as res",
          );
          await revoker.query("commit");
          return r.rows[0].res;
        }
        await revoker.query(
          "update auth.users set encrypted_password = $2 where id = $1",
          [raceUser.id, `$2a$10$inflightpw${crypto.randomUUID().replaceAll("-", "")}`],
        );
        await revoker.query("commit");
        return { ok: true };
      })();

      await waitForBlocked(revokerPid);
      await exchanger.query("commit");
      const revokeResult = await revokePromise;

      if (mode === "bulk_disconnect") {
        assert.equal(
          revokeResult.revoked_count,
          1,
          "Bulk disconnect must wait for in-flight exchange and revoke the newly minted token",
        );
      }
      const expectedReason =
        mode === "bulk_disconnect" ? "user_revoked" : "account_recovery";
      assert.equal(
        sql(
          `select (revoked_at is not null and revoked_reason = ${sqlLiteral(expectedReason)})::text from pool_private.mcp_agent_grants where id = ${sqlLiteral(pendingConn.grantId)}`,
        ),
        "true",
        `${mode}: parent grant must be revoked`,
      );
      assert.equal(
        sql(
          `select (revoked_at is not null)::text from pool_private.mcp_access_tokens where token_digest = ${sqlLiteral(mintedDigest)}`,
        ),
        "true",
        `${mode}: newly minted access token must be revoked`,
      );
      assert.deepEqual(
        await runtimeProvider.validateToken({
          tokenDigest: mintedDigest,
          expectedResource: CANONICAL_RESOURCE,
        }),
        { ok: false, error: "grant_revoked" },
      );
      if (mode === "password_recovery") {
        const overview = await ok(raceUser.db, "mcp_connections_overview");
        const entry = overview.connections.find((c) => c.grant_id === pendingConn.grantId);
        assert.ok(entry);
        assert.equal(entry.status, "revoked");
      }
    } finally {
      await Promise.all([exchanger.end(), revoker.end()]);
    }
  }

  //      b) Client reclamation and pruning serialize cleanly with concurrent mcp_create_auth_request
  //         (no unhandled 23503 FK errors, no deadlocks).
  {
    const raceChallenge = pkceS256("client-reclaim-race-".padEnd(48, "r"));
    const pruneClientId = `pool-mcp-${crypto.randomUUID().replaceAll("-", "")}`;
    const reclaimClientId = `pool-mcp-${crypto.randomUUID().replaceAll("-", "")}`;
    const keepClientId = `pool-mcp-${crypto.randomUUID().replaceAll("-", "")}`;
    const cleanupClientIds = [pruneClientId, reclaimClientId, keepClientId];
    try {
      // Race A: pruning deletes idle client while authorizer waits on FOR KEY SHARE.
      sql(`
        insert into pool_private.mcp_oauth_clients (client_id, client_name, redirect_uris, created_at)
        values (${sqlLiteral(pruneClientId)}, 'Prune Race Client', array['https://prune-race.example/cb'], now() - interval '25 hours');
      `);
      const pruner = new pg.Client({ connectionString: status.DB_URL });
      const authorizerA = new pg.Client({ connectionString: status.DB_URL });
      await Promise.all([pruner.connect(), authorizerA.connect()]);
      try {
        const authAPid = (await authorizerA.query("select pg_backend_pid() as pid")).rows[0].pid;
        await pruner.query("begin");
        const pruneRes = (await pruner.query("select pool_private.mcp_prune_expired_records() as res")).rows[0].res;
        assert.ok(pruneRes.clients_deleted >= 1);
        assert.equal(
          (await pruner.query("select count(*)::int as c from pool_private.mcp_oauth_clients where client_id = $1", [pruneClientId])).rows[0].c,
          0,
        );
        const authAPromise = (async () => {
          await authorizerA.query("begin");
          await authorizerA.query("set local role pool_mcp_runtime");
          const r = await authorizerA.query(
            "select public.mcp_create_auth_request($1, $2, $3, 'S256', 'schedule:read', $4) as res",
            [pruneClientId, "https://prune-race.example/cb", raceChallenge, CANONICAL_RESOURCE],
          );
          await authorizerA.query("commit");
          return r.rows[0].res;
        })();
        await waitForBlocked(authAPid);
        await pruner.query("commit");
        assert.deepEqual(await authAPromise, { ok: false, error: "invalid_client" });
      } finally {
        await Promise.all([pruner.end(), authorizerA.end()]);
      }

      // Race B: registration reclamation deletes oldest abandoned client while authorizer waits.
      sql(`
        insert into pool_private.mcp_oauth_clients (client_id, client_name, redirect_uris, created_at)
        values (${sqlLiteral(reclaimClientId)}, 'Reclaim Race Client', array['https://reclaim-race.example/cb'], now() - interval '2 hours');
      `);
      const curUnrefForRace = Number(
        sql("select count(*) from pool_private.mcp_oauth_clients c where not exists (select 1 from pool_private.mcp_agent_grants g where g.client_id = c.client_id)"),
      );
      sql(`update pool_private.mcp_runtime_controls set max_unreferenced_clients = ${curUnrefForRace} where singleton = true;`);
      const reclaimer = new pg.Client({ connectionString: status.DB_URL });
      const authorizerB = new pg.Client({ connectionString: status.DB_URL });
      await Promise.all([reclaimer.connect(), authorizerB.connect()]);
      try {
        const authBPid = (await authorizerB.query("select pg_backend_pid() as pid")).rows[0].pid;
        await reclaimer.query("begin");
        await reclaimer.query("set local role pool_mcp_runtime");
        const recRes = (
          await reclaimer.query(
            "select public.mcp_register_oauth_client('New Client', array['https://new-race.example/cb']) as res",
          )
        ).rows[0].res;
        assert.equal(recRes.ok, true);
        cleanupClientIds.push(recRes.client_id);
        const authBPromise = (async () => {
          await authorizerB.query("begin");
          await authorizerB.query("set local role pool_mcp_runtime");
          const r = await authorizerB.query(
            "select public.mcp_create_auth_request($1, $2, $3, 'S256', 'schedule:read', $4) as res",
            [reclaimClientId, "https://reclaim-race.example/cb", raceChallenge, CANONICAL_RESOURCE],
          );
          await authorizerB.query("commit");
          return r.rows[0].res;
        })();
        await waitForBlocked(authBPid);
        await reclaimer.query("commit");
        assert.deepEqual(await authBPromise, { ok: false, error: "invalid_client" });
      } finally {
        await Promise.all([reclaimer.end(), authorizerB.end()]);
      }

      // Race C: authorizer holds FOR KEY SHARE first; pruning uses SKIP LOCKED and leaves client intact.
      sql(`
        insert into pool_private.mcp_oauth_clients (client_id, client_name, redirect_uris, created_at)
        values (${sqlLiteral(keepClientId)}, 'Keep Race Client', array['https://keep-race.example/cb'], now() - interval '25 hours');
      `);
      const authorizerC = new pg.Client({ connectionString: status.DB_URL });
      const prunerC = new pg.Client({ connectionString: status.DB_URL });
      await Promise.all([authorizerC.connect(), prunerC.connect()]);
      try {
        await authorizerC.query("begin");
        await authorizerC.query("set local role pool_mcp_runtime");
        const authCRes = (
          await authorizerC.query(
            "select public.mcp_create_auth_request($1, $2, $3, 'S256', 'schedule:read', $4) as res",
            [keepClientId, "https://keep-race.example/cb", raceChallenge, CANONICAL_RESOURCE],
          )
        ).rows[0].res;
        assert.equal(authCRes.ok, true);
        await prunerC.query("select pool_private.mcp_prune_expired_records()");
        await authorizerC.query("commit");
        assert.equal(
          sql(`select count(*) from pool_private.mcp_oauth_clients where client_id = ${sqlLiteral(keepClientId)}`),
          "1",
        );
        assert.equal(
          sql(`select count(*) from pool_private.mcp_oauth_auth_requests where client_id = ${sqlLiteral(keepClientId)}`),
          "1",
        );
      } finally {
        await Promise.all([authorizerC.end(), prunerC.end()]);
      }
    } finally {
      sql(`
        update pool_private.mcp_runtime_controls
        set max_unreferenced_clients = 1000
        where singleton = true;
        delete from pool_private.mcp_oauth_clients
        where client_id in (${cleanupClientIds.map(sqlLiteral).join(",")});
      `);
    }
  }

  //      c) Total auth-request cap filled with consumed requests returns exact Retry-After (~5s, not 600s).
  {
    const capClient = await runtimeProvider.registerClient({
      clientName: "Consumed Cap Probe",
      redirectUris: ["https://consumed-cap.example/cb"],
    });
    assert.equal(capClient.ok, true);
    const curPending = Number(
      sql("select count(*) from pool_private.mcp_oauth_auth_requests where consumed_at is null and expires_at > clock_timestamp()"),
    );
    const curUnexpiredTotal = Number(
      sql("select count(*) from pool_private.mcp_oauth_auth_requests where expires_at > clock_timestamp()"),
    );
    const maxPending = Math.max(curPending + 2, Math.ceil((curUnexpiredTotal + 1) / 20));
    const maxTotal = maxPending * 20;
    const fillCount = maxTotal - curUnexpiredTotal;
    const probeState = `round4-cap-probe-${crypto.randomUUID()}`;
    try {
      sql(`
        insert into pool_private.mcp_oauth_auth_requests (
          request_digest, client_id, redirect_uri, code_challenge, code_challenge_method,
          scope, resource, state, created_at, expires_at, consumed_at, outcome
        )
        select
          encode(extensions.digest(convert_to(${sqlLiteral(probeState)} || '-' || i::text, 'utf8'), 'sha256'), 'hex'),
          ${sqlLiteral(capClient.client_id)},
          'https://consumed-cap.example/cb',
          ${sqlLiteral(pkceS256("consumed-cap-verifier-".padEnd(48, "k")))},
          'S256',
          'schedule:read',
          ${sqlLiteral(CANONICAL_RESOURCE)},
          ${sqlLiteral(probeState)},
          clock_timestamp() - interval '9 minutes 55 seconds',
          clock_timestamp() + interval '5 seconds',
          clock_timestamp() - interval '1 minute',
          'denied'
        from generate_series(1, ${fillCount}) as i;
        update pool_private.mcp_runtime_controls
        set max_pending_auth_requests = ${maxPending}
        where singleton = true;
      `);
      const capRes = await runtimeProvider.createAuthRequest({
        clientId: capClient.client_id,
        redirectUri: "https://consumed-cap.example/cb",
        codeChallenge: pkceS256("consumed-cap-probe-".padEnd(48, "p")),
        codeChallengeMethod: "S256",
        scope: "schedule:read",
        resource: CANONICAL_RESOURCE,
      });
      assert.equal(capRes.ok, false);
      assert.equal(capRes.error, "capacity_exceeded");
      assert.ok(
        Number.isInteger(capRes.retry_after_seconds) &&
          capRes.retry_after_seconds >= 1 &&
          capRes.retry_after_seconds <= 10,
        `Expected consumed-cap retry_after_seconds in [1, 10], got ${capRes.retry_after_seconds}`,
      );
    } finally {
      sql(`
        delete from pool_private.mcp_oauth_auth_requests where state = ${sqlLiteral(probeState)};
        delete from pool_private.mcp_oauth_clients where client_id = ${sqlLiteral(capClient.client_id)};
        update pool_private.mcp_runtime_controls
        set max_pending_auth_requests = 500
        where singleton = true;
      `);
    }
  }

  // 17. Minimal audit log must never contain sensitive strings or raw secrets.
  const auditDump = sql(`
    select coalesce(jsonb_agg(to_jsonb(e)), '[]'::jsonb)::text
    from pool_private.mcp_audit_events e;
  `);
  for (const secret of [
    secretChildA,
    secretChildB,
    secretPickup,
    secretDest,
    secretPickupSummary,
    secretDestSummary,
    secretVehicle,
    circle1Name,
    circle2Name,
    ownerConn.code,
    ownerConn.accessToken,
    inviteeConn.code,
    inviteeConn.accessToken,
    trigActive.accessToken,
  ]) {
    assert.ok(!auditDump.includes(secret), `Secret leaked in audit log: ${secret}`);
  }

  console.log(
    "MCP read-only schedule real-session permission checks passed: catalog audit, transactional pool_mcp_runtime role, PostgREST JWT RPCs, persistent OAuth clients & single-use auth requests, audience binding, zero ride_id exposure, single-snapshot concurrent deadlock/revocation tests, stale-session rejection, password-change trigger, lifecycle/history separation, default-disabled kill switch, invariance, caps, and minimal audit logs.",
  );
}
