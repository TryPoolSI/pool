-- Additive one-way outbound calendar sync (.ics feed tokens & coarse ride feed).

create table public.calendar_feed_tokens (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  token_digest text not null unique check (token_digest ~ '^[a-f0-9]{64}$'),
  token_last4 text not null check (token_last4 ~ '^[a-f0-9]{4}$'),
  include_invited boolean not null default false,
  created_at timestamptz not null default now(),
  rotated_at timestamptz not null default now(),
  revoked_at timestamptz null
);

alter table public.calendar_feed_tokens enable row level security;
revoke all on table public.calendar_feed_tokens from public, anon, authenticated;

create function pool_private.calendar_feed_status() returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_row public.calendar_feed_tokens%rowtype;
begin
  if v_actor is null then
    raise exception 'authentication_required' using errcode = 'PT401';
  end if;

  select *
  into v_row
  from public.calendar_feed_tokens
  where user_id = v_actor
    and revoked_at is null;

  return jsonb_build_object(
    'active', found,
    'token_last4', case when found then v_row.token_last4 else null end,
    'include_invited', case when found then v_row.include_invited else false end,
    'rotated_at', case when found then v_row.rotated_at else null end
  );
end $$;

create function public.calendar_feed_status() returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select pool_private.calendar_feed_status()
$$;

create function pool_private.rotate_calendar_feed_token(
  p_include_invited boolean default null
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_token text;
  v_digest text;
  v_last4 text;
  v_row public.calendar_feed_tokens%rowtype;
begin
  if v_actor is null then
    raise exception 'authentication_required' using errcode = 'PT401';
  end if;

  if not exists (select 1 from public.profiles p where p.id = v_actor) then
    raise exception 'profile_required' using errcode = 'PT403';
  end if;

  v_token := encode(extensions.gen_random_bytes(32), 'hex');
  v_digest := encode(extensions.digest(convert_to(v_token, 'utf8'), 'sha256'), 'hex');
  v_last4 := right(v_token, 4);

  insert into public.calendar_feed_tokens (
    user_id,
    token_digest,
    token_last4,
    include_invited,
    created_at,
    rotated_at,
    revoked_at
  )
  values (
    v_actor,
    v_digest,
    v_last4,
    coalesce(p_include_invited, false),
    now(),
    now(),
    null
  )
  on conflict (user_id) do update
    set token_digest = excluded.token_digest,
        token_last4 = excluded.token_last4,
        include_invited = coalesce(p_include_invited, public.calendar_feed_tokens.include_invited),
        rotated_at = now(),
        revoked_at = null
  returning * into v_row;

  return jsonb_build_object(
    'token', v_token,
    'token_last4', v_row.token_last4,
    'include_invited', v_row.include_invited,
    'rotated_at', v_row.rotated_at
  );
end $$;

create function public.rotate_calendar_feed_token(
  p_include_invited boolean default null
) returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select pool_private.rotate_calendar_feed_token(p_include_invited)
$$;

create function pool_private.update_calendar_feed_preferences(
  p_include_invited boolean
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_row public.calendar_feed_tokens%rowtype;
begin
  if v_actor is null then
    raise exception 'authentication_required' using errcode = 'PT401';
  end if;

  if p_include_invited is null then
    raise exception 'include_invited_required' using errcode = 'PT400';
  end if;

  update public.calendar_feed_tokens
  set include_invited = p_include_invited
  where user_id = v_actor
    and revoked_at is null
  returning * into v_row;

  return jsonb_build_object(
    'active', found,
    'token_last4', case when found then v_row.token_last4 else null end,
    'include_invited', case when found then v_row.include_invited else false end,
    'rotated_at', case when found then v_row.rotated_at else null end
  );
end $$;

create function public.update_calendar_feed_preferences(
  p_include_invited boolean
) returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select pool_private.update_calendar_feed_preferences(p_include_invited)
$$;

create function pool_private.revoke_calendar_feed_token() returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_replacement_digest text;
begin
  if v_actor is null then
    raise exception 'authentication_required' using errcode = 'PT401';
  end if;

  v_replacement_digest := encode(extensions.gen_random_bytes(32), 'hex');

  update public.calendar_feed_tokens
  set revoked_at = now(),
      token_digest = v_replacement_digest
  where user_id = v_actor;

  return jsonb_build_object('active', false);
end $$;

create function public.revoke_calendar_feed_token() returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select pool_private.revoke_calendar_feed_token()
$$;

create function pool_private.calendar_feed_for_token(
  p_token_digest text
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_token public.calendar_feed_tokens%rowtype;
  v_family_id uuid;
  v_rides jsonb;
begin
  if p_token_digest is null or p_token_digest !~ '^[a-f0-9]{64}$' then
    return null;
  end if;

  select *
  into v_token
  from public.calendar_feed_tokens
  where token_digest = p_token_digest
    and revoked_at is null;

  if not found then
    return null;
  end if;

  select fm.family_id
  into v_family_id
  from public.family_members fm
  where fm.user_id = v_token.user_id
    and fm.removed_at is null
  order by fm.joined_at desc
  limit 1;

  select coalesce(jsonb_agg(row_to_json(item) order by item.starts_at asc, item.id asc), '[]'::jsonb)
  into v_rides
  from (
    select
      r.id,
      r.revision,
      r.starts_at,
      r.ends_at,
      r.timezone,
      r.direction,
      r.pickup_summary,
      r.destination_summary,
      r.cancelled_at,
      c.name as circle_name,
      coalesce(rf.status, case when da_self.id is not null then 'driving' else 'invited' end) as family_status,
      (da_self.id is not null) as is_driver,
      exists (
        select 1
        from public.driver_assignments da_any
        where da_any.ride_id = r.id
          and da_any.released_at is null
      ) as has_driver
    from public.rides r
    join public.circles c
      on c.id = r.circle_id
    left join public.circle_families cf
      on cf.circle_id = r.circle_id
     and cf.family_id = v_family_id
     and cf.removed_at is null
    left join public.ride_families rf
      on rf.ride_id = r.id
     and rf.family_id = v_family_id
    left join public.driver_assignments da_self
      on da_self.ride_id = r.id
     and da_self.driver_id = v_token.user_id
     and da_self.released_at is null
    where r.ends_at >= now() - interval '14 days'
      and r.starts_at <= now() + interval '180 days'
      and (
        da_self.id is not null
        or (
          cf.family_id is not null
          and (
            rf.status = 'joined'
            or (v_token.include_invited and rf.status = 'invited' and r.cancelled_at is null)
          )
        )
      )
    order by r.starts_at asc, r.id asc
    limit 250
  ) as item;

  return jsonb_build_object('valid', true, 'rides', coalesce(v_rides, '[]'::jsonb));
end $$;

create function public.calendar_feed_for_token(
  p_token_digest text
) returns jsonb
language sql
security invoker
set search_path = ''
as $$
  select pool_private.calendar_feed_for_token(p_token_digest)
$$;

grant usage on schema pool_private to service_role;

revoke all on function pool_private.calendar_feed_status() from public, anon, authenticated;
grant execute on function pool_private.calendar_feed_status() to authenticated;
revoke all on function public.calendar_feed_status() from public, anon, authenticated;
grant execute on function public.calendar_feed_status() to authenticated;

revoke all on function pool_private.rotate_calendar_feed_token(boolean) from public, anon, authenticated;
grant execute on function pool_private.rotate_calendar_feed_token(boolean) to authenticated;
revoke all on function public.rotate_calendar_feed_token(boolean) from public, anon, authenticated;
grant execute on function public.rotate_calendar_feed_token(boolean) to authenticated;

revoke all on function pool_private.update_calendar_feed_preferences(boolean) from public, anon, authenticated;
grant execute on function pool_private.update_calendar_feed_preferences(boolean) to authenticated;
revoke all on function public.update_calendar_feed_preferences(boolean) from public, anon, authenticated;
grant execute on function public.update_calendar_feed_preferences(boolean) to authenticated;

revoke all on function pool_private.revoke_calendar_feed_token() from public, anon, authenticated;
grant execute on function pool_private.revoke_calendar_feed_token() to authenticated;
revoke all on function public.revoke_calendar_feed_token() from public, anon, authenticated;
grant execute on function public.revoke_calendar_feed_token() to authenticated;

revoke all on function pool_private.calendar_feed_for_token(text) from public, anon, authenticated;
grant execute on function pool_private.calendar_feed_for_token(text) to service_role;
revoke all on function public.calendar_feed_for_token(text) from public, anon, authenticated;
grant execute on function public.calendar_feed_for_token(text) to service_role;
