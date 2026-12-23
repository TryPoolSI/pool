-- Hosted read-only MCP schedule grants, persistent OAuth clients and
-- server-side authorization requests, credential-change revocation trigger,
-- fail-closed kill switch, audit log, and least-privilege runtime role.
--
-- Privacy, security, and invariance guarantees:
-- 1. OAuth clients are persisted in pool_private.mcp_oauth_clients and validated
--    for exact HTTPS/loopback redirect_uri matches on /authorize and /token.
-- 2. Authorization requests are stored server-side as SHA-256 digests of opaque
--    single-use 64-hex identifiers, bound to the canonical MCP resource URI, and
--    resolved exclusively by the authenticated approval RPC.
-- 3. Grant approval requires a live, non-expired, recently authenticated row in
--    auth.sessions and binds to the account's password credential epoch. Any
--    password change triggers automatic revocation of all grants, tokens, and
--    unconsumed codes, and invalidates older sessions and pending auth requests.
-- 4. Consent binds to exact family and circle membership periods from
--    pool_private.notification_periods so removal revokes access immediately and
--    rejoining requires fresh consent.
-- 5. Only SHA-256 digests of authorization requests, authorization codes, and
--    short-lived access tokens are stored (no refresh tokens, no raw secrets).
-- 6. mcp_schedule_for_token evaluates the full authorization chain and schedule
--    projection in ONE SQL statement (single MVCC snapshot) with a canonical
--    lock order across all routines (advisory account lock -> auth request ->
--    families -> circles -> grant -> token -> code). ride_id stays internal for
--    deterministic ordering only and is never emitted in tool responses.
-- 7. Early pickup, handoff progress, and completion leave the planned schedule
--    payload unchanged; genuine cancellation, driver reassignment, driver
--    withdrawal, and membership loss take effect immediately.
-- 8. pool_mcp_runtime can execute ONLY the seven dedicated MCP runtime RPCs.
-- 9. Real-family access defaults to DISABLED (kill_switch_active = true) until
--    explicitly enabled for pilot via service_role set_mcp_kill_switch(false, '').

do $$
begin
  if not exists (select 1 from pg_roles where rolname = 'pool_mcp_runtime') then
    create role pool_mcp_runtime nologin noinherit;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticator') then
    execute 'grant pool_mcp_runtime to authenticator';
  end if;
end $$;

create table pool_private.mcp_runtime_controls (
  singleton boolean primary key default true check (singleton),
  kill_switch_active boolean not null default true,
  reason text not null default 'pilot_not_enabled' check (length(reason) <= 160),
  canonical_resource text null check (
    canonical_resource is null
    or (
      length(btrim(canonical_resource)) between 1 and 512
      and canonical_resource = btrim(canonical_resource)
      and canonical_resource !~ '[[:cntrl:][:space:]#?\\]'
      and (
        canonical_resource ~ '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/.*)?$'
        or canonical_resource ~ '^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?(/.*)?$'
      )
      and position('..' in split_part(split_part(canonical_resource, '://', 2), '/', 1)) = 0
    )
  ),
  max_unreferenced_clients integer not null default 1000 check (max_unreferenced_clients between 1 and 100000),
  max_pending_auth_requests integer not null default 500 check (max_pending_auth_requests between 1 and 100000),
  updated_at timestamptz not null default now()
);

insert into pool_private.mcp_runtime_controls (singleton, kill_switch_active, reason, canonical_resource)
values (true, true, 'pilot_not_enabled', null);

create table pool_private.mcp_account_security (
  user_id uuid primary key references auth.users(id) on delete cascade,
  credentials_reset_at timestamptz not null default now()
);

create table pool_private.mcp_oauth_clients (
  client_id text primary key check (client_id ~ '^pool-mcp-[a-f0-9]{32}$'),
  client_name text not null check (length(btrim(client_name)) between 1 and 80),
  redirect_uris text[] not null check (cardinality(redirect_uris) between 1 and 10),
  token_endpoint_auth_method text not null default 'none' check (token_endpoint_auth_method = 'none'),
  grant_types text[] not null default array['authorization_code']::text[] check (grant_types = array['authorization_code']::text[]),
  response_types text[] not null default array['code']::text[] check (response_types = array['code']::text[]),
  scope text not null default 'schedule:read' check (scope = 'schedule:read'),
  created_at timestamptz not null default now(),
  last_used_at timestamptz null,
  revoked_at timestamptz null
);

create index mcp_oauth_clients_activity on pool_private.mcp_oauth_clients (coalesce(last_used_at, created_at), client_id);

create table pool_private.mcp_oauth_auth_requests (
  id uuid primary key default gen_random_uuid(),
  request_digest text not null unique check (request_digest ~ '^[a-f0-9]{64}$'),
  client_id text not null references pool_private.mcp_oauth_clients(client_id) on delete cascade,
  redirect_uri text not null check (length(btrim(redirect_uri)) between 1 and 512 and redirect_uri = btrim(redirect_uri)),
  code_challenge text not null check (code_challenge ~ '^[A-Za-z0-9_-]{43,128}$'),
  code_challenge_method text not null default 'S256' check (code_challenge_method = 'S256'),
  scope text not null default 'schedule:read' check (scope = 'schedule:read'),
  resource text not null check (length(btrim(resource)) between 1 and 512 and resource = btrim(resource)),
  state text null check (state is null or length(state) <= 512),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null check (
    expires_at > created_at and expires_at <= created_at + interval '15 minutes'
  ),
  consumed_at timestamptz null,
  consumed_by uuid null references auth.users(id) on delete set null,
  consumed_session_id uuid null,
  outcome text null check (outcome is null or outcome in ('approved', 'denied', 'revoked'))
);

create index mcp_oauth_auth_requests_expires on pool_private.mcp_oauth_auth_requests (expires_at);
create index mcp_oauth_auth_requests_client on pool_private.mcp_oauth_auth_requests (client_id);

create table pool_private.mcp_agent_grants (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  family_id uuid not null references public.families(id) on delete cascade,
  family_period_id uuid not null,
  client_id text not null references pool_private.mcp_oauth_clients(client_id),
  client_name text not null check (length(btrim(client_name)) between 1 and 80),
  redirect_uri text not null check (length(btrim(redirect_uri)) between 1 and 512 and redirect_uri = btrim(redirect_uri)),
  scope text not null default 'schedule:read' check (scope = 'schedule:read'),
  resource text not null check (length(btrim(resource)) between 1 and 512 and resource = btrim(resource)),
  auth_request_id uuid null unique,
  approved_session_id uuid null,
  credential_epoch text not null check (credential_epoch ~ '^[a-f0-9]{64}$'),
  adult_confirmed_at timestamptz not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null check (
    expires_at > created_at and expires_at <= created_at + interval '30 days'
  ),
  effective_expires_at timestamptz not null,
  revoked_at timestamptz null,
  revoked_reason text null check (
    revoked_reason is null
    or revoked_reason in (
      'user_revoked',
      'client_disconnect',
      'account_recovery',
      'code_replay',
      'operator_revoked'
    )
  ),
  last_used_at timestamptz null,
  check (effective_expires_at > created_at and effective_expires_at <= expires_at)
);

create index mcp_agent_grants_user_created on pool_private.mcp_agent_grants (user_id, created_at desc);
create index mcp_agent_grants_expires on pool_private.mcp_agent_grants (expires_at);

create table pool_private.mcp_grant_circles (
  grant_id uuid not null references pool_private.mcp_agent_grants(id) on delete cascade,
  circle_id uuid not null references public.circles(id) on delete cascade,
  circle_period_id uuid not null,
  circle_label text not null check (circle_label ~ '^Circle [1-9][0-9]*$'),
  primary key (grant_id, circle_id),
  unique (grant_id, circle_label)
);

create table pool_private.mcp_oauth_codes (
  id uuid primary key default gen_random_uuid(),
  grant_id uuid not null references pool_private.mcp_agent_grants(id) on delete cascade,
  code_digest text not null unique check (code_digest ~ '^[a-f0-9]{64}$'),
  client_id text not null references pool_private.mcp_oauth_clients(client_id),
  redirect_uri text not null check (length(btrim(redirect_uri)) between 1 and 512 and redirect_uri = btrim(redirect_uri)),
  code_challenge text not null check (code_challenge ~ '^[A-Za-z0-9_-]{43,128}$'),
  code_challenge_method text not null default 'S256' check (code_challenge_method = 'S256'),
  resource text not null check (length(btrim(resource)) between 1 and 512 and resource = btrim(resource)),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null check (
    expires_at > created_at and expires_at <= created_at + interval '10 minutes'
  ),
  consumed_at timestamptz null
);

create index mcp_oauth_codes_grant on pool_private.mcp_oauth_codes (grant_id);
create index mcp_oauth_codes_expires on pool_private.mcp_oauth_codes (expires_at);

create table pool_private.mcp_access_tokens (
  id uuid primary key default gen_random_uuid(),
  grant_id uuid not null references pool_private.mcp_agent_grants(id) on delete cascade,
  token_digest text not null unique check (token_digest ~ '^[a-f0-9]{64}$'),
  token_last4 text not null check (token_last4 ~ '^[a-f0-9]{4}$'),
  resource text not null check (length(btrim(resource)) between 1 and 512 and resource = btrim(resource)),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null check (
    expires_at > created_at and expires_at <= created_at + interval '1 hour'
  ),
  revoked_at timestamptz null,
  last_used_at timestamptz null
);

create index mcp_access_tokens_grant on pool_private.mcp_access_tokens (grant_id);
create index mcp_access_tokens_expires on pool_private.mcp_access_tokens (expires_at);

create table pool_private.mcp_audit_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  grant_id uuid null references pool_private.mcp_agent_grants(id) on delete set null,
  event_kind text not null check (
    event_kind in (
      'grant_approved',
      'token_issued',
      'schedule_read',
      'grant_revoked',
      'token_revoked',
      'code_replay_revoked',
      'access_denied'
    )
  ),
  outcome text not null check (outcome in ('ok', 'denied', 'revoked')),
  detail_code text null check (detail_code is null or detail_code ~ '^[a-z0-9_]{1,48}$'),
  circle_count integer null check (circle_count is null or circle_count >= 0),
  result_count integer null check (result_count is null or result_count between 0 and 50),
  window_days integer null check (window_days is null or window_days between 1 and 30),
  occurred_at timestamptz not null default clock_timestamp()
);

create index mcp_audit_events_user_occurred on pool_private.mcp_audit_events (user_id, occurred_at desc);
create index mcp_audit_events_occurred on pool_private.mcp_audit_events (occurred_at);

revoke all on table
  pool_private.mcp_runtime_controls,
  pool_private.mcp_account_security,
  pool_private.mcp_oauth_clients,
  pool_private.mcp_oauth_auth_requests,
  pool_private.mcp_agent_grants,
  pool_private.mcp_grant_circles,
  pool_private.mcp_oauth_codes,
  pool_private.mcp_access_tokens,
  pool_private.mcp_audit_events
from public, anon, authenticated, pool_mcp_runtime;

-- Internal helpers (revoked from all application/runtime roles).

create function pool_private.mcp_valid_redirect_uri(p_uri text) returns boolean
language sql immutable set search_path = '' as $$
  select p_uri is not null
    and length(p_uri) between 1 and 512
    and p_uri = btrim(p_uri)
    and p_uri !~ '[[:cntrl:][:space:]#\\]'
    and (
      p_uri ~ '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/.*)?$'
      or p_uri ~ '^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?(/.*)?$'
    )
    and position('..' in split_part(split_part(p_uri, '://', 2), '/', 1)) = 0
$$;

create function pool_private.mcp_valid_resource_uri(p_uri text) returns boolean
language sql immutable set search_path = '' as $$
  select p_uri is not null
    and length(p_uri) between 1 and 512
    and p_uri = btrim(p_uri)
    and p_uri !~ '[[:cntrl:][:space:]#?\\]'
    and (
      p_uri ~ '^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/.*)?$'
      or p_uri ~ '^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]{1,5})?(/.*)?$'
    )
    and position('..' in split_part(split_part(p_uri, '://', 2), '/', 1)) = 0
$$;

create function pool_private.mcp_pkce_s256(p_verifier text) returns text
language plpgsql immutable set search_path = '' as $$
begin
  if p_verifier is null or p_verifier !~ '^[A-Za-z0-9._~-]{43,128}$' then
    return null;
  end if;
  return rtrim(
    replace(
      replace(
        replace(
          encode(extensions.digest(convert_to(p_verifier, 'utf8'), 'sha256'), 'base64'),
          E'\n',
          ''
        ),
        '+',
        '-'
      ),
      '/',
      '_'
    ),
    '='
  );
end $$;

create function pool_private.mcp_account_eligible(p_user_id uuid, p_at timestamptz) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_user_id is not null
    and exists (
      select 1
      from auth.users u
      join public.profiles p on p.id = u.id
      where u.id = p_user_id
        and u.email_confirmed_at is not null
        and u.email is not null
        and not u.is_anonymous
        and u.deleted_at is null
        and (u.banned_until is null or u.banned_until <= p_at)
    )
$$;

create function pool_private.mcp_credential_epoch(p_user_id uuid) returns text
language sql stable security definer set search_path = '' as $$
  select encode(
    extensions.digest(convert_to(coalesce(u.encrypted_password, ''), 'utf8'), 'sha256'),
    'hex'
  )
  from auth.users u
  where u.id = p_user_id
$$;

create function pool_private.mcp_require_live_session(
  p_at timestamptz default null,
  p_allow_post_reset boolean default false
)
returns table(actor_id uuid, session_id uuid, session_created_at timestamptz)
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_now timestamptz := coalesce(p_at, clock_timestamp());
  v_session_text text := nullif(auth.jwt()->>'session_id', '');
  v_session_id uuid;
  v_session auth.sessions%rowtype;
  v_refreshed_at timestamptz;
  v_last_activity timestamptz;
  v_reset_at timestamptz;
begin
  if v_session_text is null
    or v_session_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  then
    raise exception 'reauthentication_required' using errcode = 'PT401';
  end if;

  v_session_id := v_session_text::uuid;

  select * into v_session
  from auth.sessions s
  where s.id = v_session_id
    and s.user_id = v_actor;

  if not found then
    raise exception 'reauthentication_required' using errcode = 'PT401';
  end if;

  select s.credentials_reset_at into v_reset_at
  from pool_private.mcp_account_security s
  where s.user_id = v_actor;

  v_refreshed_at := case
    when v_session.refreshed_at is not null
      then (v_session.refreshed_at at time zone 'UTC')
    else null
  end;
  if v_refreshed_at is not null and v_refreshed_at > v_now + interval '5 minutes' then
    v_refreshed_at := null;
  end if;
  v_last_activity := greatest(
    v_session.created_at,
    coalesce(v_session.updated_at, v_session.created_at),
    coalesce(v_refreshed_at, v_session.created_at)
  );

  if (v_session.not_after is not null and v_session.not_after <= v_now)
    or v_session.created_at is null
    or v_session.created_at < v_now - interval '12 hours'
    or v_last_activity < v_now - interval '1 hour'
    or (not coalesce(p_allow_post_reset, false) and v_reset_at is not null and v_session.created_at < v_reset_at)
  then
    raise exception 'reauthentication_required' using errcode = 'PT401';
  end if;

  return query select v_actor, v_session_id, v_session.created_at;
end $$;

create function pool_private.mcp_revoke_on_password_change() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_prelock_now timestamptz;
  v_now timestamptz;
  v_grant_ids uuid[];
begin
  -- Canonical lock order: advisory account lock -> grants -> tokens -> codes.
  -- Lock every unrevoked grant whose absolute expiry is still in the future
  -- BEFORE evaluating effective_expires_at / child tokens / codes so an
  -- in-flight exchange crossing code expiry must finish first and be revoked.
  perform pg_advisory_xact_lock(hashtextextended('pool_mcp_account:' || new.id::text, 0));
  v_prelock_now := clock_timestamp();

  perform 1
  from pool_private.mcp_agent_grants g
  where g.user_id = new.id
    and g.revoked_at is null
    and g.expires_at > v_prelock_now
  order by g.id asc
  for update;

  -- Capture reset timestamp AFTER acquiring the advisory and grant locks so no
  -- auth request or newly committed token can slip past the cutoff.
  v_now := clock_timestamp();

  insert into pool_private.mcp_account_security (user_id, credentials_reset_at)
  values (new.id, v_now)
  on conflict (user_id) do update
  set credentials_reset_at = greatest(pool_private.mcp_account_security.credentials_reset_at, v_now);

  select array_agg(id order by id)
  into v_grant_ids
  from (
    select g.id
    from pool_private.mcp_agent_grants g
    where g.user_id = new.id
      and g.revoked_at is null
      and g.expires_at > v_now
      and (
        g.effective_expires_at > v_now
        or exists (
          select 1 from pool_private.mcp_access_tokens t
          where t.grant_id = g.id and t.revoked_at is null and t.expires_at > v_now
        )
        or exists (
          select 1 from pool_private.mcp_oauth_codes oc
          where oc.grant_id = g.id and oc.consumed_at is null and oc.expires_at > v_now
        )
      )
    order by g.id asc
    for update
  ) locked;

  if v_grant_ids is not null and cardinality(v_grant_ids) > 0 then
    update pool_private.mcp_agent_grants
    set revoked_at = v_now,
        revoked_reason = 'account_recovery'
    where id = any(v_grant_ids);

    update pool_private.mcp_access_tokens
    set revoked_at = v_now
    where grant_id = any(v_grant_ids) and revoked_at is null;

    update pool_private.mcp_oauth_codes
    set consumed_at = v_now
    where grant_id = any(v_grant_ids) and consumed_at is null;

    insert into pool_private.mcp_audit_events (
      user_id,
      grant_id,
      event_kind,
      outcome,
      detail_code,
      occurred_at
    )
    select new.id, gid, 'grant_revoked', 'revoked', 'account_recovery', v_now
    from unnest(v_grant_ids) as gid;
  end if;

  return new;
end $$;

create trigger mcp_revoke_on_password_change
  after update of encrypted_password on auth.users
  for each row
  when (old.encrypted_password is distinct from new.encrypted_password)
  execute function pool_private.mcp_revoke_on_password_change();

-- Parent-facing authenticated RPCs.

create function pool_private.mcp_consent_context() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_now timestamptz := clock_timestamp();
  v_ctrl pool_private.mcp_runtime_controls%rowtype;
  v_profile_name text;
  v_family jsonb;
  v_circles jsonb;
  v_eligible boolean := false;
  v_reason text := null;
begin
  select * into v_ctrl from pool_private.mcp_runtime_controls where singleton = true;
  select p.display_name into v_profile_name from public.profiles p where p.id = v_actor;

  select jsonb_build_object(
    'family_id', f.id,
    'family_name', f.name,
    'family_period_id', fp.period_id,
    'role', fm.role
  )
  into v_family
  from public.family_members fm
  join public.families f on f.id = fm.family_id
  join pool_private.notification_periods fp
    on fp.scope = 'family'
   and fp.parent_id = fm.family_id
   and fp.member_id = fm.user_id
  where fm.user_id = v_actor
    and fm.removed_at is null
  order by fm.joined_at desc
  limit 1;

  if v_family is not null then
    select coalesce(
      jsonb_agg(
        jsonb_build_object(
          'circle_id', c.id,
          'circle_name', c.name,
          'circle_period_id', cp.period_id
        )
        order by c.name asc, c.id asc
      ),
      '[]'::jsonb
    )
    into v_circles
    from public.circle_families cf
    join public.circles c on c.id = cf.circle_id
    join pool_private.notification_periods cp
      on cp.scope = 'circle'
     and cp.parent_id = cf.circle_id
     and cp.member_id = cf.family_id
    where cf.family_id = (v_family->>'family_id')::uuid
      and cf.removed_at is null;
  else
    v_circles := '[]'::jsonb;
  end if;

  if coalesce(v_ctrl.kill_switch_active, true) or v_ctrl.canonical_resource is null then
    v_eligible := false;
    v_reason := 'kill_switch_active';
  elsif v_profile_name is null then
    v_eligible := false;
    v_reason := 'profile_required';
  elsif v_family is null then
    v_eligible := false;
    v_reason := 'family_required';
  elsif jsonb_array_length(v_circles) = 0 then
    v_eligible := false;
    v_reason := 'circle_required';
  elsif not pool_private.mcp_account_eligible(v_actor, v_now) then
    v_eligible := false;
    v_reason := 'account_ineligible';
  else
    v_eligible := true;
  end if;

  return jsonb_build_object(
    'kill_switch_active', coalesce(v_ctrl.kill_switch_active, true) or v_ctrl.canonical_resource is null,
    'kill_switch_reason', coalesce(v_ctrl.reason, ''),
    'eligible', v_eligible,
    'ineligible_reason', v_reason,
    'profile_name', v_profile_name,
    'family', v_family,
    'circles', coalesce(v_circles, '[]'::jsonb)
  );
end $$;

create function pool_private.mcp_pending_authorization(
  p_request_token text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid;
  v_session_id uuid;
  v_now timestamptz := clock_timestamp();
  v_ctrl pool_private.mcp_runtime_controls%rowtype;
  v_digest text;
  v_reset_at timestamptz;
  v_req record;
begin
  select actor_id, session_id into v_actor, v_session_id
  from pool_private.mcp_require_live_session(v_now, false);

  select * into v_ctrl from pool_private.mcp_runtime_controls where singleton = true;
  if coalesce(v_ctrl.kill_switch_active, true) then
    raise exception 'mcp_kill_switch_active' using errcode = 'PT503';
  end if;

  if p_request_token is null or p_request_token !~ '^[a-f0-9]{64}$' then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  v_digest := encode(extensions.digest(convert_to(p_request_token, 'utf8'), 'sha256'), 'hex');

  select
    r.client_id,
    c.client_name,
    c.revoked_at as client_revoked_at,
    c.redirect_uris as client_redirect_uris,
    r.redirect_uri,
    r.scope,
    r.resource,
    r.state,
    r.created_at,
    r.expires_at,
    r.consumed_at
  into v_req
  from pool_private.mcp_oauth_auth_requests r
  join pool_private.mcp_oauth_clients c on c.client_id = r.client_id
  where r.request_digest = v_digest;

  if not found
    or v_req.client_revoked_at is not null
    or not (v_req.redirect_uri = any(v_req.client_redirect_uris))
    or v_ctrl.canonical_resource is null
    or v_req.resource <> v_ctrl.canonical_resource
  then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  select s.credentials_reset_at into v_reset_at
  from pool_private.mcp_account_security s
  where s.user_id = v_actor;

  if v_req.consumed_at is not null
    or v_req.expires_at <= v_now
    or (v_reset_at is not null and v_req.created_at < v_reset_at)
  then
    raise exception 'authorization_request_expired' using errcode = 'PT410';
  end if;

  return jsonb_build_object(
    'client_id', v_req.client_id,
    'client_name', v_req.client_name,
    'redirect_uri', v_req.redirect_uri,
    'scope', v_req.scope,
    'resource', v_req.resource,
    'state', v_req.state,
    'expires_at', v_req.expires_at
  );
end $$;

create function pool_private.mcp_deny_authorization(
  p_request_token text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid;
  v_session_id uuid;
  v_now timestamptz;
  v_digest text;
  v_req pool_private.mcp_oauth_auth_requests%rowtype;
  v_client pool_private.mcp_oauth_clients%rowtype;
begin
  select actor_id, session_id into v_actor, v_session_id
  from pool_private.mcp_require_live_session(null, false);

  if p_request_token is null or p_request_token !~ '^[a-f0-9]{64}$' then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  v_digest := encode(extensions.digest(convert_to(p_request_token, 'utf8'), 'sha256'), 'hex');

  select * into v_req
  from pool_private.mcp_oauth_auth_requests
  where request_digest = v_digest
  for update;

  if not found then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  v_now := clock_timestamp();
  select actor_id, session_id into v_actor, v_session_id
  from pool_private.mcp_require_live_session(v_now, false);

  select * into v_client
  from pool_private.mcp_oauth_clients
  where client_id = v_req.client_id;

  if not found or v_client.revoked_at is not null then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  if v_req.consumed_at is not null or v_req.expires_at <= v_now then
    raise exception 'authorization_request_expired' using errcode = 'PT410';
  end if;

  update pool_private.mcp_oauth_auth_requests
  set consumed_at = v_now,
      consumed_by = v_actor,
      consumed_session_id = v_session_id,
      outcome = 'denied'
  where id = v_req.id;

  return jsonb_build_object(
    'denied', true,
    'redirect_uri', v_req.redirect_uri,
    'state', v_req.state
  );
end $$;

create function pool_private.mcp_approve_authorization(
  p_request_token text,
  p_family_period_id uuid,
  p_circle_bindings jsonb,
  p_expires_in_days integer default 7,
  p_adult_confirmed boolean default false
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid;
  v_session_id uuid;
  v_recheck_actor uuid;
  v_recheck_session_id uuid;
  v_now timestamptz := clock_timestamp();
  v_ctrl pool_private.mcp_runtime_controls%rowtype;
  v_req_digest text;
  v_req pool_private.mcp_oauth_auth_requests%rowtype;
  v_client pool_private.mcp_oauth_clients%rowtype;
  v_reset_at timestamptz;
  v_initial_credential_epoch text;
  v_credential_epoch text;
  v_family_id uuid;
  v_live_family_period uuid;
  v_binding_count integer;
  v_distinct_count integer;
  v_invalid_binding boolean;
  v_circle_ids uuid[];
  v_matched_count integer;
  v_grant_id uuid;
  v_expires_at timestamptz;
  v_code text;
  v_code_digest text;
  v_code_expires_at timestamptz;
  v_circles jsonb;
begin
  select actor_id, session_id into v_actor, v_session_id
  from pool_private.mcp_require_live_session(v_now, false);

  v_initial_credential_epoch := pool_private.mcp_credential_epoch(v_actor);
  if v_initial_credential_epoch is null then
    raise exception 'reauthentication_required' using errcode = 'PT401';
  end if;

  select * into v_ctrl from pool_private.mcp_runtime_controls where singleton = true;
  if coalesce(v_ctrl.kill_switch_active, true) or v_ctrl.canonical_resource is null then
    raise exception 'mcp_kill_switch_active' using errcode = 'PT503';
  end if;

  if coalesce(p_adult_confirmed, false) is not true then
    raise exception 'adult_confirmation_required' using errcode = 'PT400';
  end if;

  if p_request_token is null or p_request_token !~ '^[a-f0-9]{64}$' then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  if p_family_period_id is null
    or p_expires_in_days is null or p_expires_in_days not between 1 and 30
    or not pool_private.mcp_account_eligible(v_actor, v_now)
  then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  if p_circle_bindings is null or jsonb_typeof(p_circle_bindings) <> 'array' then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  v_binding_count := jsonb_array_length(p_circle_bindings);
  if v_binding_count not between 1 and 50 then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  select
    exists (
      select 1
      from jsonb_array_elements(p_circle_bindings) elem
      where jsonb_typeof(elem) <> 'object'
        or jsonb_typeof(elem->'circle_id') <> 'string'
        or jsonb_typeof(elem->'circle_period_id') <> 'string'
        or (elem->>'circle_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or (elem->>'circle_period_id') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    )
  into v_invalid_binding;

  if v_invalid_binding then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  select
    count(distinct (elem->>'circle_id')::uuid),
    array_agg(distinct (elem->>'circle_id')::uuid order by (elem->>'circle_id')::uuid)
  into v_distinct_count, v_circle_ids
  from jsonb_array_elements(p_circle_bindings) elem;

  if v_distinct_count <> v_binding_count then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  -- Canonical lock order:
  -- 1. Advisory account lock (serializes against recovery revocation)
  -- 2. mcp_oauth_auth_requests
  -- 3. families -> circles (sorted)
  -- 4. grant -> token -> code
  perform pg_advisory_xact_lock(hashtextextended('pool_mcp_account:' || v_actor::text, 0));

  v_req_digest := encode(extensions.digest(convert_to(p_request_token, 'utf8'), 'sha256'), 'hex');

  select * into v_req
  from pool_private.mcp_oauth_auth_requests
  where request_digest = v_req_digest
  for update;

  if not found then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  select * into v_client
  from pool_private.mcp_oauth_clients
  where client_id = v_req.client_id;

  if not found
    or v_client.revoked_at is not null
    or not (v_req.redirect_uri = any(v_client.redirect_uris))
  then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  -- First post-advisory/request lock recheck before touching family/circle locks.
  v_now := clock_timestamp();
  select * into v_ctrl from pool_private.mcp_runtime_controls where singleton = true;
  if coalesce(v_ctrl.kill_switch_active, true) or v_ctrl.canonical_resource is null then
    raise exception 'mcp_kill_switch_active' using errcode = 'PT503';
  end if;
  if not pool_private.mcp_valid_resource_uri(v_ctrl.canonical_resource)
    or v_req.resource <> v_ctrl.canonical_resource
  then
    raise exception 'invalid_target' using errcode = 'PT400';
  end if;

  select actor_id, session_id into v_recheck_actor, v_recheck_session_id
  from pool_private.mcp_require_live_session(v_now, false);
  if v_recheck_actor <> v_actor or v_recheck_session_id <> v_session_id then
    raise exception 'reauthentication_required' using errcode = 'PT401';
  end if;
  if not pool_private.mcp_account_eligible(v_actor, v_now) then
    raise exception 'reauthentication_required' using errcode = 'PT401';
  end if;
  v_credential_epoch := pool_private.mcp_credential_epoch(v_actor);
  if v_credential_epoch is null or v_credential_epoch is distinct from v_initial_credential_epoch then
    raise exception 'reauthentication_required' using errcode = 'PT401';
  end if;

  select s.credentials_reset_at into v_reset_at
  from pool_private.mcp_account_security s
  where s.user_id = v_actor;

  if v_req.consumed_at is not null
    or v_req.expires_at <= v_now
    or (v_reset_at is not null and v_req.created_at < v_reset_at)
  then
    raise exception 'authorization_request_expired' using errcode = 'PT410';
  end if;

  select fm.family_id into v_family_id
  from public.family_members fm
  where fm.user_id = v_actor and fm.removed_at is null
  order by fm.joined_at desc
  limit 1;

  if v_family_id is null then
    raise exception 'membership_changed' using errcode = 'PT409';
  end if;

  perform 1 from public.families where id = v_family_id for share;
  perform 1 from public.circles where id = any(v_circle_ids) order by id for share;

  -- Final post-lock revalidation after ALL potentially blocking locks are held.
  v_now := clock_timestamp();
  select * into v_ctrl from pool_private.mcp_runtime_controls where singleton = true;
  if coalesce(v_ctrl.kill_switch_active, true) then
    raise exception 'mcp_kill_switch_active' using errcode = 'PT503';
  end if;
  if not pool_private.mcp_valid_redirect_uri(v_req.redirect_uri)
    or v_ctrl.canonical_resource is null
    or not pool_private.mcp_valid_resource_uri(v_ctrl.canonical_resource)
    or not pool_private.mcp_valid_resource_uri(v_req.resource)
    or v_req.resource <> v_ctrl.canonical_resource
  then
    raise exception 'invalid_target' using errcode = 'PT400';
  end if;

  select actor_id, session_id into v_recheck_actor, v_recheck_session_id
  from pool_private.mcp_require_live_session(v_now, false);
  if v_recheck_actor <> v_actor or v_recheck_session_id <> v_session_id then
    raise exception 'reauthentication_required' using errcode = 'PT401';
  end if;
  if not pool_private.mcp_account_eligible(v_actor, v_now) then
    raise exception 'reauthentication_required' using errcode = 'PT401';
  end if;
  v_credential_epoch := pool_private.mcp_credential_epoch(v_actor);
  if v_credential_epoch is null or v_credential_epoch is distinct from v_initial_credential_epoch then
    raise exception 'reauthentication_required' using errcode = 'PT401';
  end if;

  select s.credentials_reset_at into v_reset_at
  from pool_private.mcp_account_security s
  where s.user_id = v_actor;

  if v_req.consumed_at is not null
    or v_req.expires_at <= v_now
    or (v_reset_at is not null and v_req.created_at < v_reset_at)
  then
    raise exception 'authorization_request_expired' using errcode = 'PT410';
  end if;

  select fp.period_id into v_live_family_period
  from public.family_members fm
  join pool_private.notification_periods fp
    on fp.scope = 'family'
   and fp.parent_id = fm.family_id
   and fp.member_id = fm.user_id
  where fm.family_id = v_family_id
    and fm.user_id = v_actor
    and fm.removed_at is null;

  if v_live_family_period is null or v_live_family_period <> p_family_period_id then
    raise exception 'membership_changed' using errcode = 'PT409';
  end if;

  select count(*)
  into v_matched_count
  from jsonb_array_elements(p_circle_bindings) elem
  join public.circle_families cf
    on cf.circle_id = (elem->>'circle_id')::uuid
   and cf.family_id = v_family_id
   and cf.removed_at is null
  join pool_private.notification_periods cp
    on cp.scope = 'circle'
   and cp.parent_id = cf.circle_id
   and cp.member_id = cf.family_id
   and cp.period_id = (elem->>'circle_period_id')::uuid;

  if v_matched_count <> v_binding_count then
    raise exception 'membership_changed' using errcode = 'PT409';
  end if;

  update pool_private.mcp_oauth_auth_requests
  set consumed_at = v_now,
      consumed_by = v_actor,
      consumed_session_id = v_session_id,
      outcome = 'approved'
  where id = v_req.id;

  v_expires_at := v_now + make_interval(days => p_expires_in_days);
  v_code := encode(extensions.gen_random_bytes(32), 'hex');
  v_code_digest := encode(extensions.digest(convert_to(v_code, 'utf8'), 'sha256'), 'hex');
  v_code_expires_at := least(v_now + interval '5 minutes', v_expires_at);

  insert into pool_private.mcp_agent_grants (
    user_id,
    family_id,
    family_period_id,
    client_id,
    client_name,
    redirect_uri,
    scope,
    resource,
    auth_request_id,
    approved_session_id,
    credential_epoch,
    adult_confirmed_at,
    created_at,
    expires_at,
    effective_expires_at
  )
  values (
    v_actor,
    v_family_id,
    v_live_family_period,
    v_client.client_id,
    v_client.client_name,
    v_req.redirect_uri,
    v_req.scope,
    v_req.resource,
    v_req.id,
    v_session_id,
    v_credential_epoch,
    v_now,
    v_now,
    v_expires_at,
    v_code_expires_at
  )
  returning id into v_grant_id;

  insert into pool_private.mcp_grant_circles (
    grant_id,
    circle_id,
    circle_period_id,
    circle_label
  )
  select
    v_grant_id,
    bound.circle_id,
    bound.circle_period_id,
    'Circle ' || row_number() over (order by bound.circle_id asc)
  from (
    select
      (elem->>'circle_id')::uuid as circle_id,
      (elem->>'circle_period_id')::uuid as circle_period_id
    from jsonb_array_elements(p_circle_bindings) elem
  ) bound
  order by bound.circle_id asc;

  insert into pool_private.mcp_oauth_codes (
    grant_id,
    code_digest,
    client_id,
    redirect_uri,
    code_challenge,
    code_challenge_method,
    resource,
    created_at,
    expires_at
  )
  values (
    v_grant_id,
    v_code_digest,
    v_client.client_id,
    v_req.redirect_uri,
    v_req.code_challenge,
    'S256',
    v_req.resource,
    v_now,
    v_code_expires_at
  );

  insert into pool_private.mcp_audit_events (
    user_id,
    grant_id,
    event_kind,
    outcome,
    circle_count,
    occurred_at
  )
  values (
    v_actor,
    v_grant_id,
    'grant_approved',
    'ok',
    v_binding_count,
    v_now
  );

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'circle_id', gc.circle_id,
        'circle_label', gc.circle_label
      )
      order by gc.circle_id asc
    ),
    '[]'::jsonb
  )
  into v_circles
  from pool_private.mcp_grant_circles gc
  where gc.grant_id = v_grant_id;

  return jsonb_build_object(
    'grant_id', v_grant_id,
    'code', v_code,
    'redirect_uri', v_req.redirect_uri,
    'state', v_req.state,
    'client_name', v_client.client_name,
    'expires_at', v_expires_at,
    'code_expires_at', v_code_expires_at,
    'circles', v_circles
  );
end $$;

create function pool_private.mcp_connections_overview() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_now timestamptz := clock_timestamp();
  v_ctrl pool_private.mcp_runtime_controls%rowtype;
  v_eligible boolean := false;
  v_reason text := null;
  v_connections jsonb;
  v_history_truncated boolean := false;
  v_events jsonb;
begin
  select * into v_ctrl from pool_private.mcp_runtime_controls where singleton = true;

  if coalesce(v_ctrl.kill_switch_active, true) or v_ctrl.canonical_resource is null then
    v_eligible := false;
    v_reason := 'kill_switch_active';
  elsif not pool_private.mcp_account_eligible(v_actor, v_now) then
    v_eligible := false;
    v_reason := 'account_ineligible';
  else
    v_eligible := true;
  end if;

  with classified as (
    select
      g.id as grant_id,
      g.client_id,
      g.client_name,
      g.redirect_uri,
      g.scope,
      g.created_at,
      g.expires_at,
      token_stats.token_expires_at,
      code_stats.code_expires_at,
      g.effective_expires_at,
      g.revoked_at,
      g.revoked_reason,
      g.last_used_at,
      case
        when g.revoked_at is not null then 'revoked'
        when g.expires_at <= v_now or g.effective_expires_at <= v_now then 'expired'
        when not coalesce(token_stats.has_live_token, false)
          and not coalesce(code_stats.has_live_code, false) then 'expired'
        when fp_live.period_id is null then 'reauthorization_required'
        when coalesce(circle_stats.active_count, 0) = 0 then 'reauthorization_required'
        when coalesce(token_stats.has_live_token, false) then 'active'
        else 'pending'
      end as status,
      coalesce(circle_stats.circles, '[]'::jsonb) as circles
    from pool_private.mcp_agent_grants g
    left join lateral (
      select
        bool_or(t.revoked_at is null and t.expires_at > v_now) as has_live_token,
        max(t.expires_at) as token_expires_at
      from pool_private.mcp_access_tokens t
      where t.grant_id = g.id
    ) token_stats on true
    left join lateral (
      select
        bool_or(oc.consumed_at is null and oc.expires_at > v_now) as has_live_code,
        max(oc.expires_at) as code_expires_at
      from pool_private.mcp_oauth_codes oc
      where oc.grant_id = g.id
    ) code_stats on true
    left join (
      select fm.family_id, fm.user_id, fp.period_id
      from public.family_members fm
      join pool_private.notification_periods fp
        on fp.scope = 'family'
       and fp.parent_id = fm.family_id
       and fp.member_id = fm.user_id
      where fm.removed_at is null
    ) fp_live
      on fp_live.family_id = g.family_id
     and fp_live.user_id = g.user_id
     and fp_live.period_id = g.family_period_id
    left join lateral (
      select
        count(*) filter (where cp_live.period_id is not null and fp_live.period_id is not null) as active_count,
        jsonb_agg(
          jsonb_build_object(
            'circle_id', gc.circle_id,
            'circle_label', gc.circle_label,
            'circle_name', case when cp_live.period_id is not null and fp_live.period_id is not null then c.name else null end,
            'active', (cp_live.period_id is not null and fp_live.period_id is not null)
          )
          order by gc.circle_id asc
        ) as circles
      from pool_private.mcp_grant_circles gc
      left join public.circle_families cf
        on cf.circle_id = gc.circle_id
       and cf.family_id = g.family_id
       and cf.removed_at is null
      left join pool_private.notification_periods cp_live
        on cp_live.scope = 'circle'
       and cp_live.parent_id = cf.circle_id
       and cp_live.member_id = cf.family_id
       and cp_live.period_id = gc.circle_period_id
      left join public.circles c
        on c.id = gc.circle_id
      where gc.grant_id = g.id
    ) circle_stats on true
    where g.user_id = v_actor
  ),
  live_connections as (
    select 0 as sort_bucket, c.*
    from classified c
    where c.status in ('active', 'pending', 'reauthorization_required')
  ),
  history_probe as (
    select 1 as sort_bucket, c.*
    from classified c
    where c.status in ('expired', 'revoked')
    order by c.created_at desc, c.grant_id desc
    limit 51
  ),
  history_sliced as (
    select *
    from history_probe
    order by created_at desc, grant_id desc
    limit 50
  ),
  combined as (
    select * from live_connections
    union all
    select * from history_sliced
  )
  select
    (select count(*) > 50 from history_probe),
    coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'grant_id', row_item.grant_id,
            'client_id', row_item.client_id,
            'client_name', row_item.client_name,
            'redirect_uri', row_item.redirect_uri,
            'scope', row_item.scope,
            'created_at', row_item.created_at,
            'expires_at', row_item.expires_at,
            'token_expires_at', row_item.token_expires_at,
            'code_expires_at', row_item.code_expires_at,
            'effective_expires_at', row_item.effective_expires_at,
            'revoked_at', row_item.revoked_at,
            'revoked_reason', row_item.revoked_reason,
            'last_used_at', row_item.last_used_at,
            'status', row_item.status,
            'circles', row_item.circles
          )
          order by row_item.sort_bucket asc, row_item.created_at desc, row_item.grant_id desc
        )
        from combined row_item
      ),
      '[]'::jsonb
    )
  into v_history_truncated, v_connections;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', e.id,
        'grant_id', e.grant_id,
        'event_kind', e.event_kind,
        'outcome', e.outcome,
        'detail_code', e.detail_code,
        'circle_count', e.circle_count,
        'result_count', e.result_count,
        'window_days', e.window_days,
        'occurred_at', e.occurred_at
      )
      order by e.occurred_at desc, e.id desc
    ),
    '[]'::jsonb
  )
  into v_events
  from (
    select *
    from pool_private.mcp_audit_events
    where user_id = v_actor
    order by occurred_at desc, id desc
    limit 25
  ) e;

  return jsonb_build_object(
    'kill_switch_active', coalesce(v_ctrl.kill_switch_active, true) or v_ctrl.canonical_resource is null,
    'kill_switch_reason', coalesce(v_ctrl.reason, ''),
    'eligible', v_eligible,
    'ineligible_reason', v_reason,
    'connections', coalesce(v_connections, '[]'::jsonb),
    'history_truncated', coalesce(v_history_truncated, false),
    'audit_events', coalesce(v_events, '[]'::jsonb)
  );
end $$;

create function pool_private.mcp_revoke_connection(
  p_grant_id uuid,
  p_reason text default 'user_revoked'
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid;
  v_session_id uuid;
  v_now timestamptz;
  v_grant pool_private.mcp_agent_grants%rowtype;
begin
  select actor_id, session_id into v_actor, v_session_id
  from pool_private.mcp_require_live_session(null, false);

  if p_grant_id is null or coalesce(p_reason, 'user_revoked') <> 'user_revoked' then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  -- Canonical lock order: advisory account lock -> grant -> tokens -> codes.
  perform pg_advisory_xact_lock(hashtextextended('pool_mcp_account:' || v_actor::text, 0));

  select * into v_grant
  from pool_private.mcp_agent_grants
  where id = p_grant_id and user_id = v_actor
  for update;

  if not found then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  v_now := clock_timestamp();
  perform 1 from pool_private.mcp_require_live_session(v_now, false);

  if v_grant.revoked_at is null
    and v_grant.expires_at > v_now
    and (
      v_grant.effective_expires_at > v_now
      or exists (
        select 1 from pool_private.mcp_access_tokens t
        where t.grant_id = v_grant.id and t.revoked_at is null and t.expires_at > v_now
      )
      or exists (
        select 1 from pool_private.mcp_oauth_codes oc
        where oc.grant_id = v_grant.id and oc.consumed_at is null and oc.expires_at > v_now
      )
    )
  then
    update pool_private.mcp_agent_grants
    set revoked_at = v_now,
        revoked_reason = 'user_revoked'
    where id = v_grant.id;

    update pool_private.mcp_access_tokens
    set revoked_at = v_now
    where grant_id = v_grant.id and revoked_at is null;

    update pool_private.mcp_oauth_codes
    set consumed_at = v_now
    where grant_id = v_grant.id and consumed_at is null;

    insert into pool_private.mcp_audit_events (
      user_id,
      grant_id,
      event_kind,
      outcome,
      detail_code,
      occurred_at
    )
    values (
      v_actor,
      v_grant.id,
      'grant_revoked',
      'revoked',
      'user_revoked',
      v_now
    );
  end if;

  return jsonb_build_object(
    'grant_id', v_grant.id,
    'revoked', true,
    'revoked_at', coalesce(v_grant.revoked_at, v_now)
  );
end $$;

create function pool_private.mcp_revoke_all_connections(
  p_reason text default 'account_recovery'
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid;
  v_session_id uuid;
  v_recheck_actor uuid;
  v_recheck_session_id uuid;
  v_session_created_at timestamptz;
  v_prelock_now timestamptz;
  v_now timestamptz;
  v_reason text := coalesce(p_reason, 'account_recovery');
  v_reset_at timestamptz;
  v_current_epoch text;
  v_grant_ids uuid[];
  v_count integer := 0;
begin
  if v_reason not in ('user_revoked', 'account_recovery') then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  -- Require a live session for ALL client-initiated revocations. Advancing
  -- credentials_reset_at is reserved exclusively for the auth.users password trigger.
  select actor_id, session_id, session_created_at
  into v_actor, v_session_id, v_session_created_at
  from pool_private.mcp_require_live_session(null, v_reason = 'account_recovery');

  -- Canonical lock order: advisory account lock -> grants (ordered) -> tokens -> codes.
  perform pg_advisory_xact_lock(hashtextextended('pool_mcp_account:' || v_actor::text, 0));

  v_prelock_now := clock_timestamp();
  select actor_id, session_id, session_created_at
  into v_recheck_actor, v_recheck_session_id, v_session_created_at
  from pool_private.mcp_require_live_session(v_prelock_now, v_reason = 'account_recovery');
  if v_recheck_actor <> v_actor or v_recheck_session_id <> v_session_id then
    raise exception 'reauthentication_required' using errcode = 'PT401';
  end if;

  -- Lock every unrevoked grant whose absolute expiry is still in the future
  -- BEFORE filtering on effective_expires_at / live tokens / live codes so an
  -- in-flight exchange crossing code expiry is serialized and revoked cleanly.
  perform 1
  from pool_private.mcp_agent_grants g
  where g.user_id = v_actor
    and g.revoked_at is null
    and g.expires_at > v_prelock_now
  order by g.id asc
  for update;

  -- Revalidate session and capture a fresh timestamp AFTER acquiring all grant locks.
  v_now := clock_timestamp();
  select actor_id, session_id, session_created_at
  into v_recheck_actor, v_recheck_session_id, v_session_created_at
  from pool_private.mcp_require_live_session(v_now, v_reason = 'account_recovery');
  if v_recheck_actor <> v_actor or v_recheck_session_id <> v_session_id then
    raise exception 'reauthentication_required' using errcode = 'PT401';
  end if;

  select s.credentials_reset_at into v_reset_at
  from pool_private.mcp_account_security s
  where s.user_id = v_actor;

  if v_reason = 'account_recovery'
    and (v_reset_at is null or v_reset_at < v_now - interval '15 minutes')
  then
    raise exception 'recovery_not_active' using errcode = 'PT409';
  end if;

  v_current_epoch := pool_private.mcp_credential_epoch(v_actor);

  select array_agg(id order by id)
  into v_grant_ids
  from (
    select g.id
    from pool_private.mcp_agent_grants g
    where g.user_id = v_actor
      and g.revoked_at is null
      and g.expires_at > v_now
      and (
        g.effective_expires_at > v_now
        or exists (
          select 1 from pool_private.mcp_access_tokens t
          where t.grant_id = g.id and t.revoked_at is null and t.expires_at > v_now
        )
        or exists (
          select 1 from pool_private.mcp_oauth_codes oc
          where oc.grant_id = g.id and oc.consumed_at is null and oc.expires_at > v_now
        )
      )
      and (
        v_reason = 'user_revoked'
        or (
          v_reset_at is not null
          and v_reset_at >= v_now - interval '15 minutes'
          and (
            v_session_created_at >= v_reset_at
            or g.created_at < v_reset_at
            or g.credential_epoch is distinct from v_current_epoch
          )
        )
      )
    order by g.id
    for update
  ) locked;

  if v_grant_ids is not null and cardinality(v_grant_ids) > 0 then
    v_count := cardinality(v_grant_ids);

    update pool_private.mcp_agent_grants
    set revoked_at = v_now,
        revoked_reason = v_reason
    where id = any(v_grant_ids);

    update pool_private.mcp_access_tokens
    set revoked_at = v_now
    where grant_id = any(v_grant_ids) and revoked_at is null;

    update pool_private.mcp_oauth_codes
    set consumed_at = v_now
    where grant_id = any(v_grant_ids) and consumed_at is null;

    insert into pool_private.mcp_audit_events (
      user_id,
      grant_id,
      event_kind,
      outcome,
      detail_code,
      occurred_at
    )
    select v_actor, gid, 'grant_revoked', 'revoked', v_reason, v_now
    from unnest(v_grant_ids) as gid;
  end if;

  return jsonb_build_object('revoked_count', v_count);
end $$;

-- Dedicated least-privilege MCP runtime RPCs (granted ONLY to pool_mcp_runtime).

create function pool_private.mcp_runtime_status() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'kill_switch_active',
    coalesce(kill_switch_active, true) or canonical_resource is null
  )
  from pool_private.mcp_runtime_controls
  where singleton = true
$$;

create function pool_private.mcp_register_oauth_client(
  p_client_name text,
  p_redirect_uris text[],
  p_token_endpoint_auth_method text default 'none',
  p_grant_types text[] default array['authorization_code']::text[],
  p_response_types text[] default array['code']::text[],
  p_scope text default 'schedule:read'
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_abandon_window constant interval := interval '1 hour';
  v_now timestamptz;
  v_ctrl pool_private.mcp_runtime_controls%rowtype;
  v_clean_name text;
  v_uris text[];
  v_scope text := coalesce(nullif(p_scope, ''), 'schedule:read');
  v_auth_method text := coalesce(nullif(p_token_endpoint_auth_method, ''), 'none');
  v_grant_types text[] := coalesce(p_grant_types, array['authorization_code']::text[]);
  v_response_types text[] := coalesce(p_response_types, array['code']::text[]);
  v_unreferenced_count integer;
  v_reclaim_limit integer;
  v_reclaim_ids text[];
  v_next_reclaim_at timestamptz;
  v_retry_after_seconds integer;
  v_client_id text;
begin
  select * into v_ctrl from pool_private.mcp_runtime_controls where singleton = true;
  if coalesce(v_ctrl.kill_switch_active, true) or v_ctrl.canonical_resource is null then
    return jsonb_build_object('ok', false, 'error', 'kill_switch_active');
  end if;

  if p_redirect_uris is null or cardinality(p_redirect_uris) not between 1 and 10 then
    return jsonb_build_object('ok', false, 'error', 'invalid_redirect_uri');
  end if;

  if exists (
    select 1
    from unnest(p_redirect_uris) as u
    where u is null or not pool_private.mcp_valid_redirect_uri(u)
  ) then
    return jsonb_build_object('ok', false, 'error', 'invalid_redirect_uri');
  end if;

  select array_agg(dedup.u order by dedup.first_ord)
  into v_uris
  from (
    select u, min(ord) as first_ord
    from unnest(p_redirect_uris) with ordinality as t(u, ord)
    group by u
  ) dedup;

  if v_auth_method <> 'none'
    or v_grant_types <> array['authorization_code']::text[]
    or v_response_types <> array['code']::text[]
    or v_scope <> 'schedule:read'
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_client_metadata');
  end if;

  perform pg_advisory_xact_lock(hashtextextended('pool_mcp_quota:clients', 0));
  v_now := clock_timestamp();

  select * into v_ctrl from pool_private.mcp_runtime_controls where singleton = true;
  if coalesce(v_ctrl.kill_switch_active, true) or v_ctrl.canonical_resource is null then
    return jsonb_build_object('ok', false, 'error', 'kill_switch_active');
  end if;

  select count(*)::integer
  into v_unreferenced_count
  from pool_private.mcp_oauth_clients c
  where not exists (
    select 1 from pool_private.mcp_agent_grants g where g.client_id = c.client_id
  );

  if v_unreferenced_count >= v_ctrl.max_unreferenced_clients then
    v_reclaim_limit := least(greatest((v_unreferenced_count - v_ctrl.max_unreferenced_clients) + 1, 16), 64);

    select array_agg(client_id order by client_id)
    into v_reclaim_ids
    from (
      select c.client_id
      from pool_private.mcp_oauth_clients c
      where greatest(c.created_at, coalesce(c.last_used_at, c.created_at)) <= v_now - v_abandon_window
        and not exists (
          select 1 from pool_private.mcp_agent_grants g where g.client_id = c.client_id
        )
        and not exists (
          select 1 from pool_private.mcp_oauth_auth_requests r
          where r.client_id = c.client_id
            and r.consumed_at is null
            and r.expires_at > v_now
        )
      order by greatest(c.created_at, coalesce(c.last_used_at, c.created_at)) asc, c.client_id asc
      limit v_reclaim_limit
      for update skip locked
    ) abandoned;

    if v_reclaim_ids is not null and cardinality(v_reclaim_ids) > 0 then
      delete from pool_private.mcp_oauth_clients c
      where c.client_id = any(v_reclaim_ids)
        and not exists (
          select 1 from pool_private.mcp_agent_grants g where g.client_id = c.client_id
        )
        and not exists (
          select 1 from pool_private.mcp_oauth_auth_requests r
          where r.client_id = c.client_id
            and r.consumed_at is null
            and r.expires_at > v_now
        );

      select count(*)::integer
      into v_unreferenced_count
      from pool_private.mcp_oauth_clients c
      where not exists (
        select 1 from pool_private.mcp_agent_grants g where g.client_id = c.client_id
      );
    end if;
  end if;

  if v_unreferenced_count >= v_ctrl.max_unreferenced_clients then
    select min(
      greatest(
        greatest(c.created_at, coalesce(c.last_used_at, c.created_at)) + v_abandon_window,
        coalesce(
          (
            select max(r.expires_at)
            from pool_private.mcp_oauth_auth_requests r
            where r.client_id = c.client_id
              and r.consumed_at is null
              and r.expires_at > v_now
          ),
          '-infinity'::timestamptz
        )
      )
    )
    into v_next_reclaim_at
    from pool_private.mcp_oauth_clients c
    where not exists (
      select 1 from pool_private.mcp_agent_grants g where g.client_id = c.client_id
    );

    v_retry_after_seconds := case
      when v_next_reclaim_at is null then 3600
      else greatest(1, least(3600, ceil(extract(epoch from (v_next_reclaim_at - v_now)))::integer))
    end;

    return jsonb_build_object(
      'ok', false,
      'error', 'capacity_exceeded',
      'retry_after_seconds', v_retry_after_seconds
    );
  end if;

  v_clean_name := left(
    btrim(regexp_replace(coalesce(p_client_name, ''), '[[:cntrl:]]+', ' ', 'g')),
    80
  );
  if v_clean_name = '' then
    v_clean_name := 'Connected MCP client';
  end if;

  v_client_id := 'pool-mcp-' || encode(extensions.gen_random_bytes(16), 'hex');

  insert into pool_private.mcp_oauth_clients (
    client_id,
    client_name,
    redirect_uris,
    token_endpoint_auth_method,
    grant_types,
    response_types,
    scope,
    created_at
  )
  values (
    v_client_id,
    v_clean_name,
    v_uris,
    'none',
    array['authorization_code']::text[],
    array['code']::text[],
    'schedule:read',
    v_now
  );

  return jsonb_build_object(
    'ok', true,
    'client_id', v_client_id,
    'client_name', v_clean_name,
    'redirect_uris', to_jsonb(v_uris),
    'token_endpoint_auth_method', 'none',
    'grant_types', jsonb_build_array('authorization_code'),
    'response_types', jsonb_build_array('code'),
    'scope', 'schedule:read'
  );
end $$;

create function pool_private.mcp_create_auth_request(
  p_client_id text,
  p_redirect_uri text,
  p_code_challenge text,
  p_code_challenge_method text,
  p_scope text,
  p_resource text,
  p_state text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz;
  v_ctrl pool_private.mcp_runtime_controls%rowtype;
  v_client pool_private.mcp_oauth_clients%rowtype;
  v_client_id text := coalesce(p_client_id, '');
  v_redirect_uri text := coalesce(p_redirect_uri, '');
  v_challenge text := coalesce(p_code_challenge, '');
  v_scope text := coalesce(nullif(p_scope, ''), 'schedule:read');
  v_resource text := coalesce(p_resource, '');
  v_state text := nullif(p_state, '');
  v_pending_count integer;
  v_total_count integer;
  v_pending_cap_hit boolean;
  v_total_cap_hit boolean;
  v_reclaim_req_ids uuid[];
  v_next_pending_expire_at timestamptz;
  v_next_total_expire_at timestamptz;
  v_next_expire_at timestamptz;
  v_retry_after_seconds integer;
  v_req_token text;
  v_req_digest text;
  v_expires_at timestamptz;
begin
  select * into v_ctrl from pool_private.mcp_runtime_controls where singleton = true;
  if coalesce(v_ctrl.kill_switch_active, true) then
    return jsonb_build_object('ok', false, 'error', 'kill_switch_active');
  end if;

  if v_ctrl.canonical_resource is null
    or not pool_private.mcp_valid_resource_uri(v_ctrl.canonical_resource)
    or not pool_private.mcp_valid_resource_uri(v_resource)
    or v_resource <> v_ctrl.canonical_resource
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_target');
  end if;

  select * into v_client
  from pool_private.mcp_oauth_clients
  where client_id = v_client_id
    and revoked_at is null;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'invalid_client');
  end if;

  if not pool_private.mcp_valid_redirect_uri(v_redirect_uri)
    or not (v_redirect_uri = any(v_client.redirect_uris))
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_redirect_uri');
  end if;

  if coalesce(p_code_challenge_method, '') <> 'S256'
    or v_challenge !~ '^[A-Za-z0-9_-]{43,128}$'
    or (p_state is not null and length(p_state) > 512)
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  if v_scope <> 'schedule:read' then
    return jsonb_build_object('ok', false, 'error', 'invalid_scope');
  end if;

  perform pg_advisory_xact_lock(hashtextextended('pool_mcp_quota:auth_requests', 0));

  -- Lock the OAuth client row with FOR KEY SHARE after the quota advisory lock
  -- (deadlock-free: reclamation/pruning use FOR UPDATE SKIP LOCKED and never
  -- acquire pool_mcp_quota:auth_requests) and hold through INSERT so concurrent
  -- reclamation/pruning cannot delete the client mid-flight.
  select * into v_client
  from pool_private.mcp_oauth_clients
  where client_id = v_client_id
    and revoked_at is null
  for key share;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'invalid_client');
  end if;

  if not pool_private.mcp_valid_redirect_uri(v_redirect_uri)
    or not (v_redirect_uri = any(v_client.redirect_uris))
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_redirect_uri');
  end if;

  v_now := clock_timestamp();

  select * into v_ctrl from pool_private.mcp_runtime_controls where singleton = true;
  if coalesce(v_ctrl.kill_switch_active, true) then
    return jsonb_build_object('ok', false, 'error', 'kill_switch_active');
  end if;
  if v_ctrl.canonical_resource is null
    or not pool_private.mcp_valid_resource_uri(v_ctrl.canonical_resource)
    or v_resource <> v_ctrl.canonical_resource
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_target');
  end if;

  select
    count(*) filter (where consumed_at is null and expires_at > v_now)::integer,
    count(*)::integer
  into v_pending_count, v_total_count
  from pool_private.mcp_oauth_auth_requests;

  if v_total_count >= v_ctrl.max_pending_auth_requests * 20 then
    select array_agg(id order by id)
    into v_reclaim_req_ids
    from (
      select r.id
      from pool_private.mcp_oauth_auth_requests r
      where r.expires_at <= v_now
      order by r.expires_at asc, r.id asc
      limit 64
      for update skip locked
    ) expired_reqs;

    if v_reclaim_req_ids is not null and cardinality(v_reclaim_req_ids) > 0 then
      delete from pool_private.mcp_oauth_auth_requests
      where id = any(v_reclaim_req_ids)
        and expires_at <= v_now;

      select
        count(*) filter (where consumed_at is null and expires_at > v_now)::integer,
        count(*)::integer
      into v_pending_count, v_total_count
      from pool_private.mcp_oauth_auth_requests;
    end if;
  end if;

  v_pending_cap_hit := v_pending_count >= v_ctrl.max_pending_auth_requests;
  v_total_cap_hit := v_total_count >= v_ctrl.max_pending_auth_requests * 20;

  if v_pending_cap_hit or v_total_cap_hit then
    if v_pending_cap_hit then
      select min(expires_at)
      into v_next_pending_expire_at
      from pool_private.mcp_oauth_auth_requests
      where consumed_at is null and expires_at > v_now;
    end if;

    if v_total_cap_hit then
      select min(expires_at)
      into v_next_total_expire_at
      from pool_private.mcp_oauth_auth_requests;
    end if;

    if v_pending_cap_hit and v_total_cap_hit then
      v_next_expire_at := greatest(v_next_pending_expire_at, v_next_total_expire_at);
    elsif v_pending_cap_hit then
      v_next_expire_at := v_next_pending_expire_at;
    else
      v_next_expire_at := v_next_total_expire_at;
    end if;

    v_retry_after_seconds := case
      when v_next_expire_at is null then 600
      else greatest(1, least(600, ceil(extract(epoch from (v_next_expire_at - v_now)))::integer))
    end;

    return jsonb_build_object(
      'ok', false,
      'error', 'capacity_exceeded',
      'retry_after_seconds', v_retry_after_seconds
    );
  end if;

  v_req_token := encode(extensions.gen_random_bytes(32), 'hex');
  v_req_digest := encode(extensions.digest(convert_to(v_req_token, 'utf8'), 'sha256'), 'hex');
  v_expires_at := v_now + interval '10 minutes';

  insert into pool_private.mcp_oauth_auth_requests (
    request_digest,
    client_id,
    redirect_uri,
    code_challenge,
    code_challenge_method,
    scope,
    resource,
    state,
    created_at,
    expires_at
  )
  values (
    v_req_digest,
    v_client.client_id,
    v_redirect_uri,
    v_challenge,
    'S256',
    v_scope,
    v_resource,
    v_state,
    v_now,
    v_expires_at
  );

  update pool_private.mcp_oauth_clients
  set last_used_at = v_now
  where client_id = v_client.client_id;

  return jsonb_build_object(
    'ok', true,
    'request_id', v_req_token,
    'client_id', v_client.client_id,
    'client_name', v_client.client_name,
    'redirect_uri', v_redirect_uri,
    'resource', v_resource,
    'state', v_state,
    'scope', v_scope,
    'expires_at', v_expires_at
  );
end $$;

create function pool_private.mcp_oauth_exchange_code(
  p_code_digest text,
  p_client_id text,
  p_redirect_uri text,
  p_code_verifier text,
  p_resource text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz;
  v_ctrl pool_private.mcp_runtime_controls%rowtype;
  v_grant_id uuid;
  v_grant pool_private.mcp_agent_grants%rowtype;
  v_code pool_private.mcp_oauth_codes%rowtype;
  v_client pool_private.mcp_oauth_clients%rowtype;
  v_computed_challenge text;
  v_token text;
  v_token_digest text;
  v_token_last4 text;
  v_token_expires_at timestamptz;
  v_resource text := coalesce(p_resource, '');
  v_live_circles integer;
begin
  select * into v_ctrl from pool_private.mcp_runtime_controls where singleton = true;
  if coalesce(v_ctrl.kill_switch_active, true) then
    return jsonb_build_object('ok', false, 'error', 'kill_switch_active');
  end if;

  if p_code_digest is null or p_code_digest !~ '^[a-f0-9]{64}$'
    or p_client_id is null or p_client_id = '' or p_client_id <> btrim(p_client_id)
    or p_redirect_uri is null or p_redirect_uri = '' or p_redirect_uri <> btrim(p_redirect_uri)
    or not pool_private.mcp_valid_redirect_uri(p_redirect_uri)
    or p_code_verifier is null
    or v_ctrl.canonical_resource is null
    or not pool_private.mcp_valid_resource_uri(v_ctrl.canonical_resource)
    or v_resource <> btrim(v_resource)
    or not pool_private.mcp_valid_resource_uri(v_resource)
    or v_resource <> v_ctrl.canonical_resource
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_grant');
  end if;

  -- Non-locking lookup of parent grant ID, then lock parent grant BEFORE child code.
  select c.grant_id into v_grant_id
  from pool_private.mcp_oauth_codes c
  where c.code_digest = p_code_digest;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'invalid_grant');
  end if;

  select * into v_grant
  from pool_private.mcp_agent_grants
  where id = v_grant_id
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'invalid_grant');
  end if;

  select * into v_code
  from pool_private.mcp_oauth_codes
  where code_digest = p_code_digest
    and grant_id = v_grant.id
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'invalid_grant');
  end if;

  -- Capture authorization time and re-read runtime controls AFTER acquiring locks.
  v_now := clock_timestamp();
  select * into v_ctrl from pool_private.mcp_runtime_controls where singleton = true;
  if coalesce(v_ctrl.kill_switch_active, true) then
    return jsonb_build_object('ok', false, 'error', 'kill_switch_active');
  end if;

  if v_code.consumed_at is not null then
    -- Authorization code replay revokes the entire parent grant immediately.
    if v_grant.revoked_at is null
    and v_grant.expires_at > v_now
    and (
      v_grant.effective_expires_at > v_now
      or exists (
        select 1 from pool_private.mcp_access_tokens t
        where t.grant_id = v_grant.id and t.revoked_at is null and t.expires_at > v_now
      )
      or exists (
        select 1 from pool_private.mcp_oauth_codes oc
        where oc.grant_id = v_grant.id and oc.consumed_at is null and oc.expires_at > v_now
      )
    )
  then
      update pool_private.mcp_agent_grants
      set revoked_at = v_now,
          revoked_reason = 'code_replay'
      where id = v_grant.id;

      update pool_private.mcp_access_tokens
      set revoked_at = v_now
      where grant_id = v_grant.id and revoked_at is null;

      insert into pool_private.mcp_audit_events (
        user_id,
        grant_id,
        event_kind,
        outcome,
        detail_code,
        occurred_at
      )
      values (
        v_grant.user_id,
        v_grant.id,
        'code_replay_revoked',
        'revoked',
        'code_replay',
        v_now
      );
    end if;
    return jsonb_build_object('ok', false, 'error', 'invalid_grant');
  end if;

  if v_ctrl.canonical_resource is null
    or not pool_private.mcp_valid_resource_uri(v_ctrl.canonical_resource)
    or v_resource <> v_ctrl.canonical_resource
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_grant');
  end if;

  select * into v_client
  from pool_private.mcp_oauth_clients
  where client_id = p_client_id
    and revoked_at is null;

  if not found or not (p_redirect_uri = any(v_client.redirect_uris)) then
    return jsonb_build_object('ok', false, 'error', 'invalid_grant');
  end if;

  v_computed_challenge := pool_private.mcp_pkce_s256(p_code_verifier);
  if v_code.expires_at <= v_now
    or v_code.client_id <> p_client_id
    or v_code.redirect_uri <> p_redirect_uri
    or v_code.resource <> v_ctrl.canonical_resource
    or v_grant.resource <> v_ctrl.canonical_resource
    or v_computed_challenge is null
    or v_computed_challenge <> v_code.code_challenge
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_grant');
  end if;

  if v_grant.revoked_at is not null
    or v_grant.expires_at <= v_now
    or pool_private.mcp_credential_epoch(v_grant.user_id) is distinct from v_grant.credential_epoch
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_grant');
  end if;

  if not pool_private.mcp_account_eligible(v_grant.user_id, v_now) then
    return jsonb_build_object('ok', false, 'error', 'invalid_grant');
  end if;

  if not exists (
    select 1
    from public.family_members fm
    join pool_private.notification_periods fp
      on fp.scope = 'family'
     and fp.parent_id = fm.family_id
     and fp.member_id = fm.user_id
    where fm.family_id = v_grant.family_id
      and fm.user_id = v_grant.user_id
      and fm.removed_at is null
      and fp.period_id = v_grant.family_period_id
  ) then
    return jsonb_build_object('ok', false, 'error', 'invalid_grant');
  end if;

  select count(*)
  into v_live_circles
  from pool_private.mcp_grant_circles gc
  join public.circle_families cf
    on cf.circle_id = gc.circle_id
   and cf.family_id = v_grant.family_id
   and cf.removed_at is null
  join pool_private.notification_periods cp
    on cp.scope = 'circle'
   and cp.parent_id = cf.circle_id
   and cp.member_id = cf.family_id
   and cp.period_id = gc.circle_period_id
  where gc.grant_id = v_grant.id;

  if v_live_circles = 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_grant');
  end if;

  update pool_private.mcp_oauth_codes
  set consumed_at = v_now
  where id = v_code.id;

  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  v_token_digest := encode(extensions.digest(convert_to(v_token, 'utf8'), 'sha256'), 'hex');
  v_token_last4 := right(v_token, 4);
  v_token_expires_at := least(v_now + interval '1 hour', v_grant.expires_at);

  update pool_private.mcp_agent_grants
  set effective_expires_at = v_token_expires_at
  where id = v_grant.id;

  insert into pool_private.mcp_access_tokens (
    grant_id,
    token_digest,
    token_last4,
    resource,
    created_at,
    expires_at
  )
  values (
    v_grant.id,
    v_token_digest,
    v_token_last4,
    v_code.resource,
    v_now,
    v_token_expires_at
  );

  insert into pool_private.mcp_audit_events (
    user_id,
    grant_id,
    event_kind,
    outcome,
    circle_count,
    occurred_at
  )
  values (
    v_grant.user_id,
    v_grant.id,
    'token_issued',
    'ok',
    v_live_circles,
    v_now
  );

  return jsonb_build_object(
    'ok', true,
    'access_token', v_token,
    'token_type', 'Bearer',
    'expires_in', greatest(1, floor(extract(epoch from (v_token_expires_at - v_now)))::integer),
    'scope', 'schedule:read'
  );
end $$;

create function pool_private.mcp_validate_token_by_digest(
  p_token_digest text,
  p_expected_resource text
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz;
  v_grant_id uuid;
  v_resource text := coalesce(p_expected_resource, '');
  v_deny_reason text;
begin
  if p_token_digest is null or p_token_digest !~ '^[a-f0-9]{64}$'
    or v_resource <> btrim(v_resource)
    or not pool_private.mcp_valid_resource_uri(v_resource)
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_token');
  end if;

  select t.grant_id into v_grant_id
  from pool_private.mcp_access_tokens t
  where t.token_digest = p_token_digest;

  if v_grant_id is not null then
    perform 1
    from pool_private.mcp_agent_grants
    where id = v_grant_id
    for key share;
  end if;

  -- Capture authorization time AFTER acquiring parent grant lock.
  v_now := clock_timestamp();

  -- Single SQL statement evaluating the full authorization chain on one snapshot.
  with ctrl as (
    select
      coalesce(kill_switch_active, true) as kill_switch_active,
      canonical_resource
    from pool_private.mcp_runtime_controls
    where singleton = true
  ),
  tok as (
    select
      t.id as token_id,
      t.expires_at as token_expires_at,
      t.revoked_at as token_revoked_at,
      t.resource as token_resource,
      g.id as grant_id,
      g.user_id,
      g.family_id,
      g.family_period_id,
      g.resource as grant_resource,
      g.credential_epoch,
      g.expires_at as grant_expires_at,
      g.revoked_at as grant_revoked_at
    from pool_private.mcp_access_tokens t
    join pool_private.mcp_agent_grants g on g.id = t.grant_id
    where t.token_digest = p_token_digest
  ),
  acct as (
    select
      tok.grant_id,
      (
        u.email_confirmed_at is not null
        and u.email is not null
        and not u.is_anonymous
        and u.deleted_at is null
        and (u.banned_until is null or u.banned_until <= v_now)
        and p.id is not null
      ) as eligible,
      (
        encode(extensions.digest(convert_to(coalesce(u.encrypted_password, ''), 'utf8'), 'sha256'), 'hex')
        = tok.credential_epoch
      ) as credential_epoch_ok
    from tok
    left join auth.users u on u.id = tok.user_id
    left join public.profiles p on p.id = tok.user_id
  ),
  family_live as (
    select 1 as ok
    from tok
    join public.family_members fm
      on fm.family_id = tok.family_id
     and fm.user_id = tok.user_id
     and fm.removed_at is null
    join pool_private.notification_periods fp
      on fp.scope = 'family'
     and fp.parent_id = fm.family_id
     and fp.member_id = fm.user_id
     and fp.period_id = tok.family_period_id
  ),
  active_circles as (
    select gc.circle_id
    from tok
    join pool_private.mcp_grant_circles gc on gc.grant_id = tok.grant_id
    join public.circle_families cf
      on cf.circle_id = gc.circle_id
     and cf.family_id = tok.family_id
     and cf.removed_at is null
    join pool_private.notification_periods cp
      on cp.scope = 'circle'
     and cp.parent_id = cf.circle_id
     and cp.member_id = cf.family_id
     and cp.period_id = gc.circle_period_id
  )
  select
    case
      when coalesce((select kill_switch_active from ctrl), true) then 'kill_switch_active'
      when (select canonical_resource from ctrl) is null
        or (select canonical_resource from ctrl) <> v_resource then 'invalid_token'
      when not exists (select 1 from tok) then 'invalid_token'
      when (select grant_revoked_at from tok) is not null then 'grant_revoked'
      when not coalesce((select credential_epoch_ok from acct), false) then 'grant_revoked'
      when (select grant_expires_at from tok) <= v_now then 'grant_expired'
      when (select token_revoked_at from tok) is not null then 'invalid_token'
      when (select token_expires_at from tok) <= v_now then 'invalid_token'
      when (select token_resource from tok) <> (select canonical_resource from ctrl)
        or (select grant_resource from tok) <> (select canonical_resource from ctrl) then 'invalid_token'
      when not coalesce((select eligible from acct), false) then 'account_ineligible'
      when not exists (select 1 from family_live) then 'reauthorization_required'
      when not exists (select 1 from active_circles) then 'reauthorization_required'
      else null
    end
  into v_deny_reason;

  if v_deny_reason is not null then
    return jsonb_build_object('ok', false, 'error', v_deny_reason);
  end if;

  return jsonb_build_object('ok', true);
end $$;

create function pool_private.mcp_schedule_for_token(
  p_token_digest text,
  p_window_start timestamptz default null,
  p_window_days integer default 7,
  p_role text default 'all',
  p_limit integer default 50,
  p_expected_resource text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz;
  v_role text := coalesce(p_role, 'all');
  v_resource text := coalesce(p_expected_resource, '');
  v_days integer;
  v_limit integer;
  v_start timestamptz;
  v_end timestamptz;
  v_grant_id uuid;
  v_token_id uuid;
  v_user_id uuid;
  v_deny_reason text;
  v_client_error text;
  v_circle_count integer;
  v_rides jsonb;
  v_fetched_count integer;
  v_truncated boolean;
  v_result_count integer;
begin
  if p_token_digest is null or p_token_digest !~ '^[a-f0-9]{64}$'
    or v_resource <> btrim(v_resource)
    or not pool_private.mcp_valid_resource_uri(v_resource)
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_token');
  end if;

  if v_role not in ('all', 'driver', 'family')
    or (p_window_start is not null and not isfinite(p_window_start))
    or (p_window_days is not null and p_window_days < 1)
    or (p_limit is not null and p_limit < 1)
  then
    return jsonb_build_object('ok', false, 'error', 'invalid_request');
  end if;

  -- Non-locking lookup of parent grant ID, then lock parent grant FIRST
  -- (FOR NO KEY UPDATE avoids upgrading on non-key last_used_at updates and
  -- serializes cleanly with FOR UPDATE revocations without deadlocks).
  select t.grant_id into v_grant_id
  from pool_private.mcp_access_tokens t
  where t.token_digest = p_token_digest;

  if v_grant_id is not null then
    perform 1
    from pool_private.mcp_agent_grants
    where id = v_grant_id
    for no key update;
  end if;

  -- Capture authorization time and compute schedule window AFTER lock acquisition.
  v_now := clock_timestamp();
  v_days := least(coalesce(p_window_days, 7), 30);
  v_limit := least(coalesce(p_limit, 50), 50);
  v_start := greatest(coalesce(p_window_start, v_now), v_now - interval '5 minutes');
  v_end := least(v_start + make_interval(days => v_days), v_now + interval '30 days');

  -- Single SQL statement evaluating the COMPLETE authorization chain and
  -- planned schedule query under ONE exact PostgreSQL MVCC snapshot.
  -- ride_id stays strictly internal for deterministic ordering only.
  with ctrl as (
    select
      coalesce(kill_switch_active, true) as kill_switch_active,
      canonical_resource
    from pool_private.mcp_runtime_controls
    where singleton = true
  ),
  tok as (
    select
      t.id as token_id,
      t.expires_at as token_expires_at,
      t.revoked_at as token_revoked_at,
      t.resource as token_resource,
      g.id as grant_id,
      g.user_id,
      g.family_id,
      g.family_period_id,
      g.resource as grant_resource,
      g.credential_epoch,
      g.expires_at as grant_expires_at,
      g.revoked_at as grant_revoked_at
    from pool_private.mcp_access_tokens t
    join pool_private.mcp_agent_grants g on g.id = t.grant_id
    where t.token_digest = p_token_digest
  ),
  acct as (
    select
      tok.grant_id,
      (
        u.email_confirmed_at is not null
        and u.email is not null
        and not u.is_anonymous
        and u.deleted_at is null
        and (u.banned_until is null or u.banned_until <= v_now)
        and p.id is not null
      ) as eligible,
      (
        encode(extensions.digest(convert_to(coalesce(u.encrypted_password, ''), 'utf8'), 'sha256'), 'hex')
        = tok.credential_epoch
      ) as credential_epoch_ok
    from tok
    left join auth.users u on u.id = tok.user_id
    left join public.profiles p on p.id = tok.user_id
  ),
  family_live as (
    select 1 as ok
    from tok
    join public.family_members fm
      on fm.family_id = tok.family_id
     and fm.user_id = tok.user_id
     and fm.removed_at is null
    join pool_private.notification_periods fp
      on fp.scope = 'family'
     and fp.parent_id = fm.family_id
     and fp.member_id = fm.user_id
     and fp.period_id = tok.family_period_id
  ),
  active_circles as (
    select
      gc.circle_id,
      gc.circle_label
    from tok
    join pool_private.mcp_grant_circles gc on gc.grant_id = tok.grant_id
    join public.circle_families cf
      on cf.circle_id = gc.circle_id
     and cf.family_id = tok.family_id
     and cf.removed_at is null
    join pool_private.notification_periods cp
      on cp.scope = 'circle'
     and cp.parent_id = cf.circle_id
     and cp.member_id = cf.family_id
     and cp.period_id = gc.circle_period_id
  ),
  auth_decision as (
    select
      case
        when coalesce((select kill_switch_active from ctrl), true) then 'kill_switch_active'
        when (select canonical_resource from ctrl) is null
          or (select canonical_resource from ctrl) <> v_resource then 'invalid_token'
        when not exists (select 1 from tok) then 'invalid_token'
        when (select grant_revoked_at from tok) is not null then 'grant_revoked'
        when not coalesce((select credential_epoch_ok from acct), false) then 'grant_revoked'
        when (select grant_expires_at from tok) <= v_now then 'grant_expired'
        when (select token_revoked_at from tok) is not null then 'token_revoked'
        when (select token_expires_at from tok) <= v_now then 'token_expired'
        when (select token_resource from tok) <> (select canonical_resource from ctrl)
          or (select grant_resource from tok) <> (select canonical_resource from ctrl) then 'invalid_token'
        when not coalesce((select eligible from acct), false) then 'account_ineligible'
        when not exists (select 1 from family_live) then 'reauthorization_required'
        when not exists (select 1 from active_circles) then 'reauthorization_required'
        else null
      end as deny_reason
  ),
  eligible as (
    select
      r.id as ride_id,
      r.starts_at,
      r.ends_at,
      r.timezone,
      r.direction,
      ac.circle_label,
      exists (
        select 1
        from public.ride_families rf
        where rf.ride_id = r.id
          and rf.family_id = tok.family_id
          and rf.status = 'joined'
      ) as is_family,
      exists (
        select 1
        from public.driver_assignments da_self
        join public.driver_proposals dp_self
          on dp_self.id = da_self.proposal_id
         and dp_self.driver_family_id = tok.family_id
        left join public.ride_trips rt_self
          on rt_self.ride_id = r.id
         and rt_self.completed_at is not null
        where da_self.ride_id = r.id
          and da_self.driver_id = tok.user_id
          and (
            da_self.released_at is null
            or (da_self.id = rt_self.assignment_id and da_self.release_reason = 'completed')
            or (r.cancelled_at is not null and da_self.release_reason = 'cancelled')
          )
      ) as is_driver,
      case
        when r.cancelled_at is not null then 'cancelled'
        when exists (
          select 1
          from public.driver_assignments da_any
          left join public.ride_trips rt_any
            on rt_any.ride_id = r.id
           and rt_any.completed_at is not null
          where da_any.ride_id = r.id
            and (
              da_any.released_at is null
              or (da_any.id = rt_any.assignment_id and da_any.release_reason = 'completed')
            )
        ) then 'confirmed'
        else 'needs_driver'
      end as status
    from tok
    cross join auth_decision ad
    join active_circles ac on true
    join public.rides r on r.circle_id = ac.circle_id
    where ad.deny_reason is null
      and r.ends_at > v_start
      and r.starts_at <= v_end
  ),
  filtered as (
    select
      e.ride_id,
      e.starts_at,
      e.ends_at,
      e.timezone,
      e.direction,
      e.circle_label,
      case
        when e.is_driver and e.is_family then 'driver_and_family'
        when e.is_driver then 'driver'
        else 'family'
      end as role,
      e.status
    from eligible e
    where (
      (v_role = 'all' and (e.is_driver or e.is_family))
      or (v_role = 'driver' and e.is_driver)
      or (v_role = 'family' and e.is_family)
    )
    order by e.starts_at asc, e.ride_id asc
    limit v_limit + 1
  ),
  counted as (
    select count(*)::integer as fetched_count from filtered
  ),
  sliced as (
    select * from filtered order by starts_at asc, ride_id asc limit v_limit
  )
  select
    (select token_id from tok),
    (select user_id from tok),
    (select deny_reason from auth_decision),
    (select count(*)::integer from active_circles),
    (select fetched_count from counted),
    coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'starts_at', s.starts_at,
            'ends_at', s.ends_at,
            'timezone', s.timezone,
            'direction', s.direction,
            'circle_label', s.circle_label,
            'role', s.role,
            'status', s.status
          )
          order by s.starts_at asc, s.ride_id asc
        )
        from sliced s
      ),
      '[]'::jsonb
    )
  into v_token_id, v_user_id, v_deny_reason, v_circle_count, v_fetched_count, v_rides;

  if v_deny_reason is not null then
    if v_user_id is not null and v_grant_id is not null and v_deny_reason <> 'kill_switch_active' then
      insert into pool_private.mcp_audit_events (
        user_id,
        grant_id,
        event_kind,
        outcome,
        detail_code,
        occurred_at
      )
      values (
        v_user_id,
        v_grant_id,
        'access_denied',
        'denied',
        v_deny_reason,
        v_now
      );
    end if;

    v_client_error := case
      when v_deny_reason in ('token_revoked', 'token_expired') then 'invalid_token'
      else v_deny_reason
    end;
    return jsonb_build_object('ok', false, 'error', v_client_error);
  end if;

  v_truncated := coalesce(v_fetched_count, 0) > v_limit;
  v_result_count := jsonb_array_length(coalesce(v_rides, '[]'::jsonb));

  -- Canonical lock order: update parent grant BEFORE child token.
  update pool_private.mcp_agent_grants set last_used_at = v_now where id = v_grant_id;
  update pool_private.mcp_access_tokens set last_used_at = v_now where id = v_token_id;

  insert into pool_private.mcp_audit_events (
    user_id,
    grant_id,
    event_kind,
    outcome,
    circle_count,
    result_count,
    window_days,
    occurred_at
  )
  values (
    v_user_id,
    v_grant_id,
    'schedule_read',
    'ok',
    coalesce(v_circle_count, 0),
    v_result_count,
    v_days,
    v_now
  );

  return jsonb_build_object(
    'ok', true,
    'window', jsonb_build_object(
      'start_at', v_start,
      'end_at', v_end,
      'days', v_days
    ),
    'role_filter', v_role,
    'limit', v_limit,
    'rides', coalesce(v_rides, '[]'::jsonb),
    'truncated', v_truncated
  );
end $$;

create function pool_private.mcp_revoke_token_by_digest(
  p_token_digest text,
  p_reason text default 'client_disconnect'
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_reason text := case when p_reason in ('client_disconnect', 'operator_revoked') then p_reason else 'client_disconnect' end;
  v_grant_id uuid;
  v_grant pool_private.mcp_agent_grants%rowtype;
begin
  -- Intentionally ignores kill_switch_active so RFC 7009 disconnects remain
  -- operational during emergencies.
  if p_token_digest is null or p_token_digest !~ '^[a-f0-9]{64}$' then
    return jsonb_build_object('ok', true);
  end if;

  -- Non-locking lookup of parent grant ID, then lock parent grant BEFORE child rows.
  select t.grant_id into v_grant_id
  from pool_private.mcp_access_tokens t
  where t.token_digest = p_token_digest;

  if not found then
    return jsonb_build_object('ok', true);
  end if;

  select * into v_grant
  from pool_private.mcp_agent_grants
  where id = v_grant_id
  for update;

  if not found then
    return jsonb_build_object('ok', true);
  end if;

  v_now := clock_timestamp();

  if v_grant.revoked_at is null
    and v_grant.expires_at > v_now
    and (
      v_grant.effective_expires_at > v_now
      or exists (
        select 1 from pool_private.mcp_access_tokens t
        where t.grant_id = v_grant.id and t.revoked_at is null and t.expires_at > v_now
      )
      or exists (
        select 1 from pool_private.mcp_oauth_codes oc
        where oc.grant_id = v_grant.id and oc.consumed_at is null and oc.expires_at > v_now
      )
    )
  then
    update pool_private.mcp_agent_grants
    set revoked_at = v_now,
        revoked_reason = v_reason
    where id = v_grant.id;

    update pool_private.mcp_access_tokens
    set revoked_at = v_now
    where grant_id = v_grant.id and revoked_at is null;

    update pool_private.mcp_oauth_codes
    set consumed_at = v_now
    where grant_id = v_grant.id and consumed_at is null;

    insert into pool_private.mcp_audit_events (
      user_id,
      grant_id,
      event_kind,
      outcome,
      detail_code,
      occurred_at
    )
    values (
      v_grant.user_id,
      v_grant.id,
      'token_revoked',
      'revoked',
      v_reason,
      v_now
    );
  end if;

  return jsonb_build_object('ok', true);
end $$;

-- Operator kill switch RPC (granted ONLY to service_role).

create function pool_private.set_mcp_kill_switch(
  p_active boolean,
  p_reason text default '',
  p_canonical_resource text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_reason text := left(btrim(coalesce(p_reason, '')), 160);
  v_ctrl pool_private.mcp_runtime_controls%rowtype;
  v_next_resource text;
begin
  if p_active is null then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  select * into v_ctrl
  from pool_private.mcp_runtime_controls
  where singleton = true
  for update;

  if p_canonical_resource is not null then
    if p_canonical_resource <> btrim(p_canonical_resource)
      or not pool_private.mcp_valid_resource_uri(p_canonical_resource)
    then
      raise exception 'invalid_canonical_resource' using errcode = 'PT400';
    end if;
    v_next_resource := p_canonical_resource;
  else
    v_next_resource := v_ctrl.canonical_resource;
  end if;

  if p_active = false and v_next_resource is null then
    raise exception 'canonical_resource_required' using errcode = 'PT400';
  end if;

  update pool_private.mcp_runtime_controls
  set kill_switch_active = p_active,
      reason = case when p_active then v_reason else '' end,
      canonical_resource = v_next_resource,
      updated_at = v_now
  where singleton = true;

  return jsonb_build_object(
    'kill_switch_active', p_active,
    'reason', case when p_active then v_reason else '' end,
    'canonical_resource', v_next_resource,
    'updated_at', v_now
  );
end $$;

-- Internal retention/pruning routine (strictly deadlock-free canonical lock order).
create function pool_private.mcp_prune_expired_records(
  p_now timestamptz default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := coalesce(p_now, clock_timestamp());
  v_grant_ids uuid[];
  v_client_ids text[];
  v_auth_requests_deleted integer := 0;
  v_tokens_deleted integer := 0;
  v_codes_deleted integer := 0;
  v_grants_deleted integer := 0;
  v_audit_events_deleted integer := 0;
  v_clients_deleted integer := 0;
begin
  -- 1. Delete expired auth requests (no FK from mcp_agent_grants, so never locks grants).
  delete from pool_private.mcp_oauth_auth_requests
  where expires_at <= v_now - interval '1 day';
  get diagnostics v_auth_requests_deleted = row_count;

  -- 2. Lock all grants with prunable children or past the 90-day retention cutoff
  -- in deterministic ascending UUID order (matching recovery/bulk-revoke lock order).
  select array_agg(id order by id)
  into v_grant_ids
  from (
    select g.id
    from pool_private.mcp_agent_grants g
    where exists (
      select 1 from pool_private.mcp_oauth_codes oc
      where oc.grant_id = g.id
        and oc.expires_at <= v_now - interval '1 day'
    )
    or exists (
      select 1 from pool_private.mcp_access_tokens t
      where t.grant_id = g.id
        and coalesce(t.revoked_at, t.expires_at) <= v_now - interval '30 days'
    )
    or least(coalesce(g.revoked_at, g.effective_expires_at), g.effective_expires_at) <= v_now - interval '90 days'
    order by g.id
    for update
  ) locked_grants;

  if v_grant_ids is not null and cardinality(v_grant_ids) > 0 then
    delete from pool_private.mcp_access_tokens
    where grant_id = any(v_grant_ids)
      and coalesce(revoked_at, expires_at) <= v_now - interval '30 days';
    get diagnostics v_tokens_deleted = row_count;

    delete from pool_private.mcp_oauth_codes
    where grant_id = any(v_grant_ids)
      and expires_at <= v_now - interval '1 day';
    get diagnostics v_codes_deleted = row_count;

    -- Historical grants, circle bindings (via ON DELETE CASCADE), and audit grant links
    -- (via ON DELETE SET NULL) are retained for 90 days after the earliest terminal event.
    delete from pool_private.mcp_agent_grants g
    where g.id = any(v_grant_ids)
      and least(coalesce(g.revoked_at, g.effective_expires_at), g.effective_expires_at) <= v_now - interval '90 days'
      and not exists (
        select 1 from pool_private.mcp_access_tokens t
        where t.grant_id = g.id
          and t.revoked_at is null
          and t.expires_at > v_now
      )
      and not exists (
        select 1 from pool_private.mcp_oauth_codes oc
        where oc.grant_id = g.id
          and oc.consumed_at is null
          and oc.expires_at > v_now
      );
    get diagnostics v_grants_deleted = row_count;
  end if;

  -- 3. Prune audit events older than 30 days.
  delete from pool_private.mcp_audit_events
  where occurred_at <= v_now - interval '30 days';
  get diagnostics v_audit_events_deleted = row_count;

  -- 4. Prune idle ungranted OAuth clients after 24 hours (SKIP LOCKED avoids deadlocks).
  -- Clients referenced by retained grants remain preserved for the 90-day grant retention window.
  select array_agg(client_id order by client_id)
  into v_client_ids
  from (
    select c.client_id
    from pool_private.mcp_oauth_clients c
    where greatest(c.created_at, coalesce(c.last_used_at, c.created_at)) <= v_now - interval '24 hours'
      and not exists (
        select 1 from pool_private.mcp_agent_grants g where g.client_id = c.client_id
      )
      and not exists (
        select 1 from pool_private.mcp_oauth_auth_requests r
        where r.client_id = c.client_id
          and r.consumed_at is null
          and r.expires_at > v_now
      )
    order by c.client_id
    for update skip locked
  ) locked_clients;

  if v_client_ids is not null and cardinality(v_client_ids) > 0 then
    delete from pool_private.mcp_oauth_clients c
    where c.client_id = any(v_client_ids)
      and not exists (
        select 1 from pool_private.mcp_agent_grants g where g.client_id = c.client_id
      )
      and not exists (
        select 1 from pool_private.mcp_oauth_auth_requests r
        where r.client_id = c.client_id
          and r.consumed_at is null
          and r.expires_at > v_now
      );
    get diagnostics v_clients_deleted = row_count;
  end if;

  return jsonb_build_object(
    'auth_requests_deleted', v_auth_requests_deleted,
    'tokens_deleted', v_tokens_deleted,
    'codes_deleted', v_codes_deleted,
    'grants_deleted', v_grants_deleted,
    'audit_events_deleted', v_audit_events_deleted,
    'clients_deleted', v_clients_deleted
  );
end $$;

-- Public security-invoker wrappers.

create function public.mcp_consent_context() returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.mcp_consent_context()
$$;

create function public.mcp_pending_authorization(
  p_request_token text
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.mcp_pending_authorization(p_request_token)
$$;

create function public.mcp_deny_authorization(
  p_request_token text
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.mcp_deny_authorization(p_request_token)
$$;

create function public.mcp_approve_authorization(
  p_request_token text,
  p_family_period_id uuid,
  p_circle_bindings jsonb,
  p_expires_in_days integer default 7,
  p_adult_confirmed boolean default false
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.mcp_approve_authorization(
    p_request_token,
    p_family_period_id,
    p_circle_bindings,
    p_expires_in_days,
    p_adult_confirmed
  )
$$;

create function public.mcp_connections_overview() returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.mcp_connections_overview()
$$;

create function public.mcp_revoke_connection(
  p_grant_id uuid,
  p_reason text default 'user_revoked'
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.mcp_revoke_connection(p_grant_id, p_reason)
$$;

create function public.mcp_revoke_all_connections(
  p_reason text default 'account_recovery'
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.mcp_revoke_all_connections(p_reason)
$$;

create function public.mcp_runtime_status() returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.mcp_runtime_status()
$$;

create function public.mcp_register_oauth_client(
  p_client_name text,
  p_redirect_uris text[],
  p_token_endpoint_auth_method text default 'none',
  p_grant_types text[] default array['authorization_code']::text[],
  p_response_types text[] default array['code']::text[],
  p_scope text default 'schedule:read'
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.mcp_register_oauth_client(
    p_client_name,
    p_redirect_uris,
    p_token_endpoint_auth_method,
    p_grant_types,
    p_response_types,
    p_scope
  )
$$;

create function public.mcp_create_auth_request(
  p_client_id text,
  p_redirect_uri text,
  p_code_challenge text,
  p_code_challenge_method text,
  p_scope text,
  p_resource text,
  p_state text default null
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.mcp_create_auth_request(
    p_client_id,
    p_redirect_uri,
    p_code_challenge,
    p_code_challenge_method,
    p_scope,
    p_resource,
    p_state
  )
$$;

create function public.mcp_oauth_exchange_code(
  p_code_digest text,
  p_client_id text,
  p_redirect_uri text,
  p_code_verifier text,
  p_resource text default null
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.mcp_oauth_exchange_code(
    p_code_digest,
    p_client_id,
    p_redirect_uri,
    p_code_verifier,
    p_resource
  )
$$;

create function public.mcp_validate_token_by_digest(
  p_token_digest text,
  p_expected_resource text
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.mcp_validate_token_by_digest(
    p_token_digest,
    p_expected_resource
  )
$$;

create function public.mcp_schedule_for_token(
  p_token_digest text,
  p_window_start timestamptz default null,
  p_window_days integer default 7,
  p_role text default 'all',
  p_limit integer default 50,
  p_expected_resource text default null
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.mcp_schedule_for_token(
    p_token_digest,
    p_window_start,
    p_window_days,
    p_role,
    p_limit,
    p_expected_resource
  )
$$;

create function public.mcp_revoke_token_by_digest(
  p_token_digest text,
  p_reason text default 'client_disconnect'
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.mcp_revoke_token_by_digest(p_token_digest, p_reason)
$$;

create function public.set_mcp_kill_switch(
  p_active boolean,
  p_reason text default '',
  p_canonical_resource text default null
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.set_mcp_kill_switch(p_active, p_reason, p_canonical_resource)
$$;

-- Least-privilege grants.

grant usage on schema public, pool_private to pool_mcp_runtime;

revoke all on function
  pool_private.mcp_valid_redirect_uri(text),
  pool_private.mcp_valid_resource_uri(text),
  pool_private.mcp_pkce_s256(text),
  pool_private.mcp_account_eligible(uuid, timestamptz),
  pool_private.mcp_credential_epoch(uuid),
  pool_private.mcp_require_live_session(timestamptz, boolean),
  pool_private.mcp_revoke_on_password_change(),
  pool_private.mcp_prune_expired_records(timestamptz),
  pool_private.mcp_consent_context(),
  public.mcp_consent_context(),
  pool_private.mcp_pending_authorization(text),
  public.mcp_pending_authorization(text),
  pool_private.mcp_deny_authorization(text),
  public.mcp_deny_authorization(text),
  pool_private.mcp_approve_authorization(text, uuid, jsonb, integer, boolean),
  public.mcp_approve_authorization(text, uuid, jsonb, integer, boolean),
  pool_private.mcp_connections_overview(),
  public.mcp_connections_overview(),
  pool_private.mcp_revoke_connection(uuid, text),
  public.mcp_revoke_connection(uuid, text),
  pool_private.mcp_revoke_all_connections(text),
  public.mcp_revoke_all_connections(text),
  pool_private.mcp_runtime_status(),
  public.mcp_runtime_status(),
  pool_private.mcp_register_oauth_client(text, text[], text, text[], text[], text),
  public.mcp_register_oauth_client(text, text[], text, text[], text[], text),
  pool_private.mcp_create_auth_request(text, text, text, text, text, text, text),
  public.mcp_create_auth_request(text, text, text, text, text, text, text),
  pool_private.mcp_oauth_exchange_code(text, text, text, text, text),
  public.mcp_oauth_exchange_code(text, text, text, text, text),
  pool_private.mcp_validate_token_by_digest(text, text),
  public.mcp_validate_token_by_digest(text, text),
  pool_private.mcp_schedule_for_token(text, timestamptz, integer, text, integer, text),
  public.mcp_schedule_for_token(text, timestamptz, integer, text, integer, text),
  pool_private.mcp_revoke_token_by_digest(text, text),
  public.mcp_revoke_token_by_digest(text, text),
  pool_private.set_mcp_kill_switch(boolean, text, text),
  public.set_mcp_kill_switch(boolean, text, text)
from public, anon, authenticated, pool_mcp_runtime;

grant execute on function
  pool_private.mcp_consent_context(),
  public.mcp_consent_context(),
  pool_private.mcp_pending_authorization(text),
  public.mcp_pending_authorization(text),
  pool_private.mcp_deny_authorization(text),
  public.mcp_deny_authorization(text),
  pool_private.mcp_approve_authorization(text, uuid, jsonb, integer, boolean),
  public.mcp_approve_authorization(text, uuid, jsonb, integer, boolean),
  pool_private.mcp_connections_overview(),
  public.mcp_connections_overview(),
  pool_private.mcp_revoke_connection(uuid, text),
  public.mcp_revoke_connection(uuid, text),
  pool_private.mcp_revoke_all_connections(text),
  public.mcp_revoke_all_connections(text)
to authenticated;

grant execute on function
  pool_private.mcp_runtime_status(),
  public.mcp_runtime_status(),
  pool_private.mcp_register_oauth_client(text, text[], text, text[], text[], text),
  public.mcp_register_oauth_client(text, text[], text, text[], text[], text),
  pool_private.mcp_create_auth_request(text, text, text, text, text, text, text),
  public.mcp_create_auth_request(text, text, text, text, text, text, text),
  pool_private.mcp_oauth_exchange_code(text, text, text, text, text),
  public.mcp_oauth_exchange_code(text, text, text, text, text),
  pool_private.mcp_validate_token_by_digest(text, text),
  public.mcp_validate_token_by_digest(text, text),
  pool_private.mcp_schedule_for_token(text, timestamptz, integer, text, integer, text),
  public.mcp_schedule_for_token(text, timestamptz, integer, text, integer, text),
  pool_private.mcp_revoke_token_by_digest(text, text),
  public.mcp_revoke_token_by_digest(text, text)
to pool_mcp_runtime;

grant usage on schema pool_private to service_role;

grant execute on function
  pool_private.set_mcp_kill_switch(boolean, text, text),
  public.set_mcp_kill_switch(boolean, text, text)
to service_role;

select cron.schedule('pool-mcp-pruning', '48 4 * * *', $$
  select pool_private.mcp_prune_expired_records();
$$);
