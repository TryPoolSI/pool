-- Push device registration and topic-aware push dispatch ledger.
-- All tables live in pool_private; clients only invoke checked wrappers.

-- Web Push endpoints are fetched server-side by the dispatcher, so only the
-- browser vendors' push services are accepted. Anything else (loopback,
-- private networks, arbitrary hosts, explicit ports or userinfo) is rejected.
create function pool_private.trusted_web_push_endpoint(p_endpoint text) returns boolean
language sql immutable set search_path = '' as $$
  select coalesce(
    length(p_endpoint) <= 2048
    and p_endpoint ~ '^https://(fcm\.googleapis\.com|android\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)/[^[:space:]]*$',
    false
  )
$$;

create table pool_private.push_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  platform text not null check (platform in ('ios', 'web')),
  transport text not null check (transport in ('expo', 'web_push')),
  token_digest bytea not null check (octet_length(token_digest) = 32),
  expo_token text,
  web_endpoint text,
  web_p256dh text,
  web_auth text,
  device_label text not null check (length(btrim(device_label)) between 1 and 80),
  enabled_since timestamptz not null default clock_timestamp(),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  last_delivered_at timestamptz,
  revoked_at timestamptz,
  failure_count integer not null default 0 check (failure_count >= 0),
  unique (user_id, token_digest),
  check ((platform = 'ios' and transport = 'expo') or (platform = 'web' and transport = 'web_push')),
  check (
    (
      transport = 'expo'
      and expo_token ~ '^Expo(?:nent)?PushToken\[[A-Za-z0-9_-]{8,128}\]$'
      and web_endpoint is null
      and web_p256dh is null
      and web_auth is null
    )
    or (
      transport = 'web_push'
      and expo_token is null
      and pool_private.trusted_web_push_endpoint(web_endpoint)
      and length(btrim(web_p256dh)) between 1 and 256
      and length(btrim(web_auth)) between 1 and 256
    )
  )
);

create index push_devices_user_active
  on pool_private.push_devices (user_id, updated_at desc, id desc)
  where revoked_at is null;

create unique index push_devices_token_active
  on pool_private.push_devices (token_digest)
  where revoked_at is null;

create index push_devices_revoked_age
  on pool_private.push_devices (revoked_at)
  where revoked_at is not null;

create table pool_private.push_deliveries (
  device_id uuid not null references pool_private.push_devices(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  dedupe_key text not null check (length(btrim(dedupe_key)) between 1 and 240),
  kind text not null check (kind in ('action', 'update')),
  topic text not null,
  -- A claim is a lease, not a delivery: pending rows become claimable again
  -- once released after a transient failure or once the lease expires (for a
  -- dispatcher that died mid-run). Only confirmed deliveries are permanent.
  status text not null default 'pending' check (status in ('pending', 'delivered')),
  attempts integer not null default 1 check (attempts >= 1),
  claimed_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  primary key (device_id, dedupe_key),
  check ((status = 'delivered') = (delivered_at is not null))
);

create index push_deliveries_age
  on pool_private.push_deliveries (created_at);

create function pool_private.push_device_json(p_row pool_private.push_devices) returns jsonb
language sql immutable set search_path = '' as $$
  select jsonb_build_object(
    'id', p_row.id,
    'platform', p_row.platform,
    'transport', p_row.transport,
    'device_label', p_row.device_label,
    'token_digest', encode(p_row.token_digest, 'hex'),
    'created_at', p_row.created_at,
    'updated_at', p_row.updated_at,
    'last_delivered_at', p_row.last_delivered_at
  )
$$;

create function pool_private.register_push_device(
  p_platform text,
  p_transport text,
  p_device_label text,
  p_expo_token text default null,
  p_web_endpoint text default null,
  p_web_p256dh text default null,
  p_web_auth text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_now timestamptz := clock_timestamp();
  v_label text := btrim(coalesce(p_device_label, ''));
  v_expo text := nullif(btrim(coalesce(p_expo_token, '')), '');
  v_endpoint text := nullif(btrim(coalesce(p_web_endpoint, '')), '');
  v_p256dh text := nullif(btrim(coalesce(p_web_p256dh, '')), '');
  v_auth text := nullif(btrim(coalesce(p_web_auth, '')), '');
  v_digest bytea;
  v_active_count integer;
  v_already_active boolean;
  v_saved pool_private.push_devices;
begin
  if p_platform is null or p_transport is null or length(v_label) not between 1 and 80 then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  if not ((p_platform = 'ios' and p_transport = 'expo') or (p_platform = 'web' and p_transport = 'web_push')) then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  if p_transport = 'expo' then
    if v_expo is null or v_expo !~ '^Expo(?:nent)?PushToken\[[A-Za-z0-9_-]{8,128}\]$'
      or v_endpoint is not null or v_p256dh is not null or v_auth is not null then
      raise exception 'validation' using errcode = 'PT400';
    end if;
    v_digest := extensions.digest(v_expo, 'sha256');
  else
    if v_expo is not null or v_endpoint is null
      or not pool_private.trusted_web_push_endpoint(v_endpoint)
      or v_p256dh is null or length(v_p256dh) not between 1 and 256
      or v_auth is null or length(v_auth) not between 1 and 256 then
      raise exception 'validation' using errcode = 'PT400';
    end if;
    v_digest := extensions.digest(v_endpoint, 'sha256');
  end if;

  -- Lock in a fixed order (token first, then account) so concurrent
  -- shared-device handoffs serialize without deadlocking or racing the
  -- single-active-owner unique index.
  perform pg_advisory_xact_lock(hashtextextended('push_device_token:' || encode(v_digest, 'hex'), 0));
  perform pg_advisory_xact_lock(hashtextextended('push_devices:' || v_actor::text, 0));

  -- Shared-device isolation: registering a physical token/endpoint revokes any
  -- prior active registration for a different account on that same device.
  update pool_private.push_devices
  set revoked_at = v_now, updated_at = v_now
  where token_digest = v_digest and user_id <> v_actor and revoked_at is null;

  select exists (
    select from pool_private.push_devices
    where user_id = v_actor and token_digest = v_digest and revoked_at is null
  ) into v_already_active;

  if not v_already_active then
    select count(*)::integer into v_active_count
    from pool_private.push_devices
    where user_id = v_actor and revoked_at is null;
    if v_active_count >= 20 then
      raise exception 'push_device_limit' using errcode = 'PT400';
    end if;
  end if;

  insert into pool_private.push_devices (
    user_id, platform, transport, token_digest,
    expo_token, web_endpoint, web_p256dh, web_auth,
    device_label, enabled_since, created_at, updated_at, revoked_at, failure_count
  ) values (
    v_actor, p_platform, p_transport, v_digest,
    v_expo, v_endpoint, v_p256dh, v_auth,
    v_label, v_now, v_now, v_now, null, 0
  )
  on conflict (user_id, token_digest) do update set
    platform = excluded.platform,
    transport = excluded.transport,
    expo_token = excluded.expo_token,
    web_endpoint = excluded.web_endpoint,
    web_p256dh = excluded.web_p256dh,
    web_auth = excluded.web_auth,
    device_label = excluded.device_label,
    enabled_since = case
      when pool_private.push_devices.revoked_at is not null then v_now
      else pool_private.push_devices.enabled_since
    end,
    updated_at = v_now,
    revoked_at = null,
    failure_count = 0
  returning * into v_saved;

  return pool_private.push_device_json(v_saved);
end $$;

create function pool_private.push_devices() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
begin
  return coalesce((
    select jsonb_agg(pool_private.push_device_json(d) order by d.updated_at desc, d.id desc)
    from pool_private.push_devices d
    where d.user_id = v_actor and d.revoked_at is null
  ), '[]'::jsonb);
end $$;

create function pool_private.revoke_push_device(
  p_device_id uuid default null,
  p_token text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_now timestamptz := clock_timestamp();
  v_token text := nullif(btrim(coalesce(p_token, '')), '');
  v_digest bytea := case when v_token is not null then extensions.digest(v_token, 'sha256') end;
  v_revoked integer;
begin
  if p_device_id is null and v_digest is null then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  update pool_private.push_devices
  set revoked_at = v_now, updated_at = v_now
  where user_id = v_actor
    and revoked_at is null
    and (
      (p_device_id is null or id = p_device_id)
      and (v_digest is null or token_digest = v_digest)
    );
  get diagnostics v_revoked = row_count;
  return jsonb_build_object('revoked', v_revoked);
end $$;

create function pool_private.action_duty_topic(p_kind text) returns text
language sql immutable set search_path = '' as $$
  select case p_kind
    when 'review_invitation' then 'account_invitations'
    when 'decide_riders' then 'ride_invitations'
    when 'reply_to_driver_request' then 'driving_requests'
    when 'finish_car_change' then 'driving_requests'
    when 'choose_guardian' then 'receiving_guardian'
    when 'confirm_pickup' then 'trip_steps'
    when 'report_arrival' then 'trip_steps'
    when 'confirm_handoff' then 'trip_steps'
    else 'trip_steps'
  end
$$;

create function pool_private.claim_push_deliveries(p_limit integer default 100) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_result jsonb;
begin
  if p_limit is null or p_limit not between 1 and 200 then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  with active_devices as materialized (
    select d.*
    from pool_private.push_devices d
    where d.revoked_at is null and d.failure_count < 5
      and (d.transport <> 'web_push' or pool_private.trusted_web_push_endpoint(d.web_endpoint))
  ), active_users as materialized (
    select distinct d.user_id,
      pool_private.notification_defaults() || coalesce(pref.settings, '{}'::jsonb) as settings,
      coalesce(pref.read_through, '{}'::jsonb) as read_through
    from active_devices d
    left join pool_private.notification_preferences_store pref on pref.user_id = d.user_id
  ), user_actions as (
    select u.user_id,
      'action' as kind,
      pool_private.action_duty_topic((filtered.on_duties->0->>'kind')) as topic,
      'action:' || c.key || ':' || c.version as dedupe_key,
      0 as kind_rank,
      c.priority::double precision as sort_primary,
      extract(epoch from c.sort_time) as sort_secondary,
      jsonb_set(c.payload, '{responsibilities}', filtered.on_duties) as payload,
      null::timestamptz as occurred_at
    from active_users u
    cross join lateral pool_private.notification_action_cards(u.user_id, v_now, u.settings) c
    cross join lateral (
      select coalesce(jsonb_agg(r), '[]'::jsonb) as on_duties
      from jsonb_array_elements(c.payload->'responsibilities') r
      where r->>'mode' = 'on'
    ) filtered
    where c.on_card and jsonb_array_length(filtered.on_duties) > 0
  ), user_updates as (
    select u.user_id,
      'update' as kind,
      c.topic,
      'update:' || c.key || ':' || c.version as dedupe_key,
      1 as kind_rank,
      -extract(epoch from c.occurred_at) as sort_primary,
      0::double precision as sort_secondary,
      c.payload,
      c.occurred_at
    from active_users u
    cross join lateral pool_private.notification_update_cards(u.user_id, v_now, u.settings, u.read_through) c
    where c.on_card and c.unread
  ), candidates as materialized (
    select d.id as device_id,
      d.user_id,
      d.platform,
      d.transport,
      d.expo_token,
      d.web_endpoint,
      d.web_p256dh,
      d.web_auth,
      item.dedupe_key,
      item.kind,
      item.topic,
      item.payload,
      item.kind_rank,
      item.sort_primary,
      item.sort_secondary
    from active_devices d
    join (
      select * from user_actions
      union all
      select * from user_updates
    ) item on item.user_id = d.user_id
    where (item.occurred_at is null or item.occurred_at >= d.enabled_since)
      and length(item.dedupe_key) <= 240
      and not exists (
        select from pool_private.push_deliveries pd
        where pd.device_id = d.id and pd.dedupe_key = item.dedupe_key
          and (
            pd.status = 'delivered'
            or pd.attempts >= 5
            or pd.claimed_at > v_now - interval '10 minutes'
          )
      )
    order by item.kind_rank, item.sort_primary, item.sort_secondary, item.dedupe_key, d.id
    limit p_limit
  ), inserted as (
    insert into pool_private.push_deliveries (
      device_id, user_id, dedupe_key, kind, topic, status, attempts, claimed_at, created_at
    )
    select distinct on (c.device_id, c.dedupe_key)
      c.device_id, c.user_id, c.dedupe_key, c.kind, c.topic, 'pending', 1, v_now, v_now
    from candidates c
    on conflict (device_id, dedupe_key) do update set
      attempts = pool_private.push_deliveries.attempts + 1,
      claimed_at = v_now
    where pool_private.push_deliveries.status = 'pending'
      and pool_private.push_deliveries.attempts < 5
      and (
        pool_private.push_deliveries.claimed_at is null
        or pool_private.push_deliveries.claimed_at <= v_now - interval '10 minutes'
      )
    returning device_id, dedupe_key
  )
  select coalesce(jsonb_agg(
    jsonb_build_object(
      'device_id', c.device_id,
      'platform', c.platform,
      'transport', c.transport,
      'expo_token', c.expo_token,
      'web_endpoint', c.web_endpoint,
      'web_p256dh', c.web_p256dh,
      'web_auth', c.web_auth,
      'dedupe_key', c.dedupe_key,
      'kind', c.kind,
      'topic', c.topic,
      'payload', c.payload
    )
    order by c.kind_rank, c.sort_primary, c.sort_secondary, c.dedupe_key, c.device_id
  ), '[]'::jsonb)
  into v_result
  from candidates c
  join inserted i on i.device_id = c.device_id and i.dedupe_key = c.dedupe_key;

  return coalesce(v_result, '[]'::jsonb);
end $$;

create function pool_private.record_push_outcome(p_outcomes jsonb) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_item jsonb;
  v_device_id uuid;
  v_status text;
  v_delivered_keys text[];
  v_retry_keys text[];
  v_updated integer := 0;
  v_rows integer;
begin
  if p_outcomes is null or jsonb_typeof(p_outcomes) <> 'array' or jsonb_array_length(p_outcomes) > 200 then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  for v_item in select value from jsonb_array_elements(p_outcomes) loop
    if jsonb_typeof(v_item) <> 'object' then
      raise exception 'validation' using errcode = 'PT400';
    end if;
    begin
      v_device_id := (v_item->>'device_id')::uuid;
    exception when data_exception then
      raise exception 'validation' using errcode = 'PT400';
    end;
    v_status := v_item->>'status';
    if v_device_id is null or v_status not in ('delivered', 'transient_error', 'invalid_token') then
      raise exception 'validation' using errcode = 'PT400';
    end if;
    if coalesce(jsonb_typeof(v_item->'delivered_keys'), 'array') <> 'array'
      or coalesce(jsonb_typeof(v_item->'retry_keys'), 'array') <> 'array' then
      raise exception 'validation' using errcode = 'PT400';
    end if;
    v_delivered_keys := array(select jsonb_array_elements_text(coalesce(v_item->'delivered_keys', '[]'::jsonb)));
    v_retry_keys := array(select jsonb_array_elements_text(coalesce(v_item->'retry_keys', '[]'::jsonb)));

    -- Confirmed sends become permanent; transiently failed claims are released
    -- so the next dispatch can retry them without resending delivered ones.
    update pool_private.push_deliveries
    set status = 'delivered', delivered_at = v_now
    where device_id = v_device_id and status = 'pending' and dedupe_key = any(v_delivered_keys);
    update pool_private.push_deliveries
    set claimed_at = null
    where device_id = v_device_id and status = 'pending' and dedupe_key = any(v_retry_keys);

    update pool_private.push_devices
    set
      last_delivered_at = case when v_status = 'delivered' then v_now else last_delivered_at end,
      failure_count = case
        when v_status = 'delivered' then 0
        when v_status = 'transient_error' then failure_count + 1
        else failure_count
      end,
      revoked_at = case
        when v_status = 'invalid_token' then v_now
        when v_status = 'transient_error' and failure_count + 1 >= 5 then v_now
        else revoked_at
      end,
      updated_at = v_now
    where id = v_device_id and revoked_at is null;
    get diagnostics v_rows = row_count;
    v_updated := v_updated + v_rows;
  end loop;

  return v_updated;
end $$;

create function public.register_push_device(
  p_platform text,
  p_transport text,
  p_device_label text,
  p_expo_token text default null,
  p_web_endpoint text default null,
  p_web_p256dh text default null,
  p_web_auth text default null
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.register_push_device(
    p_platform, p_transport, p_device_label, p_expo_token, p_web_endpoint, p_web_p256dh, p_web_auth
  )
$$;

create function public.push_devices() returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.push_devices()
$$;

create function public.revoke_push_device(
  p_device_id uuid default null,
  p_token text default null
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.revoke_push_device(p_device_id, p_token)
$$;

create function public.claim_push_deliveries(p_limit integer default 100) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.claim_push_deliveries(p_limit)
$$;

create function public.record_push_outcome(p_outcomes jsonb) returns integer
language sql security invoker set search_path = '' as $$
  select pool_private.record_push_outcome(p_outcomes)
$$;

revoke all on pool_private.push_devices, pool_private.push_deliveries from public, anon, authenticated;

revoke all on function
  pool_private.trusted_web_push_endpoint(text),
  pool_private.push_device_json(pool_private.push_devices),
  pool_private.action_duty_topic(text),
  pool_private.register_push_device(text, text, text, text, text, text, text),
  pool_private.push_devices(),
  pool_private.revoke_push_device(uuid, text),
  pool_private.claim_push_deliveries(integer),
  pool_private.record_push_outcome(jsonb),
  public.register_push_device(text, text, text, text, text, text, text),
  public.push_devices(),
  public.revoke_push_device(uuid, text),
  public.claim_push_deliveries(integer),
  public.record_push_outcome(jsonb)
from public, anon, authenticated;

grant execute on function
  pool_private.register_push_device(text, text, text, text, text, text, text),
  pool_private.push_devices(),
  pool_private.revoke_push_device(uuid, text),
  public.register_push_device(text, text, text, text, text, text, text),
  public.push_devices(),
  public.revoke_push_device(uuid, text)
to authenticated;

grant usage on schema pool_private to service_role;

grant execute on function
  pool_private.claim_push_deliveries(integer),
  pool_private.record_push_outcome(jsonb),
  public.claim_push_deliveries(integer),
  public.record_push_outcome(jsonb)
to service_role;

select cron.schedule('pool-push-pruning', '44 4 * * *', $$
  delete from pool_private.push_deliveries where created_at <= clock_timestamp() - interval '30 days';
  delete from pool_private.push_devices where revoked_at is not null and revoked_at <= clock_timestamp() - interval '30 days';
$$);
