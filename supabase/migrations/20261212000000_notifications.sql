-- Private notification delivery. Public commands and their domain histories remain authoritative.
create table pool_private.notification_preferences_store (
  user_id uuid primary key references auth.users(id) on delete cascade,
  version integer not null default 0,
  settings jsonb not null default '{}',
  read_through jsonb not null default '{}'
);
create table pool_private.notification_periods (
  scope text not null,
  parent_id uuid not null,
  member_id uuid not null,
  period_id uuid not null default gen_random_uuid(),
  activated_at timestamptz not null,
  joined_from_invited boolean not null default false,
  primary key(scope, parent_id, member_id),
  unique(period_id)
);
create table pool_private.notification_facts (
  id uuid primary key default gen_random_uuid(),
  kind text not null,
  occurred_at timestamptz not null default clock_timestamp(),
  transaction_id xid8 not null default pg_current_xact_id(),
  actor_id uuid,
  ride_id uuid,
  family_id uuid,
  circle_id uuid,
  entity_id uuid,
  subject_id uuid,
  previous_id uuid,
  family_period uuid,
  circle_period uuid,
  ride_period uuid,
  seeded boolean not null default false
);
create index notification_facts_ride on pool_private.notification_facts(ride_id, kind, occurred_at desc);
create index notification_facts_family on pool_private.notification_facts(family_id, kind, occurred_at desc) where ride_id is null;
create index notification_facts_circle on pool_private.notification_facts(circle_id, kind, occurred_at desc) where ride_id is null;
create index notification_facts_subject on pool_private.notification_facts(subject_id, kind, occurred_at desc);
create index notification_facts_age on pool_private.notification_facts(occurred_at);
create index notification_facts_entity on pool_private.notification_facts(entity_id, kind);
-- These bindings outlive the 30-day change log for long-lived assignments.
create table pool_private.notification_request_periods (
  proposal_id uuid primary key references public.driver_proposals(id) on delete cascade,
  family_period uuid not null,
  circle_period uuid not null,
  requested_at timestamptz not null
);
create table pool_private.notification_reads (
  user_id uuid not null references auth.users(id) on delete cascade,
  source_key text not null,
  occurred_at timestamptz not null,
  primary key(user_id, source_key)
);
create index notification_reads_age on pool_private.notification_reads(occurred_at);
-- A delivered version can outlive its grouping. Retain it until the newest
-- occurrence in the card ages out of the notification history.
create table pool_private.notification_deliveries (
  user_id uuid not null references auth.users(id) on delete cascade,
  version text not null,
  source_keys text[] not null,
  occurred_at timestamptz not null,
  primary key(user_id, version)
);
create index notification_deliveries_age on pool_private.notification_deliveries(occurred_at);
create table pool_private.notification_snapshots (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  settings_version integer not null,
  digest text not null,
  captured_at timestamptz not null,
  expires_at timestamptz not null,
  source_keys text[] not null,
  unique(user_id, settings_version, digest)
);
create index notification_snapshots_expiry on pool_private.notification_snapshots(expires_at);
create table pool_private.notification_epoch (started_at timestamptz not null);
-- Current periods are deleted on deactivation. A new activation takes its
-- timestamp after the domain locks have been acquired, even in an old transaction.
create function pool_private.notification_membership_transition() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_scope text;
  v_parent uuid;
  v_member uuid;
  v_was_active boolean := false;
  v_active boolean;
  v_joined_from_invited boolean := false;
  v_kind text;
  v_at timestamptz := clock_timestamp();
  v_period uuid;
begin
  case tg_table_name
    when 'family_members' then
      v_scope := 'family'; v_parent := new.family_id; v_member := new.user_id;
      v_active := new.removed_at is null;
      if tg_op = 'UPDATE' then v_was_active := old.removed_at is null; end if;
      if new.role = 'guardian' then v_kind := case when v_active then 'guardian_joined' else 'guardian_left' end; end if;
    when 'circle_families' then
      v_scope := 'circle'; v_parent := new.circle_id; v_member := new.family_id;
      v_active := new.removed_at is null;
      if tg_op = 'UPDATE' then v_was_active := old.removed_at is null; end if;
      if not exists (select from public.circles c where c.id = v_parent and c.coordinator_family_id = v_member) then
        v_kind := case when v_active then 'circle_joined' else 'circle_left' end;
      end if;
    else
      v_scope := 'ride'; v_parent := new.ride_id; v_member := new.family_id;
      v_active := new.status = 'joined';
      if tg_op = 'UPDATE' then
        v_was_active := old.status = 'joined';
        v_joined_from_invited := old.status = 'invited' and v_active;
      end if;
  end case;
  if v_active = v_was_active then return null; end if;
  if v_active then
    insert into pool_private.notification_periods(scope, parent_id, member_id, activated_at, joined_from_invited)
    values (v_scope, v_parent, v_member, v_at, v_joined_from_invited) returning period_id into v_period;
  else
    delete from pool_private.notification_periods where scope = v_scope and parent_id = v_parent and member_id = v_member
    returning period_id into v_period;
  end if;
  if v_kind is not null then
    -- Invitation consumption is written after this trigger. The accepting
    -- session supplies the semantic actor for both invitation kinds.
    insert into pool_private.notification_facts(kind, occurred_at, actor_id, family_id, circle_id, subject_id, circle_period)
    values (v_kind, v_at, pool_private.actor(),
      case when v_scope = 'family' then v_parent else v_member end,
      case when v_scope = 'circle' then v_parent end,
      case when v_scope = 'family' then v_member end,
      case when v_scope = 'circle' then v_period end);
  end if;
  return null;
end $$;
create trigger notification_family_period after insert or update of removed_at on public.family_members
for each row execute function pool_private.notification_membership_transition();
create trigger notification_circle_period after insert or update of removed_at on public.circle_families
for each row execute function pool_private.notification_membership_transition();
create trigger notification_ride_period after insert or update of status on public.ride_families
for each row execute function pool_private.notification_membership_transition();

create function pool_private.notification_proposal_transition() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_at timestamptz := clock_timestamp();
begin
  if tg_op = 'INSERT' then
    insert into pool_private.notification_request_periods
    select new.id, f.period_id, c.period_id, v_at
    from public.rides r
    join public.family_members fm on fm.family_id = new.driver_family_id and fm.user_id = new.driver_id and fm.removed_at is null
    join public.circle_families cf on cf.circle_id = r.circle_id and cf.family_id = fm.family_id and cf.removed_at is null
    join pool_private.notification_periods f on f.scope = 'family' and f.parent_id = fm.family_id and f.member_id = fm.user_id
    join pool_private.notification_periods c on c.scope = 'circle' and c.parent_id = cf.circle_id and c.member_id = cf.family_id
    where r.id = new.ride_id;
  elsif old.status = 'pending' and new.status in ('declined','withdrawn','cancelled','invalidated','consent_revoked','expired') then
    insert into pool_private.notification_facts(kind, occurred_at, actor_id, ride_id, entity_id, subject_id, family_period, circle_period)
    select 'request_' || case when new.status = 'expired' or new.deadline <= new.closed_at then 'expired' else new.status end,
      case when new.status = 'expired' or new.deadline <= new.closed_at then new.deadline else new.closed_at end,
      case when new.status <> 'expired' and new.deadline > new.closed_at then pool_private.actor() end,
      new.ride_id, new.id, new.driver_id, f.period_id, c.period_id
    from public.rides r
    left join public.family_members fm on fm.family_id = new.driver_family_id and fm.user_id = new.driver_id and fm.removed_at is null
    left join public.circle_families cf on cf.circle_id = r.circle_id and cf.family_id = fm.family_id and cf.removed_at is null
    left join pool_private.notification_periods f on f.scope = 'family' and f.parent_id = fm.family_id and f.member_id = fm.user_id
    left join pool_private.notification_periods c on c.scope = 'circle' and c.parent_id = cf.circle_id and c.member_id = cf.family_id
    where r.id = new.ride_id;
  end if;
  return null;
end $$;
create trigger notification_proposal after insert or update of status on public.driver_proposals
for each row execute function pool_private.notification_proposal_transition();

create function pool_private.notification_assignment_transition() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_kind text;
begin
  if tg_op = 'INSERT' then
    select case when p.mode <> 'optional_swap' then 'driver_set'
      when prior.driver_id = new.driver_id then 'car_changed' else 'driver_changed' end into v_kind
    from public.driver_proposals p left join public.driver_assignments prior on prior.id = p.original_assignment_id
    where p.id = new.proposal_id;
  elsif old.released_at is null then
    v_kind := case new.release_reason when 'replaced' then 'driver_released'
      when 'cancelled' then 'assignment_cancelled' when 'completed' then null else 'driver_left' end;
  end if;
  if v_kind is not null then
    insert into pool_private.notification_facts(kind, occurred_at, actor_id, ride_id, entity_id, subject_id, family_period, circle_period)
    select v_kind, coalesce(new.released_at, new.confirmed_at),
      case when v_kind in ('driver_set','driver_changed','car_changed') then new.driver_id else pool_private.actor() end,
      new.ride_id, new.id, new.driver_id, f.period_id, c.period_id
    from public.driver_proposals p join public.rides r on r.id = p.ride_id
    left join public.family_members fm on fm.family_id = p.driver_family_id and fm.user_id = new.driver_id and fm.removed_at is null
    left join public.circle_families cf on cf.circle_id = r.circle_id and cf.family_id = fm.family_id and cf.removed_at is null
    left join pool_private.notification_periods f on f.scope = 'family' and f.parent_id = fm.family_id and f.member_id = fm.user_id
    left join pool_private.notification_periods c on c.scope = 'circle' and c.parent_id = cf.circle_id and c.member_id = cf.family_id
    where p.id = new.proposal_id;
  end if;
  return null;
end $$;
create trigger notification_assignment after insert or update of released_at on public.driver_assignments
for each row execute function pool_private.notification_assignment_transition();

create function pool_private.notification_designation_transition() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_previous uuid;
begin
  if tg_op = 'UPDATE' then v_previous := old.recipient_id; end if;
  if new.recipient_id is not distinct from v_previous or (v_previous is null and new.recipient_id = new.designated_by) then
    return null;
  end if;
  insert into pool_private.notification_facts(kind, occurred_at, actor_id, ride_id, family_id, entity_id, subject_id, previous_id, circle_period, ride_period)
  select 'guardian_designated', new.designated_at, new.designated_by, new.ride_id, new.family_id, new.child_id,
    new.recipient_id, v_previous, cp.period_id, rp.period_id
  from public.ride_families rf
  join pool_private.notification_periods cp on cp.scope = 'circle' and cp.parent_id = rf.circle_id and cp.member_id = rf.family_id
  join pool_private.notification_periods rp on rp.scope = 'ride' and rp.parent_id = rf.ride_id and rp.member_id = rf.family_id
  where rf.ride_id = new.ride_id and rf.family_id = new.family_id;
  return null;
end $$;
create trigger notification_designation after insert or update of recipient_id on public.ride_handoffs
for each row execute function pool_private.notification_designation_transition();

-- CREATE TRIGGER holds the same source table locks through commit. Initialize
-- only after all capture triggers are installed so installation cannot miss
-- an activation, withdrawal or request committed during the backfill.
insert into pool_private.notification_epoch values (clock_timestamp());
insert into pool_private.notification_periods(scope, parent_id, member_id, activated_at)
select 'family', family_id, user_id, joined_at from public.family_members where removed_at is null
union all select 'circle', circle_id, family_id, joined_at from public.circle_families where removed_at is null
union all select 'ride', rf.ride_id, rf.family_id, coalesce(rf.responded_at, r.created_at)
from public.ride_families rf join public.rides r on r.id = rf.ride_id where rf.status = 'joined';

insert into pool_private.notification_request_periods
select p.id, fm.period_id, cf.period_id, p.created_at
from public.driver_proposals p join public.rides r on r.id = p.ride_id
join pool_private.notification_periods fm on fm.scope = 'family' and fm.parent_id = p.driver_family_id and fm.member_id = p.driver_id
join pool_private.notification_periods cf on cf.scope = 'circle' and cf.parent_id = r.circle_id and cf.member_id = p.driver_family_id
where greatest(fm.activated_at, cf.activated_at) <= p.created_at
  and (p.status = 'pending' or exists (
    select from public.driver_assignments a where a.proposal_id = p.id and a.released_at is null));

create index notification_assignment_driver on public.driver_assignments(driver_id, ride_id);
create index notification_invitations_recipient on public.invitations(recipient_id, created_at desc, id desc)
  where delivery_mode = 'account' and consumed_at is null and revoked_at is null and declined_at is null;
create index notification_invitations_declines on public.invitations(created_by, declined_at)
  where delivery_mode = 'account' and declined_at is not null;

create function pool_private.notification_roster(p_ride uuid, p_family uuid) returns jsonb
language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_array(child_id, seat_requirement) order by child_id), '[]'::jsonb)
  from public.ride_riders where ride_id = p_ride and family_id = p_family
$$;
create function pool_private.notification_rider_change(p_ride uuid, p_family uuid, p_kind text) returns void
language sql set search_path = '' as $$
  insert into pool_private.notification_facts(kind, actor_id, ride_id, family_id, circle_period, ride_period)
  select p_kind, pool_private.actor(), rf.ride_id, rf.family_id, cp.period_id, rp.period_id
  from public.ride_families rf
  join pool_private.notification_periods cp on cp.scope = 'circle' and cp.parent_id = rf.circle_id and cp.member_id = rf.family_id
  left join pool_private.notification_periods rp on rp.scope = 'ride' and rp.parent_id = rf.ride_id and rp.member_id = rf.family_id
  where rf.ride_id = p_ride and rf.family_id = p_family
$$;

create or replace function pool_private.respond_to_ride_invitation(p_ride_id uuid, p_family_id uuid, p_revision integer, p_accept boolean, p_child_ids uuid[]) returns integer language plpgsql security definer set search_path = '' as $$
declare v_ride public.rides := pool_private.lock_own_ride(p_ride_id, p_family_id); v_status text;
begin
  perform pool_private.check_ride_revision(v_ride, p_revision);
  select status into v_status from public.ride_families where ride_id = p_ride_id and family_id = p_family_id;
  if v_status = 'joined' then raise exception 'already_joined' using errcode = 'PT409'; end if;
  if p_accept is null or p_child_ids is null or (not p_accept and cardinality(p_child_ids) <> 0) then raise exception 'validation' using errcode = 'PT400'; end if;
  perform pool_private.validate_own_riders(p_family_id, p_child_ids, p_accept);
  update public.ride_families set status = case when p_accept then 'joined' else 'declined' end, responded_at = now() where ride_id = p_ride_id and family_id = p_family_id;
  perform pool_private.replace_ride_riders(p_ride_id, p_family_id, p_child_ids);
  if not pool_private.carry_driver_roster(p_ride_id) then
    update public.rides set revision = revision + 1 where id = p_ride_id returning revision into p_revision;
  end if;
  if v_status is distinct from (case when p_accept then 'joined' else 'declined' end) then
    perform pool_private.notification_rider_change(p_ride_id, p_family_id, case when p_accept then 'family_joined' else 'family_declined' end);
  end if;
  return p_revision;
end $$;

create or replace function pool_private.set_own_ride_riders(p_ride_id uuid, p_family_id uuid, p_revision integer, p_child_ids uuid[]) returns integer language plpgsql security definer set search_path = '' as $$
declare v_ride public.rides := pool_private.lock_own_ride(p_ride_id, p_family_id);
  v_roster jsonb;
begin
  perform pool_private.check_ride_revision(v_ride, p_revision);
  if not exists(select 1 from public.ride_families where ride_id = p_ride_id and family_id = p_family_id and status = 'joined') then raise exception 'unavailable' using errcode = 'PT404'; end if;
  perform pool_private.validate_own_riders(p_family_id, p_child_ids, false);
  v_roster := pool_private.notification_roster(p_ride_id, p_family_id);
  perform pool_private.replace_ride_riders(p_ride_id, p_family_id, p_child_ids);
  update public.ride_families set status = case when cardinality(p_child_ids) = 0 then 'withdrawn' else 'joined' end, responded_at = now() where ride_id = p_ride_id and family_id = p_family_id;
  if not pool_private.carry_driver_roster(p_ride_id) then
    update public.rides set revision = revision + 1 where id = p_ride_id returning revision into p_revision;
  end if;
  if cardinality(p_child_ids) = 0 then
    perform pool_private.notification_rider_change(p_ride_id, p_family_id, 'family_left');
  elsif v_roster is distinct from pool_private.notification_roster(p_ride_id, p_family_id) then
    perform pool_private.notification_rider_change(p_ride_id, p_family_id, 'riders_changed');
  end if;
  return p_revision;
end $$;

-- Only existing announcements with known actors and provable timing are seeded.
insert into pool_private.notification_facts(kind, occurred_at, actor_id, ride_id, entity_id, subject_id, seeded)
select case when p.mode <> 'optional_swap' then 'driver_set' when prior.driver_id = a.driver_id then 'car_changed' else 'driver_changed' end,
  a.confirmed_at, a.driver_id, a.ride_id, a.id, a.driver_id, true
from public.driver_assignments a join public.driver_proposals p on p.id = a.proposal_id
left join public.driver_assignments prior on prior.id = p.original_assignment_id
where a.released_at is null and a.confirmed_at >= (select started_at - interval '3 days' from pool_private.notification_epoch);
insert into pool_private.notification_facts(kind, occurred_at, actor_id, ride_id, entity_id, subject_id, seeded)
select 'driver_left', a.released_at, event.actor_id, a.ride_id, a.id, a.driver_id, true
from public.driver_assignments a
join lateral (
  select e.actor_id from public.replacement_events e
  where e.ride_id = a.ride_id and e.proposal_id = a.proposal_id and e.kind = a.release_reason
  order by e.id desc limit 1
) event on true
where a.release_reason in ('withdrawn','invalidated','consent_revoked')
  and a.released_at >= (select started_at - interval '3 days' from pool_private.notification_epoch);
-- A legacy family response does not record the responding adult. Preserve the
-- current roster introduction for an eligible driver, without assigning an actor.
insert into pool_private.notification_facts(kind, occurred_at, ride_id, family_id, circle_period, ride_period, seeded)
select 'family_joined', rf.responded_at, rf.ride_id, rf.family_id, cp.period_id, rp.period_id, true
from public.ride_families rf join public.rides r on r.id = rf.ride_id
join pool_private.notification_periods cp on cp.scope = 'circle' and cp.parent_id = rf.circle_id and cp.member_id = rf.family_id
join pool_private.notification_periods rp on rp.scope = 'ride' and rp.parent_id = rf.ride_id and rp.member_id = rf.family_id
where rf.status = 'joined' and rf.family_id <> r.creator_family_id
  and rf.responded_at >= (select started_at - interval '3 days' from pool_private.notification_epoch)
  and cp.activated_at <= rf.responded_at;

create function pool_private.notification_defaults() returns jsonb
language sql immutable set search_path = '' as $$
  select '{"account_invitations":"on","ride_invitations":"on","driving_requests":"on","trip_steps":"on",
    "cancellations":"on","coverage":"on","driver_roster":"on","family_decisions":"quiet",
    "receiving_guardian":"on","child_progress":"on","trip_completion":"quiet","membership":"on"}'::jsonb
$$;

-- A view keeps invitation eligibility predicates available to the keyset planner.
create view pool_private.notification_pending_invitations as
  select i.recipient_id, i.id, i.kind, coalesce(f.name,c.name) as scope_name,
    pool_private.inviter_name_for(i.created_by) as inviter_name, i.created_at, i.expires_at
  from public.invitations i
  left join public.families f on f.id = i.family_id
  left join public.circles c on c.id = i.circle_id
  where i.delivery_mode = 'account' and i.consumed_at is null and i.revoked_at is null and i.declined_at is null
    and pool_private.inviter_authorized(i.id);

-- Each ride enters through an actor's offers, named requests or assignments.
-- Pending requests alone do not confer access to other families' updates.
create function pool_private.notification_rides(p_actor uuid, p_now timestamptz)
returns table (
  ride_id uuid, circle_id uuid, circle_name text, creator_family_id uuid, starts_at timestamptz, ends_at timestamptz,
  timezone text, pickup_summary text, destination_summary text, cancelled_at timestamptz, cancelled_by uuid,
  family_id uuid, offer_status text, member_since timestamptz, joined_since timestamptz, ride_period uuid, joined_from_invited boolean,
  assignment_id uuid, assigned_family uuid, confirmed_at timestamptz, driver_since timestamptz,
  is_driver boolean, proposal_id uuid, started_at timestamptz, completed_at timestamptz, can_open_ride boolean
)
language sql stable set search_path = '' as $$
  with my_family as materialized (
    select fm.family_id, fp.activated_at
    from public.family_members fm
    join pool_private.notification_periods fp on fp.scope = 'family' and fp.parent_id = fm.family_id and fp.member_id = fm.user_id
    where fm.user_id = p_actor and fm.removed_at is null
  ), offers as materialized (
    select rf.*, greatest(mf.activated_at, cp.activated_at) as member_since, rp.activated_at as joined_since, rp.period_id, rp.joined_from_invited
    from my_family mf join public.ride_families rf on rf.family_id = mf.family_id
    join public.rides r on r.id = rf.ride_id
    join public.circle_families cf on cf.circle_id = rf.circle_id and cf.family_id = rf.family_id and cf.removed_at is null
    join pool_private.notification_periods cp on cp.scope = 'circle' and cp.parent_id = cf.circle_id and cp.member_id = cf.family_id
    left join pool_private.notification_periods rp on rp.scope = 'ride' and rp.parent_id = rf.ride_id and rp.member_id = rf.family_id
    where r.ends_at > p_now - interval '30 days' or r.cancelled_at > p_now - interval '30 days'
      or exists (select from public.ride_trips t where t.ride_id = r.id and (t.completed_at is null or t.completed_at > p_now - interval '30 days'))
      or exists (select from pool_private.notification_facts fact where fact.ride_id = r.id and fact.occurred_at > p_now - interval '30 days')
  ), candidate as (
    select rf.ride_id from offers rf
    union select p.ride_id from public.driver_proposals p join public.rides r on r.id = p.ride_id
      where p.driver_id = p_actor and (p.deadline > p_now - interval '30 days' or p.closed_at > p_now - interval '30 days'
        or r.cancelled_at > p_now - interval '30 days')
    union select a.ride_id from public.driver_assignments a where a.driver_id = p_actor
      and (a.released_at > p_now - interval '30 days' or (a.released_at is null and (a.ends_at > p_now - interval '30 days'
        or exists (select from public.ride_trips t where t.ride_id = a.ride_id and t.completed_at is null))))
  )
  select r.id, r.circle_id, case when rf.family_id is not null or driver.allowed then c.name end, r.creator_family_id,
    r.starts_at, r.ends_at, r.timezone, r.pickup_summary, r.destination_summary, r.cancelled_at, r.cancelled_by,
    rf.family_id, rf.status, rf.member_since, rf.joined_since, rf.period_id, rf.joined_from_invited,
    a.id, ap.driver_family_id, a.confirmed_at, driver.member_since, driver.allowed,
    p.id, t.started_at, t.completed_at,
    rf.family_id is not null or driver.allowed or coalesce(
      p.driver_id = p_actor and pool_private.driver_is_member(r.circle_id, p.driver_family_id, p_actor), false)
  from candidate scope join public.rides r on r.id = scope.ride_id join public.circles c on c.id = r.circle_id
  left join offers rf on rf.ride_id = r.id
  left join public.ride_trips t on t.ride_id = r.id
  left join lateral (
    select a.* from public.driver_assignments a where a.ride_id = r.id and (a.released_at is null or a.id = t.assignment_id)
    order by (a.released_at is null) desc limit 1
  ) a on true
  left join public.driver_proposals ap on ap.id = a.proposal_id
  left join lateral (
    select p.* from public.driver_proposals p where p.ride_id = r.id
    order by p.ride_revision desc, p.request_order desc limit 1
  ) p on true
  cross join lateral (
    select coalesce(a.driver_id = p_actor and pool_private.driver_is_member(r.circle_id, ap.driver_family_id, p_actor), false) as allowed,
      (select greatest(f.activated_at, cp.activated_at)
       from pool_private.notification_periods f
       join pool_private.notification_periods cp on cp.scope = 'circle' and cp.parent_id = r.circle_id and cp.member_id = ap.driver_family_id
       where f.scope = 'family' and f.parent_id = ap.driver_family_id and f.member_id = p_actor) as member_since
  ) driver
$$;

create function pool_private.notification_missing_guardians(p_ride uuid)
returns table(child_id uuid, family_id uuid)
language sql stable set search_path = '' as $$
  select rr.child_id, rr.family_id from public.ride_riders rr where rr.ride_id = p_ride and not exists (
    select from public.ride_handoffs h
    join public.family_members fm on fm.family_id = h.family_id and fm.user_id = h.recipient_id
    join auth.users u on u.id = h.recipient_id
    where h.ride_id = rr.ride_id and h.child_id = rr.child_id and h.family_id = rr.family_id and h.status = 'scheduled'
      and fm.removed_at is null and u.email_confirmed_at is not null and not u.is_anonymous)
$$;

create function pool_private.notification_ready_for_pickup(p_ride uuid, p_assignment uuid) returns boolean
language sql stable set search_path = '' as $$
  select exists (
    select from public.rides r join public.driver_assignments a on a.ride_id = r.id
    join public.driver_proposals p on p.id = a.proposal_id join public.vehicles v on v.id = a.vehicle_id
    where r.id = p_ride and a.id = p_assignment and a.released_at is null
      and r.cancelled_at is null and r.revision = a.ride_revision and p.status = 'confirmed'
      and jsonb_array_length(p.roster) > 0 and p.roster = pool_private.ride_roster(r.id)
      and pool_private.driver_is_member(r.circle_id, p.driver_family_id, a.driver_id)
      and v.driver_id = a.driver_id and v.version = a.vehicle_version and v.retired_at is null
      and p.accepted_at is not null and p.restraints_confirmed and p.available_seats between jsonb_array_length(p.roster) and v.passenger_seats
      and not exists (select from public.ride_families rf where rf.ride_id = r.id and rf.status = 'joined'
        and not pool_private.ride_family_active(rf.circle_id, rf.family_id))
      and not exists (select from pool_private.notification_missing_guardians(r.id))
      and not exists (select from public.ride_trips t join public.driver_assignments other on other.id = t.assignment_id
        where t.completed_at is null and (other.driver_id = a.driver_id or other.vehicle_id = a.vehicle_id)))
$$;

create function pool_private.notification_responsibilities(p_actor uuid, p_now timestamptz)
returns table(card_key text, kind text, topic text, priority integer, sort_time timestamptz, quantity integer, home_reply boolean, display jsonb)
language sql stable set search_path = '' as $$
  with eligible as materialized (
    select r.*, jsonb_build_object('ride_id',r.ride_id,'circle_name',r.circle_name,'starts_at',r.starts_at,
        'ends_at',r.ends_at,'timezone',r.timezone,'pickup_summary',r.pickup_summary,
        'destination_summary',r.destination_summary,'can_open_ride',true) as display
    from pool_private.notification_rides(p_actor, p_now) r
    where r.cancelled_at is null and r.completed_at is null and r.can_open_ride
  )
  select 'invitation/' || i.id, 'review_invitation', 'account_invitations', 4, i.expires_at, 1, false,
    jsonb_build_object('invitation_id', i.id, 'invitation_kind', i.kind, 'scope_name', i.scope_name,
      'who', regexp_substr(i.inviter_name,'[^[:space:]]+'))
  from pool_private.notification_pending_invitations i
  where i.recipient_id = p_actor and i.expires_at > p_now
  union all
  select 'ride/' || r.ride_id, duties.kind, duties.topic, duties.priority, duties.sort_time, duties.quantity, duties.home_reply, r.display
  from eligible r
  cross join lateral (
    select 'decide_riders', 'ride_invitations', 4, r.starts_at, 1, r.starts_at < p_now + interval '7 days'
    where r.offer_status = 'invited' and r.started_at is null and r.ends_at > p_now
    union all
    select case when p.vehicle_change_from_proposal_id is not null and p.mode = 'optional_swap'
          and origin.driver_id = p_actor then 'finish_car_change' else 'reply_to_driver_request' end,
      'driving_requests', 4, p.deadline, 1, true
    from public.driver_proposals p
    join public.rides ride on ride.id = p.ride_id
    join public.vehicles vehicle on vehicle.id = p.vehicle_id and vehicle.driver_id = p.driver_id
      and vehicle.version = p.vehicle_version and vehicle.retired_at is null
    left join public.driver_assignments origin on origin.id = p.original_assignment_id
    where p.id = r.proposal_id and p.driver_id = p_actor and p.status = 'pending' and p.accepted_at is null
      and p.deadline > p_now and p.ride_revision = ride.revision and r.started_at is null
      and pool_private.driver_is_member(r.circle_id, p.driver_family_id, p_actor)
      and (p.mode = 'initial' or (p.mode = 'optional_swap' and origin.id = r.assignment_id)
        or (p.mode = 'unavailable' and r.assignment_id is null and origin.release_reason = 'withdrawn'))
    union all
    select 'choose_guardian', 'receiving_guardian', 4, r.starts_at, count(*)::integer, false
    from pool_private.notification_missing_guardians(r.ride_id) m
    where r.offer_status = 'joined' and m.family_id = r.family_id and r.assignment_id is not null
      and r.started_at is null and r.ends_at + interval '12 hours' > p_now
    having count(*) > 0
    union all
    select 'confirm_pickup', 'trip_steps', 3, r.starts_at, (select count(*)::integer from public.ride_riders rr where rr.ride_id = r.ride_id), false
    where r.is_driver and r.started_at is null and r.starts_at <= p_now + interval '60 minutes'
      and r.ends_at + interval '12 hours' > p_now and pool_private.notification_ready_for_pickup(r.ride_id, r.assignment_id)
    union all
    select case h.status when 'scheduled' then 'confirm_pickup' else 'report_arrival' end,
      'trip_steps', 2, r.starts_at, count(*)::integer, false
    from public.ride_handoffs h where h.ride_id = r.ride_id and r.is_driver and r.started_at is not null
      and h.status in ('scheduled', 'picked_up') group by h.status
    union all
    select 'confirm_handoff', 'trip_steps', 1, r.starts_at, count(*)::integer, true
    from public.ride_handoffs h
    where h.ride_id = r.ride_id and h.family_id = r.family_id and r.offer_status = 'joined'
      and h.recipient_id = p_actor and h.status = 'awaiting_handoff'
    having count(*) > 0
  ) duties(kind, topic, priority, sort_time, quantity, home_reply)
$$;

-- A candidate's car substitution preserves the original request. A change
-- starting from an assigned car starts a new request owned by its driver.
create function pool_private.notification_request_root(p_id uuid)
returns public.driver_proposals language sql stable set search_path = '' as $$
  with recursive lineage as (
    select p.* from public.driver_proposals p where p.id = p_id
    union all
    select parent.* from lineage child join public.driver_proposals parent on parent.id = child.vehicle_change_from_proposal_id
    where not exists (select from public.driver_assignments a where a.proposal_id = parent.id)
  )
  select l.* from lineage l order by l.request_order limit 1
$$;

create function pool_private.notification_update_sources(p_actor uuid, p_now timestamptz)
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
  select 'member/' || f.family_id || '/' || coalesce(f.circle_id,f.subject_id), 'fact/' || f.id,
    f.kind, 'membership', f.occurred_at, false, false,
    jsonb_strip_nulls(jsonb_build_object('family_id', case when f.circle_id is null then f.family_id end,
      'circle_id', f.circle_id, 'scope_name', case when f.circle_id is not null then family.name end,
      'circle_name', c.name, 'who',regexp_substr(pr.display_name,'[^[:space:]]+')))
  from latest_membership f join public.families family on family.id = f.family_id
  left join public.circles c on c.id = f.circle_id
  left join public.profiles pr on pr.id = f.subject_id
  where f.actor_id is distinct from p_actor and (
    (f.kind in ('guardian_joined','guardian_left') and f.subject_id <> p_actor and pool_private.owns_family(f.family_id)
      and exists (select from pool_private.notification_periods fp where fp.scope = 'family'
        and fp.parent_id = f.family_id and fp.member_id = p_actor and fp.activated_at <= f.occurred_at))
    or (f.kind in ('circle_joined','circle_left') and pool_private.coordinates(f.circle_id)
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

-- Order and visibility are shared by all notification surfaces. Source keys
-- are private; clients acknowledge only an opaque digest of each card version.
create function pool_private.notification_action_cards(p_actor uuid, p_now timestamptz, p_settings jsonb)
returns table(key text, version text, priority integer, sort_time timestamptz, on_card boolean, home_reply boolean, invitation boolean, payload jsonb)
language sql stable set search_path = '' as $$
  with duties as (
    select d.*, p_settings->>d.topic as mode
    from pool_private.notification_responsibilities(p_actor,p_now) d where p_settings->>d.topic <> 'off'
  ), grouped as (
    select d.card_key, (array_agg(d.priority order by d.priority,d.sort_time,d.kind))[1] as priority,
      (array_agg(d.sort_time order by d.priority,d.sort_time,d.kind))[1] as sort_time,
      (array_agg(d.display))[1] as display, bool_or(d.mode = 'on') as on_card,
      bool_or(d.home_reply and d.mode = 'on') as home_reply,
      bool_or(d.kind = 'review_invitation' and d.mode = 'on') as invitation,
      jsonb_agg(jsonb_build_object('kind',d.kind,'quantity',d.quantity,'mode',d.mode)
        order by d.priority,case d.kind when 'confirm_pickup' then 0 else 1 end,d.sort_time,d.kind) as responsibilities
    from duties d group by d.card_key
  )
  select g.card_key, md5(g.card_key || g.priority || g.sort_time || g.responsibilities::text), g.priority, g.sort_time, g.on_card, g.home_reply, g.invitation,
    g.display || jsonb_build_object('key',g.card_key,'responsibilities',g.responsibilities)
  from grouped g
$$;

create function pool_private.notification_update_cards(p_actor uuid, p_now timestamptz, p_settings jsonb, p_read_through jsonb)
returns table(key text, version text, occurred_at timestamptz, topic text, on_card boolean, unread boolean, home boolean,
  source_keys text[], unread_keys text[], payload jsonb)
language sql stable set search_path = '' as $$
  with visible as (
    select s.*, not s.seeded and marker.source_key is null
      and s.occurred_at > coalesce((p_read_through->>s.topic)::timestamptz,'-infinity'::timestamptz) as unread
    from pool_private.notification_update_sources(p_actor,p_now) s
    left join pool_private.notification_reads marker on marker.user_id = p_actor and marker.source_key = s.source_key
    where p_settings->>s.topic <> 'off'
  ), grouped as (
    select v.group_key, max(v.occurred_at) as occurred_at, v.topic, bool_or(v.unread) as unread,
      bool_or(v.home) as home, array_agg(distinct v.source_key order by v.source_key) as source_keys,
      array_agg(distinct v.source_key order by v.source_key) filter (where v.unread) as unread_keys,
      (array_agg(v.display || jsonb_build_object('kind',v.kind) order by v.occurred_at desc,v.source_key desc))[1] as display,
      count(distinct v.source_key) as quantity
    from visible v group by v.group_key,v.topic
  )
  select g.group_key, ident.version, g.occurred_at, g.topic, p_settings->>g.topic = 'on', g.unread,g.home,
    g.source_keys,g.unread_keys, g.display || jsonb_build_object('key',g.group_key,'version',ident.version,
      'topic',g.topic,'occurred_at',g.occurred_at,'unread',g.unread,'quantity',g.quantity)
  from grouped g
  cross join lateral (select md5(g.group_key || g.topic || array_to_string(g.source_keys,',')) as version) ident
$$;

create function pool_private.notification_preferences() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_actor uuid := pool_private.require_actor(); v_row pool_private.notification_preferences_store;
begin
  select * into v_row from pool_private.notification_preferences_store where user_id = v_actor;
  return jsonb_build_object('version',coalesce(v_row.version,0),'settings',pool_private.notification_defaults() || coalesce(v_row.settings,'{}'),
    'defaults',pool_private.notification_defaults());
end $$;

create function pool_private.save_notification_preferences(p_settings jsonb, p_version integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_defaults jsonb := pool_private.notification_defaults();
  v_row pool_private.notification_preferences_store;
  v_watermarks jsonb;
  v_saved_at timestamptz;
begin
  if p_version is null or p_version < 0 or jsonb_typeof(p_settings) is distinct from 'object' then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  if (select array_agg(k order by k) from jsonb_object_keys(p_settings) k)
      is distinct from (select array_agg(k order by k) from jsonb_object_keys(v_defaults) k)
    or exists (select from jsonb_each_text(p_settings) pair where pair.value is null or pair.value not in ('on','quiet','off')) then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  insert into pool_private.notification_preferences_store(user_id) values (v_actor) on conflict do nothing;
  select * into v_row from pool_private.notification_preferences_store where user_id = v_actor for update;
  if v_row.version <> p_version then
    return jsonb_build_object('conflict',true,'version',v_row.version,'settings',v_defaults || v_row.settings,'defaults',v_defaults);
  end if;
  v_saved_at := clock_timestamp();
  select coalesce(jsonb_object_agg(pair.key,v_saved_at),'{}') into v_watermarks
  from jsonb_each_text(v_row.settings) pair where pair.value = 'off' and p_settings->>pair.key <> 'off';
  update pool_private.notification_preferences_store
  set settings = p_settings, version = v_row.version + 1, read_through = v_row.read_through || v_watermarks
  where user_id = v_actor;
  return jsonb_build_object('conflict',false,'version',v_row.version + 1,'settings',p_settings,'defaults',v_defaults);
end $$;

create function pool_private.notification_summary() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_now timestamptz := clock_timestamp();
  v_row pool_private.notification_preferences_store;
  v_settings jsonb;
  v_summary jsonb;
begin
  select * into v_row from pool_private.notification_preferences_store where user_id = v_actor;
  v_settings := pool_private.notification_defaults() || coalesce(v_row.settings,'{}');
  with actions as (
    select count(*) filter (where a.on_card) as action_count, count(*) filter (where a.invitation) as invitation_count,
      count(*) filter (where a.home_reply) as home_reply_count
    from pool_private.notification_action_cards(v_actor,v_now,v_settings) a
  ), updates as materialized (
    select * from pool_private.notification_update_cards(v_actor,v_now,v_settings,coalesce(v_row.read_through,'{}')) u where u.on_card
  ), home as (
    select u.* from updates u join public.rides r on r.id = (u.payload->>'ride_id')::uuid
    where u.home and (u.payload->>'can_open_ride')::boolean and r.cancelled_at is null and r.ends_at > v_now
      and u.occurred_at >= v_now - interval '72 hours'
      and not exists (select from public.ride_trips t where t.ride_id = r.id and t.completed_at is not null)
    order by u.occurred_at desc,u.key desc limit 5
  ), delivered as (
    insert into pool_private.notification_deliveries(user_id,version,source_keys,occurred_at)
    select v_actor,version,source_keys,occurred_at from home order by version
    on conflict do nothing
  )
  select to_jsonb(actions) || jsonb_build_object('unread_count',(select count(*) from updates where unread),
    'home_updates',coalesce((select jsonb_agg(payload order by occurred_at desc,key desc) from home),'[]'))
  into v_summary from actions;
  return v_summary;
end $$;

create function pool_private.notifications(p_section text, p_cursor text, p_limit integer) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_now timestamptz := clock_timestamp();
  v_row pool_private.notification_preferences_store;
  v_settings jsonb;
  v_cursor jsonb;
  v_time timestamptz;
  v_priority integer;
  v_key text;
  v_digest text;
  v_total integer;
  v_page jsonb;
  v_next text;
  v_unread text[];
  v_snapshot uuid;
begin
  if p_section is null or p_section not in ('actions','updates') or p_limit is null or p_limit not between 1 and 100 then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  if p_cursor is not null then
    begin
      if length(p_cursor) > 512 then raise data_exception; end if;
      v_cursor := p_cursor::jsonb;
      v_time := (v_cursor->>'time')::timestamptz;
      v_priority := (v_cursor->>'priority')::integer;
      v_key := v_cursor->>'key';
      if v_cursor->>'section' is distinct from p_section or not coalesce(isfinite(v_time),false)
        or nullif(v_key,'') is null or not coalesce(v_cursor->>'digest' ~ '^[0-9a-f]{32}$',false)
        or (p_section = 'actions' and not coalesce(v_priority between 1 and 4,false))
        or (p_section = 'updates' and v_priority is not null) then raise data_exception; end if;
    exception when data_exception then
      raise exception 'invalid_notification_cursor' using errcode = 'PT400';
    end;
  end if;
  select * into v_row from pool_private.notification_preferences_store where user_id = v_actor;
  v_settings := pool_private.notification_defaults() || coalesce(v_row.settings,'{}');
  if p_section = 'actions' then
    with cards as materialized (
      select * from pool_private.notification_action_cards(v_actor,v_now,v_settings)
    ), totals as (
      select count(*) as total, md5(coalesce(string_agg(c.version,',' order by c.priority,c.sort_time,c.key),'')) as digest from cards c
    ), page as materialized (
      select c.* from cards c cross join totals t
      where v_cursor is null or t.digest is distinct from v_cursor->>'digest' or (c.priority,c.sort_time,c.key) > (v_priority,v_time,v_key)
      order by c.priority,c.sort_time,c.key limit p_limit + 1
    ), shown as (
      select * from page order by priority,sort_time,key limit p_limit
    )
    select t.total,t.digest,
      coalesce((select jsonb_agg(payload order by priority,sort_time,key) from shown),'[]'),
      case when (select count(*) from page) > p_limit then (
        select jsonb_build_object('section',p_section,'priority',priority,'time',sort_time,'key',key,'digest',t.digest)::text
        from shown order by priority desc,sort_time desc,key desc limit 1) end
    into v_total,v_digest,v_page,v_next from totals t;
  else
    with cards as materialized (
      select * from pool_private.notification_update_cards(v_actor,v_now,v_settings,coalesce(v_row.read_through,'{}'))
    ), totals as (
      select count(*) as total, md5(coalesce(string_agg(c.version,',' order by c.occurred_at desc,c.key desc),'')) as digest from cards c
    ), page as materialized (
      select c.* from cards c cross join totals t
      where v_cursor is null or t.digest is distinct from v_cursor->>'digest' or (c.occurred_at,c.key) < (v_time,v_key)
      order by c.occurred_at desc,c.key desc limit p_limit + 1
    ), shown as (
      select * from page order by occurred_at desc,key desc limit p_limit
    ), delivered as (
      insert into pool_private.notification_deliveries(user_id,version,source_keys,occurred_at)
      select v_actor,version,source_keys,occurred_at from shown order by version
      on conflict do nothing
    )
    select t.total,t.digest,coalesce((select jsonb_agg(payload order by occurred_at desc,key desc) from shown),'[]'),
      case when (select count(*) from page) > p_limit then (
        select jsonb_build_object('section',p_section,'time',occurred_at,'key',key,'digest',t.digest)::text
        from shown order by occurred_at,key limit 1) end,
      case when v_cursor is null or t.digest is distinct from v_cursor->>'digest' then (
        select array_agg(distinct k order by k) from cards c cross join unnest(c.unread_keys) k) end
    into v_total,v_digest,v_page,v_next,v_unread from totals t;
    if cardinality(v_unread) > 0 then
      insert into pool_private.notification_snapshots(user_id,settings_version,digest,captured_at,expires_at,source_keys)
      values (v_actor,coalesce(v_row.version,0),md5(v_digest || array_to_string(v_unread,',')),v_now,v_now + interval '1 hour',v_unread)
      on conflict (user_id,settings_version,digest) do update
      set expires_at = greatest(pool_private.notification_snapshots.expires_at,excluded.expires_at),
        id = case when pool_private.notification_snapshots.expires_at <= v_now then excluded.id else pool_private.notification_snapshots.id end,
        captured_at = case when pool_private.notification_snapshots.expires_at <= v_now then excluded.captured_at else pool_private.notification_snapshots.captured_at end
      returning id into v_snapshot;
    end if;
  end if;
  return jsonb_build_object('items',v_page,'total',v_total,'next_cursor',v_next,'server_time',v_now,
    'digest',v_digest,'snapshot',v_snapshot,'restarted',v_cursor is not null and v_digest is distinct from v_cursor->>'digest');
end $$;

create function pool_private.mark_notifications_read(p_keys text[], p_snapshot uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_now timestamptz := clock_timestamp();
  v_row pool_private.notification_preferences_store;
  v_settings jsonb;
  v_sources text[];
begin
  if (p_keys is null) = (p_snapshot is null) or (p_keys is not null and
    (cardinality(p_keys) not between 1 and 100 or array_ndims(p_keys) <> 1
      or exists (select from unnest(p_keys) k where k is null or length(k) > 128))) then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  -- Serialize with saves even for an account still using the defaults.
  insert into pool_private.notification_preferences_store(user_id) values (v_actor) on conflict do nothing;
  select * into v_row from pool_private.notification_preferences_store where user_id = v_actor for share;
  v_settings := pool_private.notification_defaults() || coalesce(v_row.settings,'{}');
  if p_snapshot is not null then
    select source_keys into v_sources from pool_private.notification_snapshots
    where id = p_snapshot and user_id = v_actor and expires_at > v_now and settings_version = coalesce(v_row.version,0);
    if not found then raise exception 'notification_snapshot_expired' using errcode = 'PT409'; end if;
  else
    select array_agg(distinct k) into v_sources
    from pool_private.notification_deliveries delivery
    cross join unnest(delivery.source_keys) k
    where delivery.user_id = v_actor and delivery.version = any(p_keys);
  end if;
  insert into pool_private.notification_reads(user_id,source_key,occurred_at)
  select v_actor,s.source_key,max(s.occurred_at)
  from pool_private.notification_update_sources(v_actor,v_now) s
  where s.source_key = any(v_sources) and v_settings->>s.topic <> 'off'
  group by s.source_key on conflict do nothing;
end $$;

create function pool_private.pending_account_invitations_page(p_cursor text, p_limit integer, p_target_id uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_now timestamptz := clock_timestamp();
  v_time timestamptz;
  v_id uuid;
begin
  if p_limit is null or p_limit not between 1 and 100 then raise exception 'validation' using errcode = 'PT400'; end if;
  if p_cursor is not null then
    begin
      if length(p_cursor) > 160 then raise data_exception; end if;
      v_time := (p_cursor::jsonb->>'time')::timestamptz;
      v_id := (p_cursor::jsonb->>'id')::uuid;
      if v_id is null or not coalesce(isfinite(v_time),false) then raise data_exception; end if;
    exception when data_exception then
      raise exception 'invalid_invitation_cursor' using errcode = 'PT400';
    end;
  end if;
  return (
    with page as materialized (
      select i.id,i.kind,i.scope_name,i.inviter_name,i.created_at,i.expires_at
      from pool_private.notification_pending_invitations i
      where i.recipient_id = v_actor and i.expires_at > v_now and i.id is distinct from p_target_id and (v_id is null or (i.created_at,i.id) < (v_time,v_id))
      order by i.created_at desc,i.id desc limit p_limit + 1
    ), shown as (
      select * from page order by created_at desc,id desc limit p_limit
    ), target_row as materialized (
      -- Look up by primary key before filtering so a targeted link never
      -- scans a recipient's pending invitation history.
      select i.* from public.invitations i where v_id is null and i.id = p_target_id
    ), target as (
      select i.id,i.kind,coalesce(f.name,c.name) as scope_name,
        pool_private.inviter_name_for(i.created_by) as inviter_name,i.created_at,i.expires_at
      from target_row i
      left join public.families f on f.id = i.family_id
      left join public.circles c on c.id = i.circle_id
      where i.recipient_id = v_actor and i.delivery_mode = 'account'
        and i.consumed_at is null and i.revoked_at is null and i.declined_at is null
        and i.expires_at > v_now and pool_private.inviter_authorized(i.id)
    )
    select jsonb_build_object('items',coalesce((select jsonb_agg(to_jsonb(shown) order by created_at desc,id desc) from shown),'[]'),
      'target',(select to_jsonb(target) from target),
      'next_cursor',case when (select count(*) from page) > p_limit then (
        select jsonb_build_object('time',created_at,'id',id)::text from shown order by created_at,id limit 1) end));
end $$;

create function public.notification_summary() returns jsonb
language sql security invoker set search_path = '' as $$ select pool_private.notification_summary() $$;
create function public.notifications(p_section text,p_cursor text default null,p_limit integer default 25) returns jsonb
language sql security invoker set search_path = '' as $$ select pool_private.notifications(p_section,p_cursor,p_limit) $$;
create function public.notification_preferences() returns jsonb
language sql security invoker set search_path = '' as $$ select pool_private.notification_preferences() $$;
create function public.save_notification_preferences(p_settings jsonb,p_version integer) returns jsonb
language sql security invoker set search_path = '' as $$ select pool_private.save_notification_preferences(p_settings,p_version) $$;
create function public.mark_notifications_read(p_keys text[] default null,p_snapshot uuid default null) returns void
language sql security invoker set search_path = '' as $$ select pool_private.mark_notifications_read(p_keys,p_snapshot) $$;
create function public.pending_account_invitations_page(p_cursor text default null,p_limit integer default 25,p_target_id uuid default null) returns jsonb
language sql security invoker set search_path = '' as $$ select pool_private.pending_account_invitations_page(p_cursor,p_limit,p_target_id) $$;

revoke all on pool_private.notification_preferences_store, pool_private.notification_periods, pool_private.notification_facts,
  pool_private.notification_request_periods, pool_private.notification_reads, pool_private.notification_deliveries, pool_private.notification_snapshots,
  pool_private.notification_epoch, pool_private.notification_pending_invitations from public, anon, authenticated;
revoke all on function pool_private.notification_membership_transition(), pool_private.notification_proposal_transition(),
  pool_private.notification_assignment_transition(), pool_private.notification_designation_transition(),
  pool_private.notification_roster(uuid,uuid), pool_private.notification_rider_change(uuid,uuid,text),
  pool_private.notification_defaults(),
  pool_private.notification_rides(uuid,timestamptz), pool_private.notification_missing_guardians(uuid),
  pool_private.notification_ready_for_pickup(uuid,uuid), pool_private.notification_responsibilities(uuid,timestamptz),
  pool_private.notification_request_root(uuid), pool_private.notification_update_sources(uuid,timestamptz),
  pool_private.notification_action_cards(uuid,timestamptz,jsonb), pool_private.notification_update_cards(uuid,timestamptz,jsonb,jsonb)
  from public, anon, authenticated;
revoke all on function
  pool_private.notification_summary(), pool_private.notifications(text,text,integer), pool_private.notification_preferences(),
  pool_private.save_notification_preferences(jsonb,integer), pool_private.mark_notifications_read(text[],uuid),
  pool_private.pending_account_invitations_page(text,integer,uuid),
  public.notification_summary(), public.notifications(text,text,integer), public.notification_preferences(),
  public.save_notification_preferences(jsonb,integer), public.mark_notifications_read(text[],uuid),
  public.pending_account_invitations_page(text,integer,uuid) from public, anon, authenticated;
grant execute on function
  pool_private.notification_summary(), pool_private.notifications(text,text,integer), pool_private.notification_preferences(),
  pool_private.save_notification_preferences(jsonb,integer), pool_private.mark_notifications_read(text[],uuid),
  pool_private.pending_account_invitations_page(text,integer,uuid),
  public.notification_summary(), public.notifications(text,text,integer), public.notification_preferences(),
  public.save_notification_preferences(jsonb,integer), public.mark_notifications_read(text[],uuid),
  public.pending_account_invitations_page(text,integer,uuid) to authenticated;

select cron.schedule('pool-notification-pruning','34 4 * * *',$$
  delete from pool_private.notification_facts where occurred_at <= clock_timestamp() - interval '30 days';
  delete from pool_private.notification_reads where occurred_at <= clock_timestamp() - interval '30 days';
  delete from pool_private.notification_deliveries where occurred_at <= clock_timestamp() - interval '30 days';
  delete from pool_private.notification_snapshots where expires_at <= clock_timestamp();
  delete from pool_private.notification_request_periods binding using public.driver_proposals p
    where p.id = binding.proposal_id and p.closed_at <= clock_timestamp() - interval '30 days'
      and not exists (select from public.driver_assignments a where a.proposal_id = p.id
        and (a.released_at is null or a.released_at > clock_timestamp() - interval '30 days'));
$$);
