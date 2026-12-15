-- Neutral circle driving balance view and batch driver sign-up.
-- Prior migrations remain immutable.

create function pool_private.circle_driving_balance(
  p_circle_id uuid,
  p_days integer default 30
)
returns table(
  family_id uuid,
  family_name text,
  completed_drives integer,
  upcoming_uncovered_rides integer,
  window_days integer
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cutoff timestamptz;
  v_uncovered integer;
begin
  perform pool_private.require_actor();
  if p_circle_id is null or p_days is null or p_days not in (30, 90) then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  if not pool_private.in_circle(p_circle_id) then
    raise exception 'not_found' using errcode = 'PT404';
  end if;

  v_cutoff := clock_timestamp() - make_interval(days => p_days);

  select count(*)::integer
  into v_uncovered
  from public.rides r
  where r.circle_id = p_circle_id
    and r.cancelled_at is null
    and r.starts_at > clock_timestamp()
    and exists (
      select 1 from public.ride_riders rr where rr.ride_id = r.id
    )
    and not exists (
      select 1 from public.ride_families rf
      where rf.ride_id = r.id
        and rf.status = 'joined'
        and not pool_private.ride_family_active(r.circle_id, rf.family_id)
    )
    and not exists (
      select 1 from public.ride_trips t where t.ride_id = r.id
    )
    and not exists (
      select 1 from public.driver_assignments a
      where a.ride_id = r.id and a.released_at is null
    )
    and not exists (
      select 1 from public.driver_proposals p
      where p.ride_id = r.id
        and p.status = 'pending'
        and p.deadline > clock_timestamp()
    );

  -- Alphabetical family order keeps the view neutral: no rankings, scores,
  -- percentages, or badges.
  return query
    select
      f.id as family_id,
      f.name as family_name,
      coalesce(completed.drive_count, 0)::integer as completed_drives,
      v_uncovered as upcoming_uncovered_rides,
      p_days as window_days
    from public.circle_families cf
    join public.families f on f.id = cf.family_id
    left join (
      select
        p.driver_family_id as family_id,
        count(*)::integer as drive_count
      from public.ride_trips t
      join public.rides r on r.id = t.ride_id
      join public.driver_assignments a on a.id = t.assignment_id
      join public.driver_proposals p on p.id = a.proposal_id
      where r.circle_id = p_circle_id
        and t.completed_at is not null
        and t.completed_at >= v_cutoff
      group by p.driver_family_id
    ) completed on completed.family_id = cf.family_id
    where cf.circle_id = p_circle_id
      and cf.removed_at is null
    order by lower(f.name), f.name, f.id;
end $$;

create function public.circle_driving_balance(
  p_circle_id uuid,
  p_days integer default 30
)
returns table(
  family_id uuid,
  family_name text,
  completed_drives integer,
  upcoming_uncovered_rides integer,
  window_days integer
)
language sql
security invoker
set search_path = ''
as $$
  select * from pool_private.circle_driving_balance(p_circle_id, p_days)
$$;

create function pool_private.claim_open_drives(
  p_ride_ids uuid[],
  p_ride_revisions integer[],
  p_vehicle_id uuid,
  p_vehicle_version integer,
  p_restraints boolean
)
returns table(
  ride_id uuid,
  status text,
  reason text,
  proposal_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_family_id uuid;
  v_locked_families uuid[];
  v_vehicle public.vehicles;
  v_ride public.rides;
  v_item record;
  v_proposal_id uuid;
  v_results jsonb := '{}'::jsonb;
  v_entry jsonb;
  v_errcode text;
  v_message text;
begin
  if p_ride_ids is null
    or p_ride_revisions is null
    or cardinality(p_ride_ids) = 0
    or cardinality(p_ride_ids) > 100
    or cardinality(p_ride_revisions) <> cardinality(p_ride_ids)
    or p_vehicle_id is null
    or p_vehicle_version is null
    or p_vehicle_version < 1
    or p_restraints is null
    or exists (select 1 from unnest(p_ride_ids) x where x is null)
    or exists (select 1 from unnest(p_ride_revisions) x where x is null or x < 1)
    or cardinality(p_ride_ids) <> (select count(distinct x) from unnest(p_ride_ids) x)
  then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  select fm.family_id
  into v_family_id
  from public.family_members fm
  where fm.user_id = v_actor and fm.removed_at is null
  limit 1;

  if v_family_id is null then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  if not p_restraints then
    raise exception 'restraints_required' using errcode = 'PT422';
  end if;

  -- Check vehicle ownership and version up front before iterating rides.
  select * into v_vehicle
  from public.vehicles v
  where v.id = p_vehicle_id;

  if not found or v_vehicle.driver_id <> v_actor or v_vehicle.retired_at is not null then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  if v_vehicle.version <> p_vehicle_version then
    raise exception 'stale_vehicle' using errcode = 'PT409';
  end if;

  -- Acquire the union of participant family locks in deterministic order before
  -- taking any circle or ride locks so concurrent batch and single-ride callers
  -- cannot deadlock on family -> circle lock ordering.
  select coalesce(array_agg(fid order by fid), '{}'::uuid[])
  into v_locked_families
  from (
    select distinct fid
    from unnest(p_ride_ids) as u(ride_id)
    cross join lateral unnest(
      pool_private.practice_ride_families(u.ride_id, v_family_id)
    ) as fid
  ) families_to_lock;

  perform 1
  from public.families f
  where f.id = any(v_locked_families)
  order by f.id
  for update;

  perform 1
  from public.circles c
  where c.id in (
    select distinct r.circle_id
    from public.rides r
    where r.id = any(p_ride_ids)
  )
  order by c.id
  for update;

  -- Lock rides in deterministic UUID order to prevent deadlocks between
  -- concurrent batch callers while preserving the caller's order in output.
  for v_item in
    select u.ride_id, rev.ride_revision
    from unnest(p_ride_ids) with ordinality as u(ride_id, ord)
    join unnest(p_ride_revisions) with ordinality as rev(ride_revision, ord)
      on rev.ord = u.ord
    order by u.ride_id
  loop
    v_proposal_id := gen_random_uuid();
    begin
      -- Never acquire a new family lock after circle locks are held; if a
      -- ride's participants changed concurrently, skip it as changed.
      if not (
        pool_private.practice_ride_families(v_item.ride_id, v_family_id)
        <@ v_locked_families
      ) then
        v_results := v_results || jsonb_build_object(
          v_item.ride_id::text,
          jsonb_build_object('status', 'skipped', 'reason', 'ride_changed', 'proposal_id', null)
        );
        continue;
      end if;

      v_ride := pool_private.lock_driver_ride(v_item.ride_id, v_family_id);
      if not pool_private.participates(v_item.ride_id, v_family_id) then
        raise exception 'unavailable' using errcode = 'PT404';
      end if;

      -- Re-check vehicle version and reviewed ride revision under the per-ride
      -- flow via offer_to_drive, which also validates seat capacity, conflicts,
      -- and race conditions.
      perform pool_private.offer_to_drive(
        v_proposal_id,
        v_item.ride_id,
        v_family_id,
        v_item.ride_revision,
        p_vehicle_id,
        p_vehicle_version,
        v_vehicle.passenger_seats,
        true
      );

      v_results := v_results || jsonb_build_object(
        v_item.ride_id::text,
        jsonb_build_object(
          'status', 'claimed',
          'reason', null,
          'proposal_id', v_proposal_id::text
        )
      );
    exception
      when others then
        get stacked diagnostics
          v_errcode = returned_sqlstate,
          v_message = message_text;

        if v_errcode = 'PT409' and v_message = 'already_assigned_or_pending' then
          v_results := v_results || jsonb_build_object(
            v_item.ride_id::text,
            jsonb_build_object('status', 'skipped', 'reason', 'already_covered', 'proposal_id', null)
          );
        elsif v_errcode = 'PT422' and v_message in ('insufficient_seats', 'capacity_or_restraints') then
          v_results := v_results || jsonb_build_object(
            v_item.ride_id::text,
            jsonb_build_object('status', 'skipped', 'reason', 'insufficient_seats', 'proposal_id', null)
          );
        elsif v_errcode = 'PT424' or v_errcode = '23P01' then
          v_results := v_results || jsonb_build_object(
            v_item.ride_id::text,
            jsonb_build_object('status', 'skipped', 'reason', 'driver_unavailable', 'proposal_id', null)
          );
        elsif v_errcode = 'PT410' then
          v_results := v_results || jsonb_build_object(
            v_item.ride_id::text,
            jsonb_build_object('status', 'skipped', 'reason', 'expired', 'proposal_id', null)
          );
        elsif v_errcode = 'PT409' and v_message = 'stale_or_cancelled' then
          v_results := v_results || jsonb_build_object(
            v_item.ride_id::text,
            jsonb_build_object(
              'status', 'skipped',
              'reason', case when v_ride.cancelled_at is not null then 'cancelled' else 'ride_changed' end,
              'proposal_id', null
            )
          );
        elsif v_errcode = 'PT423' then
          v_results := v_results || jsonb_build_object(
            v_item.ride_id::text,
            jsonb_build_object('status', 'skipped', 'reason', 'trip_started', 'proposal_id', null)
          );
        elsif v_errcode = 'PT422' and v_message = 'roster_not_ready' then
          v_results := v_results || jsonb_build_object(
            v_item.ride_id::text,
            jsonb_build_object('status', 'skipped', 'reason', 'roster_not_ready', 'proposal_id', null)
          );
        else
          -- Propagate authorization failures (PT404), stale vehicle (PT409),
          -- or unexpected errors so the whole batch rolls back safely.
          raise;
        end if;
    end;
  end loop;

  for v_item in
    select u.ride_id, u.ord
    from unnest(p_ride_ids) with ordinality as u(ride_id, ord)
    order by u.ord
  loop
    v_entry := v_results -> v_item.ride_id::text;
    ride_id := v_item.ride_id;
    status := v_entry ->> 'status';
    reason := v_entry ->> 'reason';
    proposal_id := (v_entry ->> 'proposal_id')::uuid;
    return next;
  end loop;
end $$;

create function public.claim_open_drives(
  p_ride_ids uuid[],
  p_ride_revisions integer[],
  p_vehicle_id uuid,
  p_vehicle_version integer,
  p_restraints boolean
)
returns table(
  ride_id uuid,
  status text,
  reason text,
  proposal_id uuid
)
language sql
security invoker
set search_path = ''
as $$
  select * from pool_private.claim_open_drives(
    p_ride_ids,
    p_ride_revisions,
    p_vehicle_id,
    p_vehicle_version,
    p_restraints
  )
$$;

revoke all on function
  pool_private.circle_driving_balance(uuid, integer),
  public.circle_driving_balance(uuid, integer),
  pool_private.claim_open_drives(uuid[], integer[], uuid, integer, boolean),
  public.claim_open_drives(uuid[], integer[], uuid, integer, boolean)
from public, anon, authenticated;

grant execute on function
  pool_private.circle_driving_balance(uuid, integer),
  public.circle_driving_balance(uuid, integer),
  pool_private.claim_open_drives(uuid[], integer[], uuid, integer, boolean),
  public.claim_open_drives(uuid[], integer[], uuid, integer, boolean)
to authenticated;
