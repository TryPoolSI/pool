-- Recurring ride series and team schedule import batches.
-- Materializes standard public.rides rows so R4-R7 confirmations, swaps,
-- handoffs, maps, and notifications work uniformly on every occurrence.

create table public.ride_series (
  id uuid primary key,
  circle_id uuid not null references public.circles(id),
  creator_family_id uuid not null references public.families(id),
  created_by uuid not null references auth.users(id),
  title text not null check (length(btrim(title)) between 1 and 80),
  source_kind text not null check (source_kind in ('weekly', 'import')),
  timezone text not null check (length(btrim(timezone)) between 1 and 100),
  creation_digest bytea not null check (octet_length(creation_digest) = 32),
  created_at timestamptz not null default now(),
  foreign key (circle_id, creator_family_id) references public.circle_families(circle_id, family_id),
  foreign key (creator_family_id, created_by) references public.family_members(family_id, user_id),
  unique (id, circle_id)
);

create trigger ride_series_timezone
  before insert or update on public.ride_series
  for each row execute function pool_private.valid_ride_timezone();

alter table public.rides
  add column series_id uuid references public.ride_series(id);

create index rides_series_idx
  on public.rides (series_id, starts_at, id)
  where series_id is not null;

create function pool_private.can_read_series(p_series uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.rides r
    join public.ride_families rf on rf.ride_id = r.id
    where r.series_id = p_series
      and rf.status in ('invited', 'joined')
      and pool_private.member_of(rf.family_id)
      and pool_private.ride_family_active(r.circle_id, rf.family_id)
  )
$$;

alter table public.ride_series enable row level security;
revoke all on public.ride_series from public, anon, authenticated;
grant select on public.ride_series to authenticated;

create policy ride_series_read on public.ride_series
  for select to authenticated
  using (pool_private.can_read_series(id));

create function pool_private.create_ride_series(
  p_series_id uuid,
  p_family_id uuid,
  p_circle_id uuid,
  p_title text,
  p_source_kind text,
  p_timezone text,
  p_child_ids uuid[],
  p_invited_family_ids uuid[],
  p_occurrences jsonb
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_title text := btrim(coalesce(p_title, ''));
  v_existing public.ride_series;
  v_digest bytea;
  v_count integer;
  v_occ jsonb;
  v_occ_id uuid;
  v_direction text;
  v_pickup_summary text;
  v_destination_summary text;
  v_pickup text;
  v_destination text;
  v_starts_at timestamptz;
  v_ends_at timestamptz;
  v_ride_digest bytea;
  v_seen_ids uuid[] := '{}';
  v_ride_ids uuid[];
  v_canonical jsonb := '[]'::jsonb;
begin
  if p_series_id is null or p_family_id is null or p_circle_id is null
    or length(v_title) not between 1 and 80
    or p_source_kind is null or p_source_kind not in ('weekly', 'import')
    or p_timezone is null or length(btrim(p_timezone)) not between 1 and 100
    or p_invited_family_ids is null or cardinality(p_invited_family_ids) > 50
    or cardinality(p_invited_family_ids) <> (select count(distinct id) from unnest(p_invited_family_ids) id)
    or p_family_id = any(p_invited_family_ids)
    or p_occurrences is null or jsonb_typeof(p_occurrences) <> 'array' then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  v_count := jsonb_array_length(p_occurrences);
  if v_count not between 1 and 60 then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  perform 1 from public.families where id = any(array_append(p_invited_family_ids, p_family_id)) order by id for update;
  perform 1 from public.circles where id = p_circle_id for update;

  if not pool_private.member_of(p_family_id)
    or not pool_private.ride_family_active(p_circle_id, p_family_id) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  if exists (
    select 1 from unnest(p_invited_family_ids) id
    where not pool_private.ride_family_active(p_circle_id, id)
  ) then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  perform pool_private.validate_own_riders(p_family_id, p_child_ids, true);

  for v_occ in select value from jsonb_array_elements(p_occurrences) loop
    if jsonb_typeof(v_occ) <> 'object' then
      raise exception 'validation' using errcode = 'PT400';
    end if;
    begin
      v_occ_id := (v_occ->>'id')::uuid;
      v_starts_at := (v_occ->>'starts_at')::timestamptz;
      v_ends_at := (v_occ->>'ends_at')::timestamptz;
    exception when data_exception then
      raise exception 'validation' using errcode = 'PT400';
    end;
    v_direction := v_occ->>'direction';
    v_pickup_summary := btrim(coalesce(v_occ->>'pickup_summary', ''));
    v_destination_summary := btrim(coalesce(v_occ->>'destination_summary', ''));
    v_pickup := btrim(coalesce(v_occ->>'pickup', ''));
    v_destination := btrim(coalesce(v_occ->>'destination', ''));

    if v_occ_id is null or v_occ_id = any(v_seen_ids)
      or v_direction is null or v_direction not in ('outbound', 'return')
      or length(v_pickup_summary) not between 1 and 80
      or length(v_destination_summary) not between 1 and 80
      or length(v_pickup) not between 1 and 300
      or length(v_destination) not between 1 and 300
      or v_pickup = v_destination
      or v_starts_at is null or v_ends_at is null
      or not isfinite(v_starts_at) or not isfinite(v_ends_at)
      or v_ends_at <= v_starts_at then
      raise exception 'validation' using errcode = 'PT400';
    end if;

    v_seen_ids := array_append(v_seen_ids, v_occ_id);
    v_canonical := v_canonical || jsonb_build_array(
      jsonb_build_object(
        'id', v_occ_id,
        'direction', v_direction,
        'pickup_summary', v_pickup_summary,
        'destination_summary', v_destination_summary,
        'pickup', v_pickup,
        'destination', v_destination,
        'starts_at', extract(epoch from v_starts_at),
        'ends_at', extract(epoch from v_ends_at)
      )
    );
  end loop;

  v_digest := extensions.digest(
    jsonb_build_array(
      p_family_id,
      p_circle_id,
      v_title,
      p_source_kind,
      p_timezone,
      (select jsonb_agg(id order by id) from unnest(p_child_ids) id),
      (select jsonb_agg(id order by id) from unnest(p_invited_family_ids) id),
      v_canonical
    )::text,
    'sha256'
  );

  select * into v_existing from public.ride_series where id = p_series_id for update;
  if found then
    if v_existing.created_by <> v_actor or v_existing.creator_family_id <> p_family_id then
      raise exception 'unavailable' using errcode = 'PT404';
    end if;
    if v_existing.creation_digest <> v_digest then
      raise exception 'duplicate_key' using errcode = 'PT409';
    end if;
    select coalesce(array_agg(r.id order by r.starts_at, r.id), '{}')
    into v_ride_ids
    from public.rides r
    where r.series_id = p_series_id;

    return jsonb_build_object(
      'series_id', p_series_id,
      'ride_ids', to_jsonb(v_ride_ids),
      'count', coalesce(array_length(v_ride_ids, 1), 0)
    );
  end if;

  insert into public.ride_series (
    id, circle_id, creator_family_id, created_by, title, source_kind, timezone, creation_digest
  ) values (
    p_series_id, p_circle_id, p_family_id, v_actor, v_title, p_source_kind, p_timezone, v_digest
  );

  for v_occ in select value from jsonb_array_elements(p_occurrences) loop
    v_occ_id := (v_occ->>'id')::uuid;
    v_direction := v_occ->>'direction';
    v_pickup_summary := btrim(v_occ->>'pickup_summary');
    v_destination_summary := btrim(v_occ->>'destination_summary');
    v_pickup := btrim(v_occ->>'pickup');
    v_destination := btrim(v_occ->>'destination');
    v_starts_at := (v_occ->>'starts_at')::timestamptz;
    v_ends_at := (v_occ->>'ends_at')::timestamptz;

    v_ride_digest := extensions.digest(
      jsonb_build_array(
        p_family_id, p_circle_id, v_pickup_summary, v_destination_summary,
        v_pickup, v_destination, v_direction,
        extract(epoch from v_starts_at), extract(epoch from v_ends_at), p_timezone,
        (select jsonb_agg(id order by id) from unnest(p_child_ids) id),
        (select jsonb_agg(id order by id) from unnest(p_invited_family_ids) id)
      )::text,
      'sha256'
    );

    if exists (select 1 from public.rides where id = v_occ_id) then
      raise exception 'duplicate_key' using errcode = 'PT409';
    end if;

    insert into public.rides (
      id, circle_id, creator_family_id, created_by,
      pickup_summary, destination_summary, direction,
      starts_at, ends_at, timezone, creation_digest, series_id
    ) values (
      v_occ_id, p_circle_id, p_family_id, v_actor,
      v_pickup_summary, v_destination_summary, v_direction,
      v_starts_at, v_ends_at, p_timezone, v_ride_digest, p_series_id
    );

    insert into public.ride_locations values (v_occ_id, v_pickup, v_destination);
    insert into public.ride_families (ride_id, circle_id, family_id, status, responded_at)
      values (v_occ_id, p_circle_id, p_family_id, 'joined', now());
    insert into public.ride_families (ride_id, circle_id, family_id, status)
      select v_occ_id, p_circle_id, id, 'invited'
      from unnest(p_invited_family_ids) id;

    perform pool_private.replace_ride_riders(v_occ_id, p_family_id, p_child_ids);
  end loop;

  select coalesce(array_agg(r.id order by r.starts_at, r.id), '{}')
  into v_ride_ids
  from public.rides r
  where r.series_id = p_series_id;

  return jsonb_build_object(
    'series_id', p_series_id,
    'ride_ids', to_jsonb(v_ride_ids),
    'count', coalesce(array_length(v_ride_ids, 1), 0)
  );
end $$;

create function pool_private.ride_series_for_ride(p_ride_id uuid)
returns table(series_id uuid, title text)
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
begin
  if p_ride_id is null then
    return;
  end if;
  return query
  select s.id, s.title
  from public.rides r
  join public.ride_series s on s.id = r.series_id
  where r.id = p_ride_id
    and (
      exists (
        select 1 from public.ride_families rf
        where rf.ride_id = r.id
          and rf.status in ('invited', 'joined')
          and pool_private.member_of(rf.family_id)
          and pool_private.ride_family_active(r.circle_id, rf.family_id)
      )
      or exists (
        select 1 from public.driver_assignments a
        join public.driver_proposals p on p.id = a.proposal_id
        where a.ride_id = r.id and a.driver_id = v_actor
          and pool_private.driver_is_member(r.circle_id, p.driver_family_id, v_actor)
      )
      or exists (
        select 1 from public.driver_proposals p
        where p.ride_id = r.id and p.driver_id = v_actor and p.status = 'pending'
          and pool_private.driver_is_member(r.circle_id, p.driver_family_id, v_actor)
      )
    )
  limit 1;
end $$;

create function pool_private.ride_series_detail(p_series_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_series public.ride_series;
  v_circle_name text;
  v_family_id uuid;
  v_rides jsonb;
begin
  if p_series_id is null then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  select * into v_series from public.ride_series where id = p_series_id;
  if not found then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  select rf.family_id into v_family_id
  from public.rides r
  join public.ride_families rf on rf.ride_id = r.id
  where r.series_id = p_series_id
    and rf.status in ('invited', 'joined')
    and pool_private.member_of(rf.family_id)
    and pool_private.ride_family_active(r.circle_id, rf.family_id)
  order by (rf.family_id = v_series.creator_family_id) desc, rf.family_id
  limit 1;

  if v_family_id is null then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  select c.name into v_circle_name from public.circles c where c.id = v_series.circle_id;

  select coalesce(jsonb_agg(
    jsonb_build_object(
      'id', r.id,
      'direction', r.direction,
      'pickup_summary', r.pickup_summary,
      'destination_summary', r.destination_summary,
      'starts_at', r.starts_at,
      'ends_at', r.ends_at,
      'timezone', r.timezone,
      'revision', r.revision,
      'cancelled_at', r.cancelled_at,
      'offer_status', coalesce(rf.status, 'withdrawn'),
      'started', case when access.allowed then t.ride_id is not null else false end,
      'completed', case when access.allowed then t.completed_at is not null else false end,
      'driver_name', case when access.allowed then drv.display_name else null end
    )
    order by r.starts_at, r.id
  ), '[]'::jsonb)
  into v_rides
  from public.rides r
  left join public.ride_families rf on rf.ride_id = r.id and rf.family_id = v_family_id
  cross join lateral (
    select (
      coalesce(rf.status in ('invited', 'joined'), false)
      or pool_private.confirmed_driver(r.id)
      or exists (
        select 1 from public.driver_proposals p
        where p.ride_id = r.id
          and p.driver_id = v_actor
          and p.status = 'pending'
          and pool_private.driver_is_member(r.circle_id, p.driver_family_id, v_actor)
      )
    ) as allowed
  ) access
  left join public.ride_trips t on t.ride_id = r.id and access.allowed
  left join lateral (
    select prof.display_name
    from public.driver_assignments a
    join public.profiles prof on prof.id = a.driver_id
    where access.allowed
      and a.ride_id = r.id
      and (a.released_at is null or a.id = t.assignment_id)
    order by (a.released_at is null) desc
    limit 1
  ) drv on true
  where r.series_id = p_series_id;

  return jsonb_build_object(
    'id', v_series.id,
    'title', v_series.title,
    'source_kind', v_series.source_kind,
    'circle_id', v_series.circle_id,
    'circle_name', coalesce(v_circle_name, ''),
    'timezone', v_series.timezone,
    'created_at', v_series.created_at,
    'family_id', v_family_id,
    'is_creator', (
      v_series.created_by = v_actor
      and v_series.creator_family_id = v_family_id
      and pool_private.member_of(v_series.creator_family_id)
      and pool_private.ride_family_active(v_series.circle_id, v_series.creator_family_id)
    ),
    'rides', v_rides
  );
end $$;

create function pool_private.series_ride_families(p_series uuid, p_extra uuid) returns uuid[]
language sql stable set search_path = '' as $$
  select coalesce(array_agg(family_id order by family_id), '{}'::uuid[]) from (
    select rf.family_id
    from public.rides r
    join public.ride_families rf on rf.ride_id = r.id
    where r.series_id = p_series
    union
    select dp.driver_family_id
    from public.rides r
    join public.driver_proposals dp on dp.ride_id = r.id
    where r.series_id = p_series and dp.status in ('pending', 'confirmed')
    union
    select q.adult_family_id
    from public.rides r
    join public.ride_handoffs h on h.ride_id = r.id
    join public.ride_handoff_requests q on q.id = h.external_request_id
    where r.series_id = p_series
    union
    select p_extra where p_extra is not null
  ) roots
$$;

create function pool_private.respond_to_series_invitations(
  p_series_id uuid,
  p_family_id uuid,
  p_accept boolean,
  p_child_ids uuid[],
  p_ride_ids uuid[] default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_series public.ride_series;
  v_roots uuid[];
  v_ride record;
  v_updated uuid[] := '{}';
  v_skipped integer := 0;
  v_requested_count integer := 0;
begin
  perform pool_private.require_actor();

  if p_series_id is null or p_family_id is null or p_accept is null
    or p_child_ids is null or (not p_accept and cardinality(p_child_ids) <> 0) then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  if p_ride_ids is not null then
    if cardinality(p_ride_ids) = 0 or cardinality(p_ride_ids) > 60
      or cardinality(p_ride_ids) <> (select count(distinct id) from unnest(p_ride_ids) id) then
      raise exception 'validation' using errcode = 'PT400';
    end if;
    v_requested_count := cardinality(p_ride_ids);
  end if;

  v_roots := pool_private.series_ride_families(p_series_id, p_family_id);
  perform 1 from public.families where id = any(v_roots) order by id for update;
  select * into v_series from public.ride_series where id = p_series_id;
  if not found then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  perform 1 from public.circles where id = v_series.circle_id for update;
  if v_roots is distinct from pool_private.series_ride_families(p_series_id, p_family_id) then
    raise exception 'stale_handoff' using errcode = 'PT409';
  end if;

  if not pool_private.member_of(p_family_id)
    or not pool_private.ride_family_active(v_series.circle_id, p_family_id) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  if not exists (
    select 1 from public.rides r
    join public.ride_families rf on rf.ride_id = r.id
    where r.series_id = p_series_id and rf.family_id = p_family_id
  ) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  perform pool_private.validate_own_riders(p_family_id, p_child_ids, p_accept);

  for v_ride in
    select r.id, r.revision, r.cancelled_at, rf.status,
      exists (select 1 from public.ride_trips t where t.ride_id = r.id) as started
    from public.rides r
    join public.ride_families rf on rf.ride_id = r.id and rf.family_id = p_family_id
    where r.series_id = p_series_id
      and (p_ride_ids is null or r.id = any(p_ride_ids))
    order by r.id
    for update of r
  loop
    if v_ride.status = 'invited' and v_ride.cancelled_at is null and not v_ride.started then
      perform pool_private.respond_to_ride_invitation(
        v_ride.id, p_family_id, v_ride.revision, p_accept, p_child_ids
      );
      v_updated := array_append(v_updated, v_ride.id);
    else
      v_skipped := v_skipped + 1;
    end if;
  end loop;

  if p_ride_ids is not null then
    v_skipped := greatest(v_skipped, v_requested_count - coalesce(array_length(v_updated, 1), 0));
  end if;

  return jsonb_build_object(
    'series_id', p_series_id,
    'updated_count', coalesce(array_length(v_updated, 1), 0),
    'skipped_count', v_skipped,
    'ride_ids', to_jsonb(v_updated)
  );
end $$;

create function pool_private.cancel_series_rides(
  p_series_id uuid,
  p_family_id uuid,
  p_from_at timestamptz default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_series public.ride_series;
  v_roots uuid[];
  v_ride record;
  v_cancelled integer := 0;
  v_skipped integer := 0;
begin
  if p_series_id is null or p_family_id is null or (p_from_at is not null and not isfinite(p_from_at)) then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  v_roots := pool_private.series_ride_families(p_series_id, p_family_id);
  perform 1 from public.families where id = any(v_roots) order by id for update;
  select * into v_series from public.ride_series where id = p_series_id;
  if not found then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  perform 1 from public.circles where id = v_series.circle_id for update;
  if v_roots is distinct from pool_private.series_ride_families(p_series_id, p_family_id) then
    raise exception 'stale_handoff' using errcode = 'PT409';
  end if;

  if v_series.created_by <> v_actor or v_series.creator_family_id <> p_family_id
    or not pool_private.member_of(p_family_id)
    or not pool_private.ride_family_active(v_series.circle_id, p_family_id) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  for v_ride in
    select r.id, r.revision, r.cancelled_at, r.created_by, r.creator_family_id,
      exists (select 1 from public.ride_trips t where t.ride_id = r.id) as started
    from public.rides r
    where r.series_id = p_series_id
      and (p_from_at is null or r.starts_at >= p_from_at)
    order by r.id
    for update of r
  loop
    if v_ride.cancelled_at is null and not v_ride.started
      and v_ride.created_by = v_actor and v_ride.creator_family_id = p_family_id then
      perform pool_private.cancel_ride(v_ride.id, p_family_id, v_ride.revision);
      v_cancelled := v_cancelled + 1;
    else
      v_skipped := v_skipped + 1;
    end if;
  end loop;

  return jsonb_build_object(
    'series_id', p_series_id,
    'cancelled_count', v_cancelled,
    'skipped_count', v_skipped
  );
end $$;

create function public.create_ride_series(
  p_series_id uuid,
  p_family_id uuid,
  p_circle_id uuid,
  p_title text,
  p_source_kind text,
  p_timezone text,
  p_child_ids uuid[],
  p_invited_family_ids uuid[],
  p_occurrences jsonb
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.create_ride_series(
    p_series_id, p_family_id, p_circle_id, p_title, p_source_kind,
    p_timezone, p_child_ids, p_invited_family_ids, p_occurrences
  )
$$;

create function public.ride_series_for_ride(p_ride_id uuid)
returns table(series_id uuid, title text)
language sql security invoker set search_path = '' as $$
  select * from pool_private.ride_series_for_ride(p_ride_id)
$$;

create function public.ride_series_detail(p_series_id uuid) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.ride_series_detail(p_series_id)
$$;

create function public.respond_to_series_invitations(
  p_series_id uuid,
  p_family_id uuid,
  p_accept boolean,
  p_child_ids uuid[],
  p_ride_ids uuid[] default null
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.respond_to_series_invitations(
    p_series_id, p_family_id, p_accept, p_child_ids, p_ride_ids
  )
$$;

create function public.cancel_series_rides(
  p_series_id uuid,
  p_family_id uuid,
  p_from_at timestamptz default null
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.cancel_series_rides(p_series_id, p_family_id, p_from_at)
$$;

revoke all on function
  pool_private.can_read_series(uuid),
  pool_private.series_ride_families(uuid, uuid),
  pool_private.create_ride_series(uuid, uuid, uuid, text, text, text, uuid[], uuid[], jsonb),
  pool_private.ride_series_for_ride(uuid),
  pool_private.ride_series_detail(uuid),
  pool_private.respond_to_series_invitations(uuid, uuid, boolean, uuid[], uuid[]),
  pool_private.cancel_series_rides(uuid, uuid, timestamptz),
  public.create_ride_series(uuid, uuid, uuid, text, text, text, uuid[], uuid[], jsonb),
  public.ride_series_for_ride(uuid),
  public.ride_series_detail(uuid),
  public.respond_to_series_invitations(uuid, uuid, boolean, uuid[], uuid[]),
  public.cancel_series_rides(uuid, uuid, timestamptz)
from public, anon, authenticated;

grant execute on function
  pool_private.can_read_series(uuid),
  pool_private.create_ride_series(uuid, uuid, uuid, text, text, text, uuid[], uuid[], jsonb),
  pool_private.ride_series_for_ride(uuid),
  pool_private.ride_series_detail(uuid),
  pool_private.respond_to_series_invitations(uuid, uuid, boolean, uuid[], uuid[]),
  pool_private.cancel_series_rides(uuid, uuid, timestamptz),
  public.create_ride_series(uuid, uuid, uuid, text, text, text, uuid[], uuid[], jsonb),
  public.ride_series_for_ride(uuid),
  public.ride_series_detail(uuid),
  public.respond_to_series_invitations(uuid, uuid, boolean, uuid[], uuid[]),
  public.cancel_series_rides(uuid, uuid, timestamptz)
to authenticated;
