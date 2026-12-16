-- Opt-in pre-ride reminder preferences and idempotent reminder claiming.

alter table pool_private.notification_preferences_store
  add column driver_reminder text not null default '30m'
    check (driver_reminder in ('off', '15m', '30m', '60m')),
  add column family_reminder text not null default 'off'
    check (family_reminder in ('off', '15m', '30m', '60m'));

create table pool_private.ride_reminder_dispatches (
  ride_id uuid not null references public.rides(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  reminder_kind text not null check (reminder_kind in ('driver_pre_ride', 'family_pre_ride')),
  lead_minutes integer not null check (lead_minutes in (15, 30, 60)),
  claimed_at timestamptz not null default clock_timestamp(),
  lease_expires_at timestamptz not null default clock_timestamp() + interval '2 minutes',
  delivered_at timestamptz,
  primary key (ride_id, user_id, reminder_kind)
);

create index ride_reminder_dispatches_age
  on pool_private.ride_reminder_dispatches(claimed_at);

create index rides_upcoming_reminders
  on public.rides(starts_at)
  where cancelled_at is null;

create function pool_private.notification_reminder_defaults() returns jsonb
language sql immutable set search_path = '' as $$
  select '{"driver":"30m","family":"off"}'::jsonb
$$;

create function pool_private.reminder_lead_minutes(p_setting text) returns integer
language sql immutable set search_path = '' as $$
  select case p_setting
    when '15m' then 15
    when '30m' then 30
    when '60m' then 60
    else null
  end
$$;

create or replace function pool_private.notification_preferences() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_row pool_private.notification_preferences_store;
  v_reminder_defaults jsonb := pool_private.notification_reminder_defaults();
begin
  select * into v_row
  from pool_private.notification_preferences_store
  where user_id = v_actor;

  return jsonb_build_object(
    'version', coalesce(v_row.version, 0),
    'settings', pool_private.notification_defaults() || coalesce(v_row.settings, '{}'),
    'defaults', pool_private.notification_defaults(),
    'reminders', case
      when found then jsonb_build_object(
        'driver', v_row.driver_reminder,
        'family', v_row.family_reminder
      )
      else v_reminder_defaults
    end,
    'reminder_defaults', v_reminder_defaults
  );
end $$;

drop function public.save_notification_preferences(jsonb, integer);
drop function pool_private.save_notification_preferences(jsonb, integer);

create function pool_private.save_notification_preferences(
  p_settings jsonb,
  p_version integer,
  p_reminders jsonb default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_defaults jsonb := pool_private.notification_defaults();
  v_reminder_defaults jsonb := pool_private.notification_reminder_defaults();
  v_row pool_private.notification_preferences_store;
  v_watermarks jsonb;
  v_saved_at timestamptz;
  v_driver_reminder text;
  v_family_reminder text;
begin
  if p_version is null or p_version < 0 or jsonb_typeof(p_settings) is distinct from 'object' then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  if (select array_agg(k order by k) from jsonb_object_keys(p_settings) k)
      is distinct from (select array_agg(k order by k) from jsonb_object_keys(v_defaults) k)
    or exists (
      select from jsonb_each_text(p_settings) pair
      where pair.value is null or pair.value not in ('on', 'quiet', 'off')
    ) then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  if p_reminders is not null then
    if jsonb_typeof(p_reminders) is distinct from 'object'
      or (select array_agg(k order by k) from jsonb_object_keys(p_reminders) k)
        is distinct from array['driver', 'family']
      or exists (
        select from jsonb_each_text(p_reminders) pair
        where pair.value is null or pair.value not in ('off', '15m', '30m', '60m')
      ) then
      raise exception 'validation' using errcode = 'PT400';
    end if;
  end if;

  insert into pool_private.notification_preferences_store(user_id)
  values (v_actor)
  on conflict do nothing;

  select * into v_row
  from pool_private.notification_preferences_store
  where user_id = v_actor
  for update;

  if v_row.version <> p_version then
    return jsonb_build_object(
      'conflict', true,
      'version', v_row.version,
      'settings', v_defaults || v_row.settings,
      'defaults', v_defaults,
      'reminders', jsonb_build_object(
        'driver', v_row.driver_reminder,
        'family', v_row.family_reminder
      ),
      'reminder_defaults', v_reminder_defaults
    );
  end if;

  v_driver_reminder := coalesce(p_reminders->>'driver', v_row.driver_reminder);
  v_family_reminder := coalesce(p_reminders->>'family', v_row.family_reminder);

  v_saved_at := clock_timestamp();
  select coalesce(jsonb_object_agg(pair.key, v_saved_at), '{}') into v_watermarks
  from jsonb_each_text(v_row.settings) pair
  where pair.value = 'off' and p_settings->>pair.key <> 'off';

  update pool_private.notification_preferences_store
  set settings = p_settings,
      driver_reminder = v_driver_reminder,
      family_reminder = v_family_reminder,
      version = v_row.version + 1,
      read_through = v_row.read_through || v_watermarks
  where user_id = v_actor;

  return jsonb_build_object(
    'conflict', false,
    'version', v_row.version + 1,
    'settings', p_settings,
    'defaults', v_defaults,
    'reminders', jsonb_build_object(
      'driver', v_driver_reminder,
      'family', v_family_reminder
    ),
    'reminder_defaults', v_reminder_defaults
  );
end $$;

create function public.save_notification_preferences(
  p_settings jsonb,
  p_version integer,
  p_reminders jsonb default null
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.save_notification_preferences(p_settings, p_version, p_reminders)
$$;

-- Atomically claim due pre-ride reminders using coarse privacy-safe route summaries only.
create function pool_private.ride_reminders_due(
  p_now timestamptz default clock_timestamp(),
  p_limit integer default 200
) returns table (
  ride_id uuid,
  user_id uuid,
  reminder_kind text,
  lead_minutes integer,
  starts_at timestamptz,
  timezone text,
  pickup_summary text,
  destination_summary text,
  claimed_at timestamptz
)
language plpgsql security definer set search_path = '' as $$
#variable_conflict use_column
begin
  if p_now is null or not isfinite(p_now) or p_limit is null or p_limit not between 1 and 500 then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  return query
  with upcoming as (
    select
      r.id,
      r.circle_id,
      r.starts_at,
      r.timezone,
      r.pickup_summary,
      r.destination_summary
    from public.rides r
    where r.cancelled_at is null
      and r.starts_at > p_now
      and r.starts_at <= p_now + interval '60 minutes'
      and not exists (
        select 1 from public.ride_trips t where t.ride_id = r.id
      )
  ),
  driver_candidates as (
    select
      u.id as ride_id,
      a.driver_id as user_id,
      'driver_pre_ride'::text as reminder_kind,
      pool_private.reminder_lead_minutes(coalesce(pref.driver_reminder, '30m')) as lead_minutes,
      u.starts_at,
      u.timezone,
      u.pickup_summary,
      u.destination_summary
    from upcoming u
    join public.driver_assignments a
      on a.ride_id = u.id and a.released_at is null
    join public.driver_proposals p
      on p.id = a.proposal_id
    join public.family_members fm
      on fm.family_id = p.driver_family_id
     and fm.user_id = a.driver_id
     and fm.removed_at is null
    join public.circle_families cf
      on cf.circle_id = u.circle_id
     and cf.family_id = p.driver_family_id
     and cf.removed_at is null
    left join pool_private.notification_preferences_store pref
      on pref.user_id = a.driver_id
  ),
  family_candidates as (
    select
      u.id as ride_id,
      fm.user_id,
      'family_pre_ride'::text as reminder_kind,
      pool_private.reminder_lead_minutes(pref.family_reminder) as lead_minutes,
      u.starts_at,
      u.timezone,
      u.pickup_summary,
      u.destination_summary
    from upcoming u
    join public.ride_families rf
      on rf.ride_id = u.id and rf.status = 'joined'
    join public.circle_families cf
      on cf.circle_id = u.circle_id
     and cf.family_id = rf.family_id
     and cf.removed_at is null
    join public.family_members fm
      on fm.family_id = rf.family_id
     and fm.removed_at is null
    join pool_private.notification_preferences_store pref
      on pref.user_id = fm.user_id
    where not exists (
      select 1
      from public.driver_assignments a
      where a.ride_id = u.id
        and a.released_at is null
        and a.driver_id = fm.user_id
    )
  ),
  candidates as (
    select * from driver_candidates
    union all
    select * from family_candidates
  ),
  due as (
    select distinct on (c.ride_id, c.user_id, c.reminder_kind)
      c.ride_id,
      c.user_id,
      c.reminder_kind,
      c.lead_minutes,
      c.starts_at,
      c.timezone,
      c.pickup_summary,
      c.destination_summary
    from candidates c
    where c.lead_minutes is not null
      and c.starts_at <= p_now + make_interval(mins => c.lead_minutes)
      and not exists (
        select 1
        from pool_private.ride_reminder_dispatches d
        where d.ride_id = c.ride_id
          and d.user_id = c.user_id
          and d.reminder_kind = c.reminder_kind
          and (d.delivered_at is not null or d.lease_expires_at > p_now)
      )
    order by c.ride_id, c.user_id, c.reminder_kind
  ),
  limited as (
    select *
    from due
    order by due.starts_at asc, due.ride_id asc, due.user_id asc, due.reminder_kind asc
    limit p_limit
  ),
  claimed as (
    insert into pool_private.ride_reminder_dispatches (
      ride_id,
      user_id,
      reminder_kind,
      lead_minutes,
      claimed_at,
      lease_expires_at
    )
    select
      l.ride_id,
      l.user_id,
      l.reminder_kind,
      l.lead_minutes,
      p_now,
      p_now + interval '2 minutes'
    from limited l
    on conflict on constraint ride_reminder_dispatches_pkey do update
      set lead_minutes = excluded.lead_minutes,
          claimed_at = excluded.claimed_at,
          lease_expires_at = excluded.lease_expires_at
      where pool_private.ride_reminder_dispatches.delivered_at is null
        and pool_private.ride_reminder_dispatches.lease_expires_at <= excluded.claimed_at
    returning
      pool_private.ride_reminder_dispatches.ride_id,
      pool_private.ride_reminder_dispatches.user_id,
      pool_private.ride_reminder_dispatches.reminder_kind,
      pool_private.ride_reminder_dispatches.lead_minutes,
      pool_private.ride_reminder_dispatches.claimed_at
  )
  select
    cl.ride_id,
    cl.user_id,
    cl.reminder_kind,
    cl.lead_minutes,
    l.starts_at,
    l.timezone,
    l.pickup_summary,
    l.destination_summary,
    cl.claimed_at
  from claimed cl
  join limited l
    on l.ride_id = cl.ride_id
   and l.user_id = cl.user_id
   and l.reminder_kind = cl.reminder_kind
  order by l.starts_at asc, cl.ride_id asc, cl.user_id asc, cl.reminder_kind asc;
end $$;

create function public.ride_reminders_due(
  p_now timestamptz default clock_timestamp(),
  p_limit integer default 200
) returns table (
  ride_id uuid,
  user_id uuid,
  reminder_kind text,
  lead_minutes integer,
  starts_at timestamptz,
  timezone text,
  pickup_summary text,
  destination_summary text,
  claimed_at timestamptz
)
language sql security invoker set search_path = '' as $$
  select * from pool_private.ride_reminders_due(p_now, p_limit)
$$;

create function pool_private.ride_reminder_delivered(
  p_ride_id uuid,
  p_user_id uuid,
  p_reminder_kind text,
  p_delivered_at timestamptz default clock_timestamp()
) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_updated integer;
begin
  if p_ride_id is null
    or p_user_id is null
    or p_reminder_kind not in ('driver_pre_ride', 'family_pre_ride')
    or p_delivered_at is null
    or not isfinite(p_delivered_at) then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  update pool_private.ride_reminder_dispatches
  set delivered_at = coalesce(delivered_at, p_delivered_at)
  where ride_id = p_ride_id
    and user_id = p_user_id
    and reminder_kind = p_reminder_kind;

  get diagnostics v_updated = row_count;
  return v_updated > 0;
end $$;

create function public.ride_reminder_delivered(
  p_ride_id uuid,
  p_user_id uuid,
  p_reminder_kind text,
  p_delivered_at timestamptz default clock_timestamp()
) returns boolean
language sql security invoker set search_path = '' as $$
  select pool_private.ride_reminder_delivered(p_ride_id, p_user_id, p_reminder_kind, p_delivered_at)
$$;

create function pool_private.ride_reminder_release(
  p_ride_id uuid,
  p_user_id uuid,
  p_reminder_kind text
) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
  v_updated integer;
begin
  if p_ride_id is null
    or p_user_id is null
    or p_reminder_kind not in ('driver_pre_ride', 'family_pre_ride') then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  update pool_private.ride_reminder_dispatches
  set lease_expires_at = claimed_at
  where ride_id = p_ride_id
    and user_id = p_user_id
    and reminder_kind = p_reminder_kind
    and delivered_at is null;

  get diagnostics v_updated = row_count;
  return v_updated > 0;
end $$;

create function public.ride_reminder_release(
  p_ride_id uuid,
  p_user_id uuid,
  p_reminder_kind text
) returns boolean
language sql security invoker set search_path = '' as $$
  select pool_private.ride_reminder_release(p_ride_id, p_user_id, p_reminder_kind)
$$;

revoke all on pool_private.ride_reminder_dispatches from public, anon, authenticated;

revoke all on function
  pool_private.notification_reminder_defaults(),
  pool_private.reminder_lead_minutes(text),
  pool_private.save_notification_preferences(jsonb, integer, jsonb),
  public.save_notification_preferences(jsonb, integer, jsonb),
  pool_private.ride_reminders_due(timestamptz, integer),
  public.ride_reminders_due(timestamptz, integer),
  pool_private.ride_reminder_delivered(uuid, uuid, text, timestamptz),
  public.ride_reminder_delivered(uuid, uuid, text, timestamptz),
  pool_private.ride_reminder_release(uuid, uuid, text),
  public.ride_reminder_release(uuid, uuid, text)
from public, anon, authenticated;

grant execute on function
  pool_private.save_notification_preferences(jsonb, integer, jsonb),
  public.save_notification_preferences(jsonb, integer, jsonb)
to authenticated;

grant usage on schema pool_private to service_role;

grant execute on function
  pool_private.ride_reminders_due(timestamptz, integer),
  public.ride_reminders_due(timestamptz, integer),
  pool_private.ride_reminder_delivered(uuid, uuid, text, timestamptz),
  public.ride_reminder_delivered(uuid, uuid, text, timestamptz),
  pool_private.ride_reminder_release(uuid, uuid, text),
  public.ride_reminder_release(uuid, uuid, text)
to service_role;

select cron.schedule('pool-ride-reminder-pruning', '42 4 * * *', $$
  delete from pool_private.ride_reminder_dispatches
  where coalesce(delivered_at, claimed_at) <= clock_timestamp() - interval '30 days';
$$);
