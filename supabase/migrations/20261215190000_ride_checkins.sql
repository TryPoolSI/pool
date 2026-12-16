-- Ride-scoped quick check-ins and short day-of status notes.
-- Strictly readable and writable via pool_private SECURITY DEFINER + public SECURITY INVOKER RPCs
-- only by the confirmed driver and adults in joined families on that ride.

create table public.ride_checkins (
  id uuid primary key default gen_random_uuid(),
  ride_id uuid not null references public.rides(id) on delete cascade,
  author_id uuid not null references public.profiles(id),
  author_role text not null check (author_role in ('driver', 'guardian')),
  preset text not null check (
    preset in (
      'running_5_late',
      'running_10_late',
      'arrived_pickup',
      'arrived_dropoff',
      'custom_note'
    )
  ),
  note text check (
    note is null
    or (btrim(note) <> '' and char_length(note) <= 160)
  ),
  created_at timestamptz not null default clock_timestamp(),
  check (preset <> 'custom_note' or (note is not null and btrim(note) <> ''))
);

create index ride_checkins_ride_created
  on public.ride_checkins (ride_id, created_at asc, id asc);
create index ride_checkins_rate_limit
  on public.ride_checkins (ride_id, author_id, created_at desc);

alter table public.ride_checkins enable row level security;
revoke all on public.ride_checkins from public, anon, authenticated;

create function pool_private.ride_checkin_access(p_ride_id uuid, p_actor uuid)
returns table (
  is_driver boolean,
  is_joined_parent boolean,
  locked boolean,
  lock_reason text
)
language sql stable set search_path = '' as $$
  select
    coalesce(driver.allowed, false) as is_driver,
    coalesce(joined_parent.allowed, false) as is_joined_parent,
    (r.cancelled_at is not null or t.completed_at is not null) as locked,
    case
      when r.cancelled_at is not null then 'cancelled'
      when t.completed_at is not null then 'completed'
      else null
    end as lock_reason
  from public.rides r
  left join public.ride_trips t on t.ride_id = r.id
  left join lateral (
    select true as allowed
    from public.driver_assignments da
    join public.driver_proposals dp on dp.id = da.proposal_id
    where da.ride_id = r.id
      and da.driver_id = p_actor
      and pool_private.driver_is_member(r.circle_id, dp.driver_family_id, da.driver_id)
      and (
        (
          da.released_at is null
          and dp.status = 'confirmed'
          and da.ride_revision = r.revision
          and (t.ride_id is null or t.assignment_id = da.id)
        )
        or (
          da.id = t.assignment_id
          and t.completed_at is not null
        )
        or (
          da.release_reason = 'cancelled'
          and r.cancelled_at is not null
        )
      )
    limit 1
  ) driver on true
  left join lateral (
    select true as allowed
    from public.ride_families rf
    join public.family_members fm
      on fm.family_id = rf.family_id
      and fm.user_id = p_actor
      and fm.removed_at is null
    join public.circle_families cf
      on cf.circle_id = rf.circle_id
      and cf.family_id = rf.family_id
      and cf.removed_at is null
    where rf.ride_id = r.id
      and rf.status = 'joined'
      and exists (
        select 1 from public.ride_riders rr
        where rr.ride_id = rf.ride_id and rr.family_id = rf.family_id
      )
    limit 1
  ) joined_parent on true
  where r.id = p_ride_id
    and (coalesce(driver.allowed, false) or coalesce(joined_parent.allowed, false))
$$;

create function pool_private.ride_checkins(p_ride_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_access record;
  v_items jsonb;
  v_latest jsonb;
begin
  if p_ride_id is null then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  select * into v_access from pool_private.ride_checkin_access(p_ride_id, v_actor);
  if not found then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', c.id,
        'ride_id', c.ride_id,
        'author_id', c.author_id,
        'author_name', pr.display_name,
        'author_role', c.author_role,
        'preset', c.preset,
        'note', c.note,
        'created_at', c.created_at,
        'is_you', c.author_id = v_actor
      )
      order by c.created_at asc, c.id asc
    ),
    '[]'::jsonb
  )
  into v_items
  from public.ride_checkins c
  join public.profiles pr on pr.id = c.author_id
  where c.ride_id = p_ride_id;

  select jsonb_build_object(
    'id', c.id,
    'ride_id', c.ride_id,
    'author_id', c.author_id,
    'author_name', pr.display_name,
    'author_role', c.author_role,
    'preset', c.preset,
    'note', c.note,
    'created_at', c.created_at,
    'is_you', c.author_id = v_actor
  )
  into v_latest
  from public.ride_checkins c
  join public.profiles pr on pr.id = c.author_id
  where c.ride_id = p_ride_id
  order by c.created_at desc, c.id desc
  limit 1;

  return jsonb_build_object(
    'ride_id', p_ride_id,
    'locked', v_access.locked,
    'lock_reason', v_access.lock_reason,
    'can_post', not v_access.locked,
    'latest', v_latest,
    'items', v_items
  );
end $$;

create function pool_private.post_ride_checkin(
  p_ride_id uuid,
  p_preset text,
  p_note text default null
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_access record;
  v_note text;
  v_now timestamptz;
  v_recent_count integer;
  v_total_count integer;
  v_role text;
  v_row public.ride_checkins;
  v_author_name text;
begin
  if p_ride_id is null then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  if p_preset is null or p_preset not in (
    'running_5_late',
    'running_10_late',
    'arrived_pickup',
    'arrived_dropoff',
    'custom_note'
  ) then
    raise exception 'invalid_preset' using errcode = 'PT400';
  end if;

  v_note := nullif(btrim(regexp_replace(coalesce(p_note, ''), E'[\\r\\n\\t]+', ' ', 'g')), '');
  if v_note is not null and char_length(v_note) > 160 then
    raise exception 'note_too_long' using errcode = 'PT400';
  end if;
  if p_preset = 'custom_note' and v_note is null then
    raise exception 'note_required' using errcode = 'PT400';
  end if;

  if not exists (select 1 from pool_private.ride_checkin_access(p_ride_id, v_actor)) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;

  -- Serialize with completion, cancellation, membership changes, and concurrent posts.
  perform pool_private.lock_driver_ride(p_ride_id);

  select * into v_access from pool_private.ride_checkin_access(p_ride_id, v_actor);
  if not found then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  if v_access.locked then
    raise exception 'ride_checkins_locked' using errcode = 'PT409';
  end if;

  v_now := clock_timestamp();
  select count(*) into v_recent_count
  from public.ride_checkins
  where ride_id = p_ride_id
    and author_id = v_actor
    and created_at > v_now - interval '60 seconds';
  if v_recent_count >= 5 then
    raise exception 'rate_limited' using errcode = 'PT429';
  end if;

  select count(*) into v_total_count
  from public.ride_checkins
  where ride_id = p_ride_id
    and author_id = v_actor;
  if v_total_count >= 30 then
    raise exception 'rate_limited' using errcode = 'PT429';
  end if;

  v_role := case when v_access.is_driver then 'driver' else 'guardian' end;

  insert into public.ride_checkins (ride_id, author_id, author_role, preset, note, created_at)
  values (p_ride_id, v_actor, v_role, p_preset, v_note, v_now)
  returning * into v_row;

  insert into pool_private.notification_facts (kind, occurred_at, actor_id, ride_id, entity_id)
  values ('ride_checkin', v_row.created_at, v_actor, p_ride_id, v_row.id);

  select pr.display_name into v_author_name
  from public.profiles pr
  where pr.id = v_actor;

  return jsonb_build_object(
    'id', v_row.id,
    'ride_id', v_row.ride_id,
    'author_id', v_row.author_id,
    'author_name', v_author_name,
    'author_role', v_row.author_role,
    'preset', v_row.preset,
    'note', v_row.note,
    'created_at', v_row.created_at,
    'is_you', true
  );
end $$;

-- Surface coarse, privacy-safe ride check-in alerts in the existing notification inbox/home feed.
create or replace function pool_private.notification_update_sources(p_actor uuid, p_now timestamptz)
returns table(group_key text, source_key text, kind text, topic text, occurred_at timestamptz, seeded boolean, home boolean, display jsonb)
language sql stable set search_path = '' as $$
  with bounds as (
    select started_at, p_now - interval '30 days' as oldest from pool_private.notification_epoch
  ), rides as materialized (
    select r.*, jsonb_build_object('ride_id',r.ride_id,'circle_name',r.circle_name,'starts_at',r.starts_at,
        'ends_at',r.ends_at,'timezone',r.timezone,'pickup_summary',r.pickup_summary,
        'destination_summary',r.destination_summary,'can_open_ride',r.can_open_ride) as display
    from pool_private.notification_rides(p_actor, p_now) r
  ), facts as materialized (
    select f.* from rides r join pool_private.notification_facts f on f.ride_id = r.ride_id
    where f.occurred_at > (select oldest from bounds)
  ), family_changes as (
    select distinct on (f.ride_id, f.family_id) f.*
    from facts f where f.kind in ('family_joined','family_left','family_declined','riders_changed')
    order by f.ride_id,f.family_id,f.occurred_at desc,f.id desc
  ), designation as (
    select distinct on (f.ride_id, f.entity_id) f.* from facts f where f.kind = 'guardian_designated'
    order by f.ride_id,f.entity_id,f.occurred_at desc,f.id desc
  ), affected_driver as (
    select f.*, p.id as proposal_id, p.driver_family_id
    from facts f
    join public.driver_assignments a on a.id = f.entity_id
    join public.driver_proposals p on p.id = a.proposal_id
    join rides r on r.ride_id = f.ride_id
    join pool_private.notification_request_periods binding on binding.proposal_id = p.id
    join pool_private.notification_periods fp on fp.period_id = binding.family_period
    join pool_private.notification_periods cp on cp.period_id = binding.circle_period
    where f.kind in ('driver_released','driver_left','assignment_cancelled') and f.subject_id = p_actor
      and f.family_period = fp.period_id and f.circle_period = cp.period_id and binding.requested_at <= f.occurred_at
      and pool_private.driver_is_member(r.circle_id, p.driver_family_id, p_actor)
  ), request_outcomes as (
    select f.entity_id, f.ride_id, f.kind, f.occurred_at, f.actor_id, f.family_period, f.circle_period, f.transaction_id
    from facts f where f.kind like 'request_%' and f.occurred_at >= (select started_at from bounds)
    union all
    select p.id, p.ride_id, 'request_expired', p.deadline, null, binding.family_period, binding.circle_period, null::xid8
    from rides r join public.driver_proposals p on p.ride_id = r.ride_id
    left join pool_private.notification_request_periods binding on binding.proposal_id = p.id
    cross join bounds b
    where p.status = 'pending' and p.deadline <= p_now and p.deadline >= b.started_at and p.deadline > b.oldest
  ), latest_membership as (
    select distinct on (f.family_id,f.circle_id,f.subject_id) f.*
    from (
      select mf.* from public.family_members m
      join pool_private.notification_facts mf on mf.family_id = m.family_id and mf.ride_id is null
      where m.user_id = p_actor and m.removed_at is null and (m.role = 'owner' or mf.kind = 'circle_joined')
      union
      select cf.* from public.circles c
      join pool_private.notification_facts cf on cf.circle_id = c.id and cf.ride_id is null
      where c.coordinator_id = p_actor
    ) f
    where f.occurred_at > (select oldest from bounds)
    order by f.family_id,f.circle_id,f.subject_id,f.occurred_at desc,f.id desc
  )
  -- A single cancellation replaces coverage, roster and request history.
  select 'cancel/' || r.ride_id, 'cancel/' || r.ride_id, 'ride_cancelled', 'cancellations', r.cancelled_at, false, false, r.display
  from rides r cross join bounds b
  where r.cancelled_at >= b.started_at and r.cancelled_at > b.oldest and r.cancelled_by is distinct from p_actor
    and ((r.offer_status in ('invited','joined') and r.member_since <= r.cancelled_at
          and (r.offer_status = 'invited' or r.joined_since <= r.cancelled_at))
      or exists (select from affected_driver f where f.ride_id = r.ride_id and f.kind = 'assignment_cancelled')
      or exists (
        select from request_outcomes f join public.driver_proposals p on p.id = f.entity_id
        join pool_private.notification_request_periods binding on binding.proposal_id = p.id
        join pool_private.notification_periods fp on fp.period_id = binding.family_period
        join pool_private.notification_periods cp on cp.period_id = binding.circle_period
        where f.ride_id = r.ride_id and f.kind = 'request_cancelled' and p.driver_id = p_actor
          and f.occurred_at >= r.cancelled_at and p.deadline > r.cancelled_at
          and f.family_period = fp.period_id and f.circle_period = cp.period_id
          and pool_private.driver_is_member(r.circle_id,p.driver_family_id,p_actor)))
  union all
  select 'coverage/' || r.ride_id, f.kind || '/' || a.id, f.kind, 'coverage',
    f.occurred_at, f.seeded, true, r.display || jsonb_build_object('who',
      case when a.driver_id <> p_actor then regexp_substr(pr.display_name,'[^[:space:]]+') end)
  from rides r join facts f on f.ride_id = r.ride_id and f.kind in ('driver_set','driver_changed','car_changed','driver_left')
  join public.driver_assignments a on a.id = f.entity_id
  join public.profiles pr on pr.id = a.driver_id
  where r.cancelled_at is null and r.completed_at is null and f.actor_id is distinct from p_actor
    and r.offer_status = 'joined' and r.member_since <= f.occurred_at
    and (r.joined_since <= f.occurred_at or (r.joined_from_invited and r.assignment_id = a.id and f.occurred_at >= (select created_at from public.rides where id = r.ride_id)))
    and ((r.assignment_id = a.id and f.kind <> 'driver_left')
      or (r.assignment_id is null and f.kind = 'driver_left' and not exists (
        select from public.driver_assignments newer where newer.ride_id = r.ride_id
          and (newer.confirmed_at,newer.id) > (a.confirmed_at,a.id))))
  union all
  select 'release/' || r.ride_id, 'release/' || f.entity_id, f.kind, 'coverage',
    f.occurred_at, false, false, r.display
  from rides r join lateral (
    select a.* from affected_driver a where a.ride_id = r.ride_id and a.kind in ('driver_released','driver_left')
    order by a.occurred_at desc, a.id desc limit 1
  ) f on true
  where r.cancelled_at is null and not r.is_driver and f.actor_id is distinct from p_actor
    and not (r.offer_status is not distinct from 'joined' and greatest(r.member_since,r.joined_since) <= f.occurred_at
      and (f.kind = 'driver_released' or (r.assignment_id is null and not exists (
        select from public.driver_assignments released join public.driver_assignments newer on newer.ride_id = released.ride_id
        where released.id = f.entity_id and (newer.confirmed_at,newer.id) > (released.confirmed_at,released.id)))))
    and (f.kind <> 'driver_released' or exists (
      select from public.driver_assignments successor
      join public.driver_proposals request on request.id = successor.proposal_id
      where request.original_assignment_id = f.entity_id and successor.driver_id <> p_actor))
  union all
  select 'request/' || root.id, 'request/' || p.id, f.kind, 'driving_requests', f.occurred_at, false, false,
    r.display || jsonb_build_object('personal',p.driver_id = p_actor, 'covered',
      r.can_open_ride and coalesce(incumbent.confirmed_at <= f.occurred_at
        and (incumbent.released_at is null or incumbent.released_at > f.occurred_at),false))
  from request_outcomes f join rides r on r.ride_id = f.ride_id
  join public.driver_proposals p on p.id = f.entity_id
  cross join lateral pool_private.notification_request_root(p.id) root
  left join public.driver_assignments incumbent on incumbent.id = p.original_assignment_id
  where r.cancelled_at is null and f.actor_id is distinct from p_actor
    and not exists (select from public.driver_proposals next where next.vehicle_change_from_proposal_id = p.id)
    and not (r.offer_status is not distinct from 'joined' and p.driver_id <> p_actor
      and exists (select from facts lost where lost.ride_id = r.ride_id
        and lost.kind = 'driver_left' and lost.transaction_id = f.transaction_id))
    and (
      (root.nominated_by = p_actor and r.can_open_ride and coalesce(r.member_since,r.driver_since) <= root.created_at)
      or (incumbent.driver_id = p_actor and r.is_driver and r.driver_since <= root.created_at)
      or (p.driver_id = p_actor and f.kind in ('request_cancelled','request_invalidated','request_consent_revoked')
          and pool_private.driver_is_member(r.circle_id,p.driver_family_id,p_actor)
          and exists (
            select from pool_private.notification_request_periods binding
            join pool_private.notification_periods fp on fp.period_id = binding.family_period
            join pool_private.notification_periods cp on cp.period_id = binding.circle_period
            where binding.proposal_id = p.id and binding.family_period = f.family_period and binding.circle_period = f.circle_period)))
  union all
  select 'roster/' || r.ride_id || '/' || f.family_id, 'fact/' || f.id, f.kind, 'driver_roster', f.occurred_at,
    f.seeded, f.kind in ('family_joined','family_left') and f.family_id <> r.creator_family_id,
    r.display || jsonb_build_object('who',family.name)
  from family_changes f join rides r on r.ride_id = f.ride_id join public.families family on family.id = f.family_id
  join public.ride_families rf on rf.ride_id = r.ride_id and rf.family_id = f.family_id
  join pool_private.notification_periods cp on cp.period_id = f.circle_period
  where r.cancelled_at is null and r.completed_at is null and r.is_driver and r.driver_since <= f.occurred_at
    and f.family_id <> r.assigned_family and f.actor_id is distinct from p_actor
    and ((f.kind = 'family_joined' and rf.status = 'joined' and exists (
      select from pool_private.notification_periods rp where rp.period_id = f.ride_period))
      or (r.confirmed_at <= f.occurred_at and ((f.kind = 'family_left' and rf.status = 'withdrawn')
        or (f.kind = 'riders_changed' and rf.status = 'joined' and exists (
          select from pool_private.notification_periods rp where rp.period_id = f.ride_period)))))
  union all
  -- A current roster introduction survives later material edits. It is used
  -- only when the driver wasn't assigned at the time those riders joined.
  select 'roster/' || r.ride_id || '/' || f.family_id, 'fact/' || f.id, f.kind, 'driver_roster', f.occurred_at,
    f.seeded, true, r.display || jsonb_build_object('who',family.name)
  from facts f join rides r on r.ride_id = f.ride_id join public.families family on family.id = f.family_id
  join pool_private.notification_periods cp on cp.period_id = f.circle_period
  join pool_private.notification_periods rp on rp.period_id = f.ride_period
  join family_changes latest on latest.ride_id = r.ride_id and latest.family_id = f.family_id
  where f.kind = 'family_joined' and latest.kind = 'riders_changed' and latest.occurred_at < r.confirmed_at
    and r.cancelled_at is null and r.completed_at is null and r.is_driver and r.driver_since <= f.occurred_at
    and f.family_id not in (r.assigned_family,r.creator_family_id) and f.actor_id is distinct from p_actor
  union all
  select 'decision/' || r.ride_id, 'fact/' || f.id, f.kind, 'family_decisions', f.occurred_at, false, false, r.display
  from family_changes f join rides r on r.ride_id = f.ride_id and r.family_id = f.family_id
  join pool_private.notification_periods cp on cp.period_id = f.circle_period
  where r.cancelled_at is null and not f.seeded and r.member_since <= f.occurred_at and f.actor_id is distinct from p_actor
  union all
  select 'designation/' || r.ride_id || '/' || (f.subject_id = p_actor)::text,
    'fact/' || f.id, case when f.subject_id = p_actor then 'guardian_designated' else 'guardian_replaced' end,
    'receiving_guardian', f.occurred_at, false, false, r.display
  from designation f join rides r on r.ride_id = f.ride_id and r.family_id = f.family_id
  join public.ride_handoffs h on h.ride_id = r.ride_id and h.child_id = f.entity_id and h.recipient_id = f.subject_id
  join pool_private.notification_periods cp on cp.period_id = f.circle_period
  where r.cancelled_at is null and r.completed_at is null and r.offer_status = 'joined' and h.status = 'scheduled'
    and r.ride_period = f.ride_period and r.member_since <= f.occurred_at
    and p_actor in (f.subject_id,f.previous_id) and f.actor_id is distinct from p_actor
  union all
  select 'progress/' || r.ride_id || '/' || e.kind, 'event/' || e.request_id,
    case e.kind when 'completed' then 'handoff_confirmed' else e.kind end,
    case e.kind when 'completed' then 'trip_completion' else 'child_progress' end,
    e.occurred_at, false, false, r.display
  from rides r join public.ride_handoffs h on h.ride_id = r.ride_id
  join public.ride_events e on e.ride_id = h.ride_id and e.child_id = h.child_id and e.kind = h.status
  cross join bounds b
  where r.cancelled_at is null and r.completed_at is null and e.occurred_at >= b.started_at and e.occurred_at > b.oldest
    and e.actor_id <> p_actor
    and ((r.family_id = h.family_id and r.offer_status = 'joined' and greatest(r.member_since,r.joined_since) <= e.occurred_at
           and (e.kind <> 'awaiting_handoff' or h.recipient_id <> p_actor))
      or (e.kind = 'completed' and r.is_driver and r.driver_since <= e.occurred_at))
  union all
  select 'progress/' || r.ride_id || '/trip_completed', 'trip/' || e.request_id, 'trip_completed','trip_completion',
    r.completed_at, false, false, r.display
  from rides r cross join bounds b
  join lateral (
    select event.request_id, event.actor_id from public.ride_events event
    where event.ride_id = r.ride_id and event.kind = 'completed'
    order by event.occurred_at desc,event.request_id desc limit 1
  ) e on true
  where r.completed_at >= b.started_at and r.completed_at > b.oldest and e.actor_id <> p_actor
    and ((r.offer_status = 'joined' and greatest(r.member_since,r.joined_since) <= r.completed_at)
      or (r.is_driver and r.driver_since <= r.completed_at))
  union all
  select 'checkin/' || r.ride_id, 'fact/' || f.id, 'ride_checkin', 'child_progress',
    f.occurred_at, false, true,
    r.display || jsonb_build_object(
      'who', regexp_substr(pr.display_name, '[^[:space:]]+'),
      'checkin_preset', c.preset
    )
  from rides r
  join facts f on f.ride_id = r.ride_id and f.kind = 'ride_checkin'
  join public.ride_checkins c on c.id = f.entity_id and c.ride_id = r.ride_id
  join public.profiles pr on pr.id = c.author_id
  where r.cancelled_at is null and r.completed_at is null
    and f.actor_id is distinct from p_actor
    and (
      (r.offer_status = 'joined' and greatest(r.member_since, r.joined_since) <= f.occurred_at)
      or (r.is_driver and r.driver_since <= f.occurred_at)
    )
  union all
  select 'member/' || f.family_id || '/' || coalesce(f.circle_id,f.subject_id), 'fact/' || f.id,
    f.kind, 'membership', f.occurred_at, false, false,
    jsonb_strip_nulls(jsonb_build_object('family_id', case when f.circle_id is null then f.family_id end,
      'circle_id', f.circle_id, 'scope_name', case when f.circle_id is not null then family.name end,
      'circle_name', c.name, 'who',regexp_substr(pr.display_name,'[^[:space:]]+')))
  from latest_membership f join public.families family on family.id = f.family_id
  left join public.circles c on c.id = f.circle_id
  left join public.profiles pr on pr.id = f.subject_id
  where f.actor_id is distinct from p_actor and (
    (f.kind in ('guardian_joined','guardian_left') and f.subject_id <> p_actor
      and pool_private.user_owns_family(p_actor, f.family_id)
      and exists (select from pool_private.notification_periods fp where fp.scope = 'family'
        and fp.parent_id = f.family_id and fp.member_id = p_actor and fp.activated_at <= f.occurred_at))
    or (f.kind in ('circle_joined','circle_left')
      and pool_private.user_coordinates_circle(p_actor, f.circle_id)
      and exists (select from pool_private.notification_periods fp
        join pool_private.notification_periods cp on cp.scope = 'circle' and cp.parent_id = c.id and cp.member_id = fp.parent_id
        where fp.scope = 'family' and fp.parent_id = c.coordinator_family_id and fp.member_id = p_actor
          and greatest(fp.activated_at,cp.activated_at) <= f.occurred_at))
    or (f.kind = 'circle_joined' and exists (
      select from pool_private.notification_periods fp join pool_private.notification_periods cp on cp.period_id = f.circle_period
      where fp.scope = 'family' and fp.parent_id = f.family_id and fp.member_id = p_actor and fp.activated_at <= f.occurred_at)))
  union all
  select 'invite-decline/' || i.id, 'invite-decline/' || i.id, 'invitation_declined','membership',i.declined_at,false,false,
    jsonb_strip_nulls(jsonb_build_object('family_id',i.family_id,'circle_id',i.circle_id,'invitation_kind',i.kind))
  from public.invitations i cross join bounds b
  where i.created_by = p_actor and i.delivery_mode = 'account' and i.recipient_id <> p_actor
    and i.declined_at >= b.started_at and i.declined_at > b.oldest and pool_private.inviter_authorized(i.id)
    and exists (
      select from pool_private.notification_periods fp where fp.scope = 'family' and fp.member_id = p_actor
      and fp.activated_at <= i.created_at and (fp.parent_id = i.family_id or exists (
        select from pool_private.notification_periods cp join public.circles c on c.id = cp.parent_id
        where cp.scope = 'circle' and cp.parent_id = i.circle_id and cp.member_id = fp.parent_id
          and c.coordinator_family_id = fp.parent_id and cp.activated_at <= i.created_at)))
$$;

create function public.ride_checkins(p_ride_id uuid) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.ride_checkins(p_ride_id)
$$;

create function public.post_ride_checkin(
  p_ride_id uuid,
  p_preset text,
  p_note text default null
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.post_ride_checkin(p_ride_id, p_preset, p_note)
$$;

revoke all on function
  pool_private.ride_checkin_access(uuid, uuid),
  pool_private.ride_checkins(uuid),
  pool_private.post_ride_checkin(uuid, text, text),
  pool_private.notification_update_sources(uuid, timestamptz),
  public.ride_checkins(uuid),
  public.post_ride_checkin(uuid, text, text)
from public, anon, authenticated;

grant execute on function
  pool_private.ride_checkins(uuid),
  pool_private.post_ride_checkin(uuid, text, text),
  public.ride_checkins(uuid),
  public.post_ride_checkin(uuid, text, text)
to authenticated;
