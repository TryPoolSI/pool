-- Optional multi-stop pickups and drop-offs for Pool rides.
-- Prior migrations remain immutable.

alter table public.rides
  add column multi_stop_pickup boolean not null default false,
  add column multi_stop_dropoff boolean not null default false;

create table public.ride_stops (
  id uuid primary key default gen_random_uuid(),
  ride_id uuid not null references public.rides(id),
  stop_order integer not null check (stop_order > 0),
  kind text not null check (kind in ('pickup', 'dropoff')),
  family_id uuid not null,
  child_id uuid,
  label text not null check (label = btrim(label) and length(label) between 1 and 80),
  address text not null check (address = btrim(address) and length(address) between 1 and 300),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (ride_id, family_id) references public.ride_families(ride_id, family_id),
  foreign key (child_id, family_id) references public.children(id, family_id),
  unique (ride_id, kind, stop_order) deferrable initially deferred
);

create unique index ride_stops_family_default
  on public.ride_stops(ride_id, kind, family_id)
  where child_id is null;
create unique index ride_stops_child
  on public.ride_stops(ride_id, kind, child_id)
  where child_id is not null;
create index ride_stops_family on public.ride_stops(family_id, ride_id);

-- Exact same RLS and access rules as public.ride_locations.
alter table public.ride_stops enable row level security;
revoke all on public.ride_stops from public, anon, authenticated;
grant select on public.ride_stops to authenticated;
create policy ride_stop_read on public.ride_stops
  for select to authenticated
  using (pool_private.can_read_ride(ride_id));

create trigger active_trip_stops
  before insert or update or delete on public.ride_stops
  for each row execute function pool_private.guard_trip_roster();

-- Ephemeral per-viewer cooldown for server-side Mapbox stop-order suggestions.
create table pool_private.ride_stop_optimize_limits (
  ride_id uuid not null references public.rides(id),
  user_id uuid not null references public.profiles(id),
  kind text not null check (kind in ('pickup', 'dropoff')),
  next_at timestamptz not null,
  primary key (ride_id, user_id, kind)
);
create index ride_stop_optimize_limits_expiry on pool_private.ride_stop_optimize_limits(next_at);
alter table pool_private.ride_stop_optimize_limits enable row level security;
revoke all on pool_private.ride_stop_optimize_limits from public, anon, authenticated;

create or replace function pool_private.prune_ride_map_shares() returns void
language plpgsql set search_path = '' as $$
begin
  delete from pool_private.ride_map_shares where expires_at <= statement_timestamp();
  delete from pool_private.ride_map_render_limits where next_at <= statement_timestamp();
  delete from pool_private.ride_stop_optimize_limits where next_at <= statement_timestamp();
end
$$;

create function pool_private.compact_ride_stops(p_ride uuid, p_kind text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  with ordered as (
    select id, row_number() over (order by stop_order, created_at, id) as next_order
    from public.ride_stops
    where ride_id = p_ride and kind = p_kind
  )
  update public.ride_stops s
  set stop_order = ordered.next_order
  from ordered
  where s.id = ordered.id and s.stop_order <> ordered.next_order;
end
$$;

create function pool_private.can_reorder_ride_stops(p_ride public.rides, p_actor uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select (
    p_ride.created_by = p_actor
    and pool_private.participates(p_ride.id, p_ride.creator_family_id)
  ) or pool_private.confirmed_driver(p_ride.id)
$$;

-- Extend rider replacement so withdrawing or removing a child also removes
-- their stops and keeps stop_order dense.
create or replace function pool_private.replace_ride_riders(
  p_ride uuid,
  p_family uuid,
  p_children uuid[]
) returns void
language plpgsql security definer set search_path = '' as $$
begin
  delete from public.ride_riders
  where ride_id = p_ride and family_id = p_family and not (child_id = any(p_children));

  insert into public.ride_riders(ride_id, family_id, child_id, display_name, seat_requirement)
    select p_ride, p_family, id, display_name, seat_requirement
    from public.children
    where id = any(p_children) and family_id = p_family
    on conflict (ride_id, child_id) do update
      set display_name = excluded.display_name,
          seat_requirement = excluded.seat_requirement;

  if cardinality(p_children) = 0 then
    delete from public.ride_stops
    where ride_id = p_ride and family_id = p_family;
  else
    delete from public.ride_stops
    where ride_id = p_ride and family_id = p_family
      and child_id is not null and not (child_id = any(p_children));
  end if;
  perform pool_private.compact_ride_stops(p_ride, 'pickup');
  perform pool_private.compact_ride_stops(p_ride, 'dropoff');
end
$$;

-- Remove a family's stops from unstarted rides when the family leaves a circle.
create function pool_private.prune_ride_stops_on_circle_removal() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_ride uuid;
begin
  for v_ride in
    select distinct s.ride_id
    from public.ride_stops s
    join public.rides r on r.id = s.ride_id
    where r.circle_id = old.circle_id
      and s.family_id = old.family_id
      and not exists (select 1 from public.ride_trips t where t.ride_id = r.id)
    order by s.ride_id
  loop
    perform 1 from public.rides where id = v_ride for update;
    if not exists (select 1 from public.ride_trips t where t.ride_id = v_ride) then
      delete from public.ride_stops where ride_id = v_ride and family_id = old.family_id;
      perform pool_private.compact_ride_stops(v_ride, 'pickup');
      perform pool_private.compact_ride_stops(v_ride, 'dropoff');
    end if;
  end loop;
  return new;
end
$$;

create trigger prune_ride_stops_on_circle_removal
  after update of removed_at on public.circle_families
  for each row when (old.removed_at is null and new.removed_at is not null)
  execute function pool_private.prune_ride_stops_on_circle_removal();

-- Replace create_ride with optional defaulted multi-stop flags and creator stops
-- while preserving 100% backward compatibility and identical digests for single-stop rides.
drop function public.create_ride(uuid, uuid, uuid, text, text, text, text, text, timestamptz, timestamptz, text, uuid[], uuid[]);
drop function pool_private.create_ride(uuid, uuid, uuid, text, text, text, text, text, timestamptz, timestamptz, text, uuid[], uuid[]);

create function pool_private.create_ride(
  p_id uuid,
  p_family_id uuid,
  p_circle_id uuid,
  p_pickup_summary text,
  p_destination_summary text,
  p_pickup text,
  p_destination text,
  p_direction text,
  p_starts_at timestamptz,
  p_ends_at timestamptz,
  p_timezone text,
  p_child_ids uuid[],
  p_invited_family_ids uuid[],
  p_multi_stop_pickup boolean default false,
  p_multi_stop_dropoff boolean default false,
  p_pickup_stop_label text default null,
  p_pickup_stop_address text default null,
  p_dropoff_stop_label text default null,
  p_dropoff_stop_address text default null
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_existing public.rides;
  v_digest bytea;
  v_pickup_stop_lbl text := nullif(btrim(p_pickup_stop_label), '');
  v_pickup_stop_addr text := nullif(btrim(p_pickup_stop_address), '');
  v_dropoff_stop_lbl text := nullif(btrim(p_dropoff_stop_label), '');
  v_dropoff_stop_addr text := nullif(btrim(p_dropoff_stop_address), '');
begin
  if p_id is null or p_invited_family_ids is null or cardinality(p_invited_family_ids) > 50
    or cardinality(p_invited_family_ids) <> (select count(distinct id) from unnest(p_invited_family_ids) id)
    or p_family_id = any(p_invited_family_ids)
    or p_multi_stop_pickup is null or p_multi_stop_dropoff is null then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  if (not p_multi_stop_pickup and (v_pickup_stop_addr is not null or v_pickup_stop_lbl is not null))
    or (not p_multi_stop_dropoff and (v_dropoff_stop_addr is not null or v_dropoff_stop_lbl is not null))
    or (v_pickup_stop_addr is null and v_pickup_stop_lbl is not null)
    or (v_dropoff_stop_addr is null and v_dropoff_stop_lbl is not null)
    or (v_pickup_stop_lbl is not null and length(v_pickup_stop_lbl) > 80)
    or (v_pickup_stop_addr is not null and length(v_pickup_stop_addr) > 300)
    or (v_dropoff_stop_lbl is not null and length(v_dropoff_stop_lbl) > 80)
    or (v_dropoff_stop_addr is not null and length(v_dropoff_stop_addr) > 300) then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  perform 1 from public.families where id = any(array_append(p_invited_family_ids, p_family_id)) order by id for update;
  perform 1 from public.circles where id = p_circle_id for update;
  if not pool_private.member_of(p_family_id) or not pool_private.ride_family_active(p_circle_id, p_family_id) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  if exists(select 1 from unnest(p_invited_family_ids) id where not pool_private.ride_family_active(p_circle_id, id)) then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  perform pool_private.validate_own_riders(p_family_id, p_child_ids, true);
  if p_pickup_summary is null or length(btrim(p_pickup_summary)) not between 1 and 80
    or p_destination_summary is null or length(btrim(p_destination_summary)) not between 1 and 80
    or p_pickup is null or length(btrim(p_pickup)) not between 1 and 300
    or p_destination is null or length(btrim(p_destination)) not between 1 and 300 or btrim(p_pickup) = btrim(p_destination)
    or p_direction is null or p_direction not in ('outbound', 'return') or p_starts_at is null or p_ends_at is null
    or not isfinite(p_starts_at) or not isfinite(p_ends_at) or p_ends_at <= p_starts_at then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  if not p_multi_stop_pickup and not p_multi_stop_dropoff then
    v_digest := extensions.digest(jsonb_build_array(
      p_family_id, p_circle_id, btrim(p_pickup_summary), btrim(p_destination_summary),
      btrim(p_pickup), btrim(p_destination), p_direction,
      extract(epoch from p_starts_at), extract(epoch from p_ends_at), p_timezone,
      (select jsonb_agg(id order by id) from unnest(p_child_ids) id),
      (select jsonb_agg(id order by id) from unnest(p_invited_family_ids) id)
    )::text, 'sha256');
  else
    v_digest := extensions.digest(jsonb_build_array(
      p_family_id, p_circle_id, btrim(p_pickup_summary), btrim(p_destination_summary),
      btrim(p_pickup), btrim(p_destination), p_direction,
      extract(epoch from p_starts_at), extract(epoch from p_ends_at), p_timezone,
      (select jsonb_agg(id order by id) from unnest(p_child_ids) id),
      (select jsonb_agg(id order by id) from unnest(p_invited_family_ids) id),
      p_multi_stop_pickup, p_multi_stop_dropoff,
      v_pickup_stop_lbl, v_pickup_stop_addr,
      v_dropoff_stop_lbl, v_dropoff_stop_addr
    )::text, 'sha256');
  end if;

  select * into v_existing from public.rides where id = p_id for update;
  if found then
    if v_existing.created_by <> v_actor or v_existing.creator_family_id <> p_family_id then
      raise exception 'unavailable' using errcode = 'PT404';
    end if;
    if v_existing.creation_digest <> v_digest then
      raise exception 'duplicate_key' using errcode = 'PT409';
    end if;
    return p_id;
  end if;

  insert into public.rides(
    id, circle_id, creator_family_id, created_by,
    pickup_summary, destination_summary, direction,
    starts_at, ends_at, timezone, creation_digest,
    multi_stop_pickup, multi_stop_dropoff
  ) values (
    p_id, p_circle_id, p_family_id, v_actor,
    btrim(p_pickup_summary), btrim(p_destination_summary), p_direction,
    p_starts_at, p_ends_at, p_timezone, v_digest,
    p_multi_stop_pickup, p_multi_stop_dropoff
  );
  insert into public.ride_locations values(p_id, btrim(p_pickup), btrim(p_destination));
  insert into public.ride_families(ride_id, circle_id, family_id, status, responded_at)
    values(p_id, p_circle_id, p_family_id, 'joined', now());
  insert into public.ride_families(ride_id, circle_id, family_id, status)
    select p_id, p_circle_id, id, 'invited' from unnest(p_invited_family_ids) id;
  perform pool_private.replace_ride_riders(p_id, p_family_id, p_child_ids);

  if p_multi_stop_pickup and v_pickup_stop_addr is not null then
    insert into public.ride_stops(ride_id, stop_order, kind, family_id, child_id, label, address)
    values (
      p_id, 1, 'pickup', p_family_id, null,
      coalesce(v_pickup_stop_lbl, btrim(p_pickup_summary)),
      v_pickup_stop_addr
    );
  end if;
  if p_multi_stop_dropoff and v_dropoff_stop_addr is not null then
    insert into public.ride_stops(ride_id, stop_order, kind, family_id, child_id, label, address)
    values (
      p_id, 1, 'dropoff', p_family_id, null,
      coalesce(v_dropoff_stop_lbl, btrim(p_destination_summary)),
      v_dropoff_stop_addr
    );
  end if;
  return p_id;
end
$$;

create function public.create_ride(
  p_id uuid,
  p_family_id uuid,
  p_circle_id uuid,
  p_pickup_summary text,
  p_destination_summary text,
  p_pickup text,
  p_destination text,
  p_direction text,
  p_starts_at timestamptz,
  p_ends_at timestamptz,
  p_timezone text,
  p_child_ids uuid[],
  p_invited_family_ids uuid[],
  p_multi_stop_pickup boolean default false,
  p_multi_stop_dropoff boolean default false,
  p_pickup_stop_label text default null,
  p_pickup_stop_address text default null,
  p_dropoff_stop_label text default null,
  p_dropoff_stop_address text default null
) returns uuid
language sql security invoker set search_path = '' as $$
  select pool_private.create_ride(
    p_id, p_family_id, p_circle_id,
    p_pickup_summary, p_destination_summary,
    p_pickup, p_destination, p_direction,
    p_starts_at, p_ends_at, p_timezone,
    p_child_ids, p_invited_family_ids,
    p_multi_stop_pickup, p_multi_stop_dropoff,
    p_pickup_stop_label, p_pickup_stop_address,
    p_dropoff_stop_label, p_dropoff_stop_address
  )
$$;

-- Enable/disable multi-stop pickup or drop-off on an open ride.
create function pool_private.set_ride_multi_stop(
  p_ride_id uuid,
  p_family_id uuid,
  p_multi_stop_pickup boolean,
  p_multi_stop_dropoff boolean
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_ride public.rides := pool_private.lock_own_ride(p_ride_id, p_family_id);
  v_is_creator boolean;
begin
  if p_multi_stop_pickup is null or p_multi_stop_dropoff is null then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  if not pool_private.participates(p_ride_id, p_family_id) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  if v_ride.cancelled_at is not null then
    raise exception 'stale_or_cancelled' using errcode = 'PT409';
  end if;
  if exists(select 1 from public.ride_trips where ride_id = p_ride_id) then
    raise exception 'trip_frozen' using errcode = 'PT423';
  end if;

  v_is_creator := v_ride.created_by = v_actor and v_ride.creator_family_id = p_family_id;

  if v_ride.multi_stop_pickup and not p_multi_stop_pickup then
    if not v_is_creator then
      raise exception 'unavailable' using errcode = 'PT404';
    end if;
    if exists(select 1 from public.ride_stops where ride_id = p_ride_id and kind = 'pickup' and family_id <> p_family_id) then
      raise exception 'other_family_stops_exist' using errcode = 'PT409';
    end if;
    delete from public.ride_stops where ride_id = p_ride_id and kind = 'pickup';
  end if;

  if v_ride.multi_stop_dropoff and not p_multi_stop_dropoff then
    if not v_is_creator then
      raise exception 'unavailable' using errcode = 'PT404';
    end if;
    if exists(select 1 from public.ride_stops where ride_id = p_ride_id and kind = 'dropoff' and family_id <> p_family_id) then
      raise exception 'other_family_stops_exist' using errcode = 'PT409';
    end if;
    delete from public.ride_stops where ride_id = p_ride_id and kind = 'dropoff';
  end if;

  update public.rides
  set multi_stop_pickup = p_multi_stop_pickup,
      multi_stop_dropoff = p_multi_stop_dropoff
  where id = p_ride_id;
end
$$;

create function public.set_ride_multi_stop(
  p_ride_id uuid,
  p_family_id uuid,
  p_multi_stop_pickup boolean,
  p_multi_stop_dropoff boolean
) returns void
language sql security invoker set search_path = '' as $$
  select pool_private.set_ride_multi_stop(
    p_ride_id, p_family_id, p_multi_stop_pickup, p_multi_stop_dropoff
  )
$$;

-- Joined family creates or updates its own pickup or drop-off stop (family-level or child-specific).
create function pool_private.save_ride_stop(
  p_ride_id uuid,
  p_family_id uuid,
  p_kind text,
  p_label text,
  p_address text,
  p_child_id uuid default null,
  p_enable_multi_stop boolean default true
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_ride public.rides := pool_private.lock_own_ride(p_ride_id, p_family_id);
  v_label text := nullif(btrim(p_label), '');
  v_address text := nullif(btrim(p_address), '');
  v_existing_id uuid;
  v_next_order integer;
  v_count integer;
begin
  if not pool_private.participates(p_ride_id, p_family_id) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  if v_ride.cancelled_at is not null then
    raise exception 'stale_or_cancelled' using errcode = 'PT409';
  end if;
  if exists(select 1 from public.ride_trips where ride_id = p_ride_id) then
    raise exception 'trip_frozen' using errcode = 'PT423';
  end if;
  if p_kind is null or p_kind not in ('pickup', 'dropoff')
    or p_enable_multi_stop is null
    or v_label is null or length(v_label) > 80
    or v_address is null or length(v_address) > 300 then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  if p_child_id is not null and not exists (
    select 1 from public.ride_riders
    where ride_id = p_ride_id and family_id = p_family_id and child_id = p_child_id
  ) then
    raise exception 'invalid_riders' using errcode = 'PT400';
  end if;

  if p_kind = 'pickup' and not v_ride.multi_stop_pickup then
    if not p_enable_multi_stop then
      raise exception 'multi_stop_disabled' using errcode = 'PT409';
    end if;
    update public.rides set multi_stop_pickup = true where id = p_ride_id;
  elsif p_kind = 'dropoff' and not v_ride.multi_stop_dropoff then
    if not p_enable_multi_stop then
      raise exception 'multi_stop_disabled' using errcode = 'PT409';
    end if;
    update public.rides set multi_stop_dropoff = true where id = p_ride_id;
  end if;

  select id into v_existing_id
  from public.ride_stops
  where ride_id = p_ride_id
    and kind = p_kind
    and family_id = p_family_id
    and child_id is not distinct from p_child_id
  for update;

  if found then
    update public.ride_stops
    set label = v_label,
        address = v_address,
        updated_at = clock_timestamp()
    where id = v_existing_id;
    return v_existing_id;
  end if;

  select count(*)::integer, coalesce(max(stop_order), 0)::integer + 1
  into v_count, v_next_order
  from public.ride_stops
  where ride_id = p_ride_id and kind = p_kind;

  if v_count >= 50 then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  insert into public.ride_stops(ride_id, stop_order, kind, family_id, child_id, label, address)
  values (p_ride_id, v_next_order, p_kind, p_family_id, p_child_id, v_label, v_address)
  returning id into v_existing_id;

  return v_existing_id;
end
$$;

create function public.save_ride_stop(
  p_ride_id uuid,
  p_family_id uuid,
  p_kind text,
  p_label text,
  p_address text,
  p_child_id uuid default null,
  p_enable_multi_stop boolean default true
) returns uuid
language sql security invoker set search_path = '' as $$
  select pool_private.save_ride_stop(
    p_ride_id, p_family_id, p_kind, p_label, p_address, p_child_id, p_enable_multi_stop
  )
$$;

-- Joined family removes one of its own stops.
create function pool_private.remove_ride_stop(
  p_ride_id uuid,
  p_stop_id uuid
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_ride public.rides;
  v_stop public.ride_stops;
begin
  if p_ride_id is null or p_stop_id is null then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  v_ride := pool_private.lock_driver_ride(p_ride_id);
  select * into v_stop
  from public.ride_stops
  where id = p_stop_id and ride_id = p_ride_id
  for update;
  if not found or not pool_private.participates(p_ride_id, v_stop.family_id) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  if v_ride.cancelled_at is not null then
    raise exception 'stale_or_cancelled' using errcode = 'PT409';
  end if;
  if exists(select 1 from public.ride_trips where ride_id = p_ride_id) then
    raise exception 'trip_frozen' using errcode = 'PT423';
  end if;

  delete from public.ride_stops where id = p_stop_id;
  perform pool_private.compact_ride_stops(p_ride_id, v_stop.kind);
end
$$;

create function public.remove_ride_stop(
  p_ride_id uuid,
  p_stop_id uuid
) returns void
language sql security invoker set search_path = '' as $$
  select pool_private.remove_ride_stop(p_ride_id, p_stop_id)
$$;

-- Ride creator or confirmed driver manually or explicitly reorders stops for a kind.
create function pool_private.reorder_ride_stops(
  p_ride_id uuid,
  p_kind text,
  p_stop_ids uuid[]
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_ride public.rides;
  v_expected_count integer;
  v_matched_count integer;
begin
  if p_ride_id is null or p_kind is null or p_kind not in ('pickup', 'dropoff')
    or p_stop_ids is null or cardinality(p_stop_ids) = 0 or cardinality(p_stop_ids) > 50
    or cardinality(p_stop_ids) <> (select count(distinct id) from unnest(p_stop_ids) id) then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  v_ride := pool_private.lock_driver_ride(p_ride_id);
  if not pool_private.can_reorder_ride_stops(v_ride, v_actor) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  if v_ride.cancelled_at is not null then
    raise exception 'stale_or_cancelled' using errcode = 'PT409';
  end if;
  if exists(select 1 from public.ride_trips where ride_id = p_ride_id) then
    raise exception 'trip_frozen' using errcode = 'PT423';
  end if;

  select count(*)::integer into v_expected_count
  from public.ride_stops
  where ride_id = p_ride_id and kind = p_kind;

  select count(*)::integer into v_matched_count
  from public.ride_stops
  where ride_id = p_ride_id and kind = p_kind and id = any(p_stop_ids);

  if v_expected_count <> cardinality(p_stop_ids) or v_matched_count <> cardinality(p_stop_ids) then
    raise exception 'stale_stops' using errcode = 'PT409';
  end if;

  update public.ride_stops s
  set stop_order = desired.ord::integer,
      updated_at = clock_timestamp()
  from unnest(p_stop_ids) with ordinality as desired(id, ord)
  where s.id = desired.id and s.ride_id = p_ride_id and s.kind = p_kind;
end
$$;

create function public.reorder_ride_stops(
  p_ride_id uuid,
  p_kind text,
  p_stop_ids uuid[]
) returns void
language sql security invoker set search_path = '' as $$
  select pool_private.reorder_ride_stops(p_ride_id, p_kind, p_stop_ids)
$$;

-- Minimal routing-only snapshot for server-side stop order suggestion.
-- Returns ONLY stop UUIDs, stop_order, street addresses, and ride anchor address:
-- never child names, family names, or user IDs.
create function pool_private.ride_stops_optimization_context(
  p_ride_id uuid,
  p_kind text,
  p_reserve boolean default false
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_ride public.rides;
  v_checked_at timestamptz := clock_timestamp();
  v_stops jsonb;
  v_anchor text;
  v_retry_seconds integer := 0;
begin
  if p_ride_id is null or p_kind is null or p_kind not in ('pickup', 'dropoff')
    or p_reserve is null then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  select * into v_ride from public.rides where id = p_ride_id;
  if not found or not pool_private.can_reorder_ride_stops(v_ride, v_actor) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  if v_ride.cancelled_at is not null then
    raise exception 'stale_or_cancelled' using errcode = 'PT409';
  end if;
  if exists(select 1 from public.ride_trips where ride_id = p_ride_id) then
    raise exception 'trip_frozen' using errcode = 'PT423';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', s.id,
    'stopOrder', s.stop_order,
    'address', s.address
  ) order by s.stop_order, s.id), '[]'::jsonb)
  into v_stops
  from public.ride_stops s
  where s.ride_id = p_ride_id and s.kind = p_kind;

  if p_kind = 'pickup' then
    select l.destination into v_anchor from public.ride_locations l where l.ride_id = p_ride_id;
  else
    select l.pickup into v_anchor from public.ride_locations l where l.ride_id = p_ride_id;
  end if;

  if p_reserve and jsonb_array_length(v_stops) >= 2 and jsonb_array_length(v_stops) <= 11 then
    insert into pool_private.ride_stop_optimize_limits as limits (ride_id, user_id, kind, next_at)
    values (p_ride_id, v_actor, p_kind, v_checked_at + interval '15 seconds')
    on conflict (ride_id, user_id, kind) do update set next_at = excluded.next_at
      where limits.next_at <= v_checked_at;
    if not found then
      select greatest(1, ceil(extract(epoch from (next_at - clock_timestamp())))::integer)
      into v_retry_seconds
      from pool_private.ride_stop_optimize_limits
      where ride_id = p_ride_id and user_id = v_actor and kind = p_kind;
      v_stops := '[]'::jsonb;
      v_anchor := null;
    end if;
  end if;

  return jsonb_build_object(
    'kind', p_kind,
    'anchor', v_anchor,
    'stops', v_stops,
    'retryAfterSeconds', coalesce(v_retry_seconds, 0)
  );
end
$$;

create function public.ride_stops_optimization_context(
  p_ride_id uuid,
  p_kind text,
  p_reserve boolean default false
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.ride_stops_optimization_context(p_ride_id, p_kind, p_reserve)
$$;

revoke all on function
  pool_private.compact_ride_stops(uuid, text),
  pool_private.can_reorder_ride_stops(public.rides, uuid),
  pool_private.prune_ride_stops_on_circle_removal(),
  pool_private.create_ride(uuid, uuid, uuid, text, text, text, text, text, timestamptz, timestamptz, text, uuid[], uuid[], boolean, boolean, text, text, text, text),
  public.create_ride(uuid, uuid, uuid, text, text, text, text, text, timestamptz, timestamptz, text, uuid[], uuid[], boolean, boolean, text, text, text, text),
  pool_private.set_ride_multi_stop(uuid, uuid, boolean, boolean),
  public.set_ride_multi_stop(uuid, uuid, boolean, boolean),
  pool_private.save_ride_stop(uuid, uuid, text, text, text, uuid, boolean),
  public.save_ride_stop(uuid, uuid, text, text, text, uuid, boolean),
  pool_private.remove_ride_stop(uuid, uuid),
  public.remove_ride_stop(uuid, uuid),
  pool_private.reorder_ride_stops(uuid, text, uuid[]),
  public.reorder_ride_stops(uuid, text, uuid[]),
  pool_private.ride_stops_optimization_context(uuid, text, boolean),
  public.ride_stops_optimization_context(uuid, text, boolean)
from public, anon, authenticated;

grant execute on function
  pool_private.create_ride(uuid, uuid, uuid, text, text, text, text, text, timestamptz, timestamptz, text, uuid[], uuid[], boolean, boolean, text, text, text, text),
  public.create_ride(uuid, uuid, uuid, text, text, text, text, text, timestamptz, timestamptz, text, uuid[], uuid[], boolean, boolean, text, text, text, text),
  pool_private.set_ride_multi_stop(uuid, uuid, boolean, boolean),
  public.set_ride_multi_stop(uuid, uuid, boolean, boolean),
  pool_private.save_ride_stop(uuid, uuid, text, text, text, uuid, boolean),
  public.save_ride_stop(uuid, uuid, text, text, text, uuid, boolean),
  pool_private.remove_ride_stop(uuid, uuid),
  public.remove_ride_stop(uuid, uuid),
  pool_private.reorder_ride_stops(uuid, text, uuid[]),
  public.reorder_ride_stops(uuid, text, uuid[]),
  pool_private.ride_stops_optimization_context(uuid, text, boolean),
  public.ride_stops_optimization_context(uuid, text, boolean)
to authenticated;
