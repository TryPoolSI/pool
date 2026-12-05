-- Keep only the current foreground sharing lease and its latest fix.
create table pool_private.ride_map_shares (
  ride_id uuid not null references public.rides(id),
  user_id uuid not null references public.profiles(id),
  assignment_id uuid not null references public.driver_assignments(id),
  share_id uuid not null,
  started_at timestamptz not null,
  expires_at timestamptz not null,
  observed_at timestamptz,
  updated_at timestamptz,
  latitude numeric(6,4),
  longitude numeric(7,4),
  accuracy integer,
  primary key (ride_id, user_id)
);
create index ride_map_shares_expiry on pool_private.ride_map_shares(expires_at);
create index ride_map_shares_assignment on pool_private.ride_map_shares(assignment_id);

create table pool_private.ride_map_render_limits (
  ride_id uuid not null references public.rides(id),
  user_id uuid not null references public.profiles(id),
  next_at timestamptz not null,
  primary key (ride_id, user_id)
);
create index ride_map_render_limits_expiry on pool_private.ride_map_render_limits(next_at);

alter table pool_private.ride_map_shares enable row level security;
alter table pool_private.ride_map_render_limits enable row level security;
revoke all on pool_private.ride_map_shares, pool_private.ride_map_render_limits
  from public, anon, authenticated;

create function pool_private.ride_map_members(p_ride_id uuid)
returns table (user_id uuid, eligible_since timestamptz)
language sql stable set search_path = '' as $$
  select fm.user_id, greatest(fm.joined_at, cf.joined_at, rf.responded_at)
  from public.ride_families rf
  join public.family_members fm on fm.family_id = rf.family_id and fm.removed_at is null
  join public.circle_families cf on cf.circle_id = rf.circle_id and cf.family_id = rf.family_id
  where rf.ride_id = p_ride_id and rf.status = 'joined' and cf.removed_at is null
    and exists (
      select 1 from public.ride_riders rr
      where rr.ride_id = rf.ride_id and rr.family_id = rf.family_id
    )
$$;

-- A ride assignment is authoritative for a driver even if that driver belongs
-- to a non-riding circle family. A completed driver gets closed status only.
create function pool_private.ride_map_access(p_ride_id uuid, p_actor uuid)
returns table (
  assignment_id uuid,
  driver_id uuid,
  driver_eligible_since timestamptz,
  eligible_since timestamptz,
  closes_at timestamptz,
  en_route boolean
)
language sql stable set search_path = '' as $$
  select a.id, a.driver_id, a.eligible_since,
    case when p_actor = a.driver_id then a.eligible_since else member.eligible_since end,
    case when a.released_at is null and a.id is not null and r.cancelled_at is null
      and t.completed_at is null
      and statement_timestamp() >= r.starts_at - interval '30 minutes'
      and statement_timestamp() < r.ends_at + interval '2 hours'
      then r.ends_at + interval '2 hours'
    end,
    t.ride_id is not null and exists (
      select 1 from public.ride_handoffs h
      where h.ride_id = r.id and h.status = 'picked_up'
    )
  from public.rides r
  left join public.ride_trips t on t.ride_id = r.id
  left join lateral (
    select da.id, da.driver_id, da.released_at,
      greatest(da.confirmed_at, fm.joined_at, cf.joined_at) as eligible_since
    from public.driver_assignments da
    join public.driver_proposals dp on dp.id = da.proposal_id
    join public.family_members fm on fm.family_id = dp.driver_family_id
      and fm.user_id = da.driver_id and fm.removed_at is null
    join public.circle_families cf on cf.circle_id = r.circle_id
      and cf.family_id = dp.driver_family_id and cf.removed_at is null
    join auth.users u on u.id = da.driver_id
    where da.ride_id = r.id
      and u.email_confirmed_at is not null and u.email is not null and not u.is_anonymous
      and u.deleted_at is null and (u.banned_until is null or u.banned_until <= statement_timestamp())
      and (
        (da.released_at is null and dp.status = 'confirmed'
          and da.ride_revision = r.revision and (t.ride_id is null or t.assignment_id = da.id))
        or (da.id = t.assignment_id and t.completed_at is not null)
      )
  ) a on true
  left join lateral (
    select min(m.eligible_since) as eligible_since
    from pool_private.ride_map_members(r.id) m where m.user_id = p_actor
  ) member on true
  where r.id = p_ride_id and (member.eligible_since is not null or a.driver_id = p_actor)
$$;

create function pool_private.ride_map_start(p_ride_id uuid, p_share_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  actor_id uuid := pool_private.require_actor();
  access record;
  checked_at timestamptz;
begin
  if p_share_id is null then raise exception 'invalid_share' using errcode = 'PT400'; end if;
  if not exists (select 1 from pool_private.ride_map_access(p_ride_id, actor_id)) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  -- Match the existing family, circle, ride order for assignment and membership changes.
  perform pool_private.lock_driver_ride(p_ride_id);
  select * into access from pool_private.ride_map_access(p_ride_id, actor_id);
  if not found then raise exception 'unavailable' using errcode = 'PT404'; end if;
  checked_at := clock_timestamp();
  if access.closes_at is null or access.closes_at <= checked_at then
    raise exception 'sharing_closed' using errcode = 'PT409';
  end if;

  insert into pool_private.ride_map_shares as share
    (ride_id, user_id, assignment_id, share_id, started_at, expires_at)
  values (
    p_ride_id, actor_id, access.assignment_id, p_share_id, checked_at,
    least(access.closes_at, checked_at + interval '90 seconds')
  )
  on conflict (ride_id, user_id) do update set
    assignment_id = excluded.assignment_id,
    share_id = excluded.share_id,
    started_at = excluded.started_at,
    expires_at = excluded.expires_at,
    observed_at = null,
    updated_at = null,
    latitude = null,
    longitude = null,
    accuracy = null
  where share.share_id <> excluded.share_id;
  if not found and not exists (
    select 1 from pool_private.ride_map_shares share
    where share.ride_id = p_ride_id and share.user_id = actor_id and share.share_id = p_share_id
      and share.assignment_id = access.assignment_id and share.started_at >= access.eligible_since
      and share.expires_at > checked_at
  ) then
    raise exception 'stale_share' using errcode = 'PT409';
  end if;
end
$$;

create function pool_private.ride_map_update(
  p_ride_id uuid, p_share_id uuid, p_latitude double precision,
  p_longitude double precision, p_accuracy double precision, p_observed_at timestamptz
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  actor_id uuid := pool_private.require_actor();
  access record;
  checked_at timestamptz;
  fix_time timestamptz;
begin
  if not exists (select 1 from pool_private.ride_map_access(p_ride_id, actor_id)) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  perform pool_private.lock_driver_ride(p_ride_id);
  select * into access from pool_private.ride_map_access(p_ride_id, actor_id);
  if not found then raise exception 'unavailable' using errcode = 'PT404'; end if;
  checked_at := clock_timestamp();
  if access.closes_at is null or access.closes_at <= checked_at then
    raise exception 'sharing_closed' using errcode = 'PT409';
  end if;

  if p_share_id is null or p_latitude is null or p_latitude not between -90 and 90
    or p_longitude is null or p_longitude not between -180 and 180
    or p_accuracy is null or p_accuracy not between 0 and 100000
    or p_observed_at is null or p_observed_at < checked_at - interval '30 seconds'
    or p_observed_at > checked_at + interval '5 seconds' then
    raise exception 'invalid_location' using errcode = 'PT400';
  end if;
  fix_time := least(p_observed_at, checked_at);

  update pool_private.ride_map_shares
  set observed_at = p_observed_at,
    updated_at = fix_time,
    expires_at = least(access.closes_at, fix_time + interval '90 seconds'),
    latitude = round(p_latitude::numeric, 4),
    longitude = round(p_longitude::numeric, 4),
    accuracy = greatest(ceil(p_accuracy)::integer, 10)
  where ride_id = p_ride_id and user_id = actor_id and share_id = p_share_id
    and assignment_id = access.assignment_id and started_at >= access.eligible_since
    and expires_at > checked_at and (observed_at is null or observed_at < p_observed_at);
  if not found then raise exception 'stale_share_or_fix' using errcode = 'PT409'; end if;
end
$$;

create function pool_private.ride_map_stop(p_ride_id uuid, p_share_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  actor_id uuid := pool_private.require_actor();
begin
  delete from pool_private.ride_map_shares
  where ride_id = p_ride_id and user_id = actor_id and share_id = p_share_id;
end
$$;

create function pool_private.ride_map_snapshot(p_ride_id uuid, p_render boolean) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  actor_id uuid := pool_private.require_actor();
  access record;
  checked_at timestamptz := clock_timestamp();
  pins jsonb;
  destination text;
  retry_seconds integer := 0;
begin
  select * into access from pool_private.ride_map_access(p_ride_id, actor_id);
  if not found then raise exception 'unavailable' using errcode = 'PT404'; end if;
  if access.closes_at is null or access.closes_at <= checked_at then
    return jsonb_build_object(
      'status', 'closed', 'pins', '[]'::jsonb, 'destination', null,
      'enRoute', false, 'retryAfterSeconds', 0
    );
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', share.user_id, 'name', profile.display_name,
    'latitude', share.latitude, 'longitude', share.longitude,
    'accuracy', share.accuracy, 'updatedAt', share.updated_at, 'expiresAt', share.expires_at,
    'isDriver', share.user_id = access.driver_id, 'isYou', share.user_id = actor_id
  ) order by (share.user_id = access.driver_id) desc, profile.display_name, share.user_id), '[]'::jsonb)
  into pins
  from pool_private.ride_map_shares share
  join public.profiles profile on profile.id = share.user_id
  join auth.users u on u.id = share.user_id
  where share.ride_id = p_ride_id and share.assignment_id = access.assignment_id
    and share.updated_at is not null and share.expires_at > checked_at
    and u.email_confirmed_at is not null and u.email is not null and not u.is_anonymous
    and u.deleted_at is null and (u.banned_until is null or u.banned_until <= checked_at)
    and ((share.user_id = access.driver_id and share.started_at >= access.driver_eligible_since) or exists (
      select 1 from pool_private.ride_map_members(p_ride_id) m
      where m.user_id = share.user_id and m.eligible_since <= share.started_at
    ));

  if p_render and jsonb_array_length(pins) > 0 then
    insert into pool_private.ride_map_render_limits as limits (ride_id, user_id, next_at)
    values (p_ride_id, actor_id, checked_at + interval '60 seconds')
    on conflict (ride_id, user_id) do update set next_at = excluded.next_at
      where limits.next_at <= checked_at;
    if found then
      select l.destination into destination from public.ride_locations l where l.ride_id = p_ride_id;
    else
      select greatest(1, ceil(extract(epoch from (next_at - clock_timestamp())))::integer)
        into retry_seconds from pool_private.ride_map_render_limits
        where ride_id = p_ride_id and user_id = actor_id;
    end if;
  end if;

  return jsonb_build_object(
    'status', 'available', 'pins', pins, 'destination', destination,
    'enRoute', access.en_route, 'retryAfterSeconds', coalesce(retry_seconds, 0)
  );
end
$$;

-- Releasing or replacing the assignment invalidates every sharing consent for it.
create function pool_private.clear_ride_map_shares() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  delete from pool_private.ride_map_shares where assignment_id = new.id;
  return new;
end
$$;
create trigger clear_ride_map_shares after update of released_at on public.driver_assignments
for each row when (old.released_at is null and new.released_at is not null)
execute function pool_private.clear_ride_map_shares();

create function pool_private.prune_ride_map_shares() returns void
language plpgsql set search_path = '' as $$
begin
  delete from pool_private.ride_map_shares where expires_at <= statement_timestamp();
  delete from pool_private.ride_map_render_limits where next_at <= statement_timestamp();
end
$$;

create extension if not exists pg_cron with schema pg_catalog;
select cron.schedule(
  'pool-prune-ride-map-shares', '* * * * *',
  'select pool_private.prune_ride_map_shares()'
);

create function public.ride_map_start(p_ride_id uuid, p_share_id uuid) returns void
language sql security invoker set search_path = '' as $$
  select pool_private.ride_map_start(p_ride_id, p_share_id)
$$;
create function public.ride_map_update(
  p_ride_id uuid, p_share_id uuid, p_latitude double precision,
  p_longitude double precision, p_accuracy double precision, p_observed_at timestamptz
) returns void
language sql security invoker set search_path = '' as $$
  select pool_private.ride_map_update(p_ride_id, p_share_id, p_latitude, p_longitude, p_accuracy, p_observed_at)
$$;
create function public.ride_map_stop(p_ride_id uuid, p_share_id uuid) returns void
language sql security invoker set search_path = '' as $$
  select pool_private.ride_map_stop(p_ride_id, p_share_id)
$$;
create function public.ride_map_snapshot(p_ride_id uuid, p_render boolean default false) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.ride_map_snapshot(p_ride_id, p_render)
$$;

revoke all on function
  pool_private.ride_map_members(uuid), pool_private.ride_map_access(uuid, uuid),
  pool_private.clear_ride_map_shares(), pool_private.prune_ride_map_shares(),
  pool_private.ride_map_start(uuid, uuid), public.ride_map_start(uuid, uuid),
  pool_private.ride_map_update(uuid, uuid, double precision, double precision, double precision, timestamptz),
  public.ride_map_update(uuid, uuid, double precision, double precision, double precision, timestamptz),
  pool_private.ride_map_stop(uuid, uuid), public.ride_map_stop(uuid, uuid),
  pool_private.ride_map_snapshot(uuid, boolean), public.ride_map_snapshot(uuid, boolean)
from public, anon, authenticated;

grant execute on function
  pool_private.ride_map_start(uuid, uuid), public.ride_map_start(uuid, uuid),
  pool_private.ride_map_update(uuid, uuid, double precision, double precision, double precision, timestamptz),
  public.ride_map_update(uuid, uuid, double precision, double precision, double precision, timestamptz),
  pool_private.ride_map_stop(uuid, uuid), public.ride_map_stop(uuid, uuid),
  pool_private.ride_map_snapshot(uuid, boolean), public.ride_map_snapshot(uuid, boolean)
to authenticated;
