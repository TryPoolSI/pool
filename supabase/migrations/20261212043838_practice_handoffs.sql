-- Outbound practice handoffs. A request and its decision are distinct from
-- physical custody, which is still recorded through ride_handoffs/events.
create table public.circle_handoff_preferences (
  circle_id uuid not null,
  family_id uuid not null,
  adult_id uuid not null,
  available boolean not null,
  version integer not null default 1 check (version > 0),
  primary key (circle_id, family_id, adult_id),
  foreign key (circle_id, family_id) references public.circle_families(circle_id, family_id),
  foreign key (family_id, adult_id) references public.family_members(family_id, user_id)
);

create table public.child_handoff_adults (
  child_id uuid not null,
  child_family_id uuid not null,
  circle_id uuid not null,
  adult_id uuid not null,
  adult_family_id uuid not null,
  approved_by uuid not null,
  revoked_at timestamptz,
  version integer not null default 1 check (version > 0),
  primary key (child_id, circle_id, adult_id, adult_family_id),
  foreign key (child_id, child_family_id) references public.children(id, family_id),
  foreign key (child_family_id, approved_by) references public.family_members(family_id, user_id),
  foreign key (circle_id, child_family_id) references public.circle_families(circle_id, family_id),
  foreign key (circle_id, adult_family_id, adult_id) references public.circle_handoff_preferences(circle_id, family_id, adult_id),
  check (child_family_id <> adult_family_id)
);
create index child_handoff_adult_membership on public.child_handoff_adults(adult_family_id, adult_id, circle_id);

alter table public.ride_riders add column enrollment_id uuid not null default gen_random_uuid() unique;

create table public.ride_handoff_requests (
  id uuid primary key,
  ride_id uuid not null,
  circle_id uuid not null,
  child_id uuid not null,
  child_family_id uuid not null,
  -- Historical binding survives removal of the active enrollment.
  enrollment_id uuid not null,
  requested_by uuid not null,
  adult_id uuid not null,
  adult_family_id uuid not null,
  terms bytea not null check (octet_length(terms) = 32),
  creation_revision integer not null check (creation_revision > 0),
  creation_version integer not null check (creation_version >= 0),
  created_at timestamptz not null,
  reply_deadline timestamptz not null,
  accepted_at timestamptz,
  closed_at timestamptz,
  closed_reason text check (closed_reason in ('replaced', 'declined', 'withdrawn', 'paused', 'revoked',
    'membership', 'rider_removed', 'cancelled', 'confirmed_driver')),
  status text not null default 'pending' check (status in ('pending', 'accepted', 'closed')),
  foreign key (ride_id, circle_id) references public.rides(id, circle_id),
  foreign key (ride_id, child_family_id) references public.ride_families(ride_id, family_id),
  foreign key (child_id, child_family_id) references public.children(id, family_id),
  foreign key (child_family_id, requested_by) references public.family_members(family_id, user_id),
  foreign key (child_id, circle_id, adult_id, adult_family_id)
    references public.child_handoff_adults(child_id, circle_id, adult_id, adult_family_id),
  unique (id, ride_id, child_id, child_family_id, requested_by),
  check (created_at < reply_deadline),
  check (accepted_at is null or (accepted_at >= created_at and accepted_at < reply_deadline)),
  check ((status = 'pending' and accepted_at is null and closed_at is null and closed_reason is null)
    or (status = 'accepted' and accepted_at is not null and closed_at is null and closed_reason is null)
    or (status = 'closed' and closed_at is not null and closed_reason is not null))
);
create unique index handoff_open_enrollment on public.ride_handoff_requests(enrollment_id) where status <> 'closed';
create index handoff_request_actor on public.ride_handoff_requests(adult_id, id);
create index handoff_request_ride on public.ride_handoff_requests(ride_id, child_id);
create index handoff_request_settings on public.ride_handoff_requests(circle_id, adult_family_id, adult_id, reply_deadline) where status <> 'closed';

create table pool_private.handoff_responses (
  command_id uuid primary key,
  request_id uuid not null references public.ride_handoff_requests(id),
  actor_id uuid not null references public.profiles(id),
  action text not null check (action in ('accept', 'decline', 'withdraw')),
  expected_version integer not null check (expected_version > 0)
);

alter table public.circle_handoff_preferences enable row level security;
alter table public.child_handoff_adults enable row level security;
alter table public.ride_handoff_requests enable row level security;
alter table pool_private.handoff_responses enable row level security;
revoke all on public.circle_handoff_preferences, public.child_handoff_adults,
  public.ride_handoff_requests, pool_private.handoff_responses from public, anon, authenticated;

alter table public.ride_handoffs
  alter column recipient_id drop not null,
  alter column recipient_name drop not null,
  add column recipient_kind text not null default 'guardian',
  add column external_request_id uuid,
  add constraint handoff_recipient_shape check (
    (recipient_kind = 'guardian' and external_request_id is null and recipient_id is not null and recipient_name is not null)
    or (recipient_kind = 'external' and external_request_id is not null and recipient_id is null and recipient_name is null)),
  add constraint handoff_bound_request foreign key (external_request_id, ride_id, child_id, family_id, designated_by)
    references public.ride_handoff_requests(id, ride_id, child_id, child_family_id, requested_by);
create unique index current_external_handoff on public.ride_handoffs(external_request_id) where external_request_id is not null;

create function pool_private.practice_account(p_adult uuid, p_at timestamptz) returns boolean
language sql stable set search_path = '' as $$
  select exists(select 1 from auth.users where id = p_adult and email is not null and email_confirmed_at is not null
    and not is_anonymous and deleted_at is null and (banned_until is null or banned_until <= p_at))
$$;

create function pool_private.practice_member(p_circle uuid, p_family uuid, p_adult uuid, p_at timestamptz) returns boolean
language sql stable set search_path = '' as $$
  select pool_private.practice_account(p_adult, p_at)
    and pool_private.driver_is_member(p_circle, p_family, p_adult)
$$;

create function pool_private.practice_volunteer(p_circle uuid, p_family uuid, p_adult uuid, p_at timestamptz) returns boolean
language sql stable set search_path = '' as $$
  select pool_private.practice_member(p_circle, p_family, p_adult, p_at)
    and exists(select 1 from public.circle_handoff_preferences
      where circle_id = p_circle and family_id = p_family and adult_id = p_adult and available)
$$;

create function pool_private.practice_eligible(p_ride public.rides, p_rider public.ride_riders,
  p_family uuid, p_adult uuid, p_at timestamptz) returns boolean
language sql stable set search_path = '' as $$
  select p_ride.cancelled_at is null and p_ride.direction = 'outbound'
    and p_rider.ride_id = p_ride.id and p_rider.family_id <> p_family
    and pool_private.ride_family_active(p_ride.circle_id, p_rider.family_id)
    and exists(select 1 from public.ride_families where ride_id = p_ride.id
      and family_id = p_rider.family_id and status = 'joined')
    and pool_private.practice_volunteer(p_ride.circle_id, p_family, p_adult, p_at)
    and exists(select 1 from public.child_handoff_adults where child_id = p_rider.child_id
      and child_family_id = p_rider.family_id and circle_id = p_ride.circle_id
      and adult_id = p_adult and adult_family_id = p_family and revoked_at is null)
    and not exists(select 1 from public.driver_assignments
      where ride_id = p_ride.id and driver_id = p_adult and released_at is null)
$$;

create function pool_private.practice_terms(p_ride public.rides) returns bytea
language sql stable set search_path = '' as $$
  select extensions.digest(convert_to(jsonb_build_array(p_ride.circle_id, p_ride.direction,
    extract(epoch from p_ride.starts_at), extract(epoch from p_ride.ends_at), p_ride.timezone,
    p_ride.destination_summary, locations.destination)::text, 'UTF8'), 'sha256')
  from public.ride_locations locations where locations.ride_id = p_ride.id
$$;

-- One evaluation for status projections and first pickup. A closed request
-- stays on its child until an explicit replacement or enrollment removal.
create function pool_private.practice_arrangement(p_ride public.rides, p_rider public.ride_riders,
  p_handoff public.ride_handoffs, p_request public.ride_handoff_requests,
  p_started boolean, p_at timestamptz) returns text
language sql stable set search_path = '' as $$
  select case
    when p_handoff.ride_id is null then 'missing'
    when p_started then case when p_handoff.recipient_kind = 'external' then 'accepted' else 'guardian' end
    when p_handoff.recipient_kind = 'guardian' then case when exists(
      select 1 from public.family_members fm join auth.users u on u.id = fm.user_id
      where fm.family_id = p_handoff.family_id and fm.user_id = p_handoff.recipient_id and fm.removed_at is null
        and u.email_confirmed_at is not null and not u.is_anonymous) then 'guardian' else 'missing' end
    when p_request.status = 'closed' then p_request.closed_reason
    when p_at >= p_ride.ends_at or (p_request.status = 'pending' and p_at >= p_request.reply_deadline) then 'expired'
    when p_request.enrollment_id is distinct from p_rider.enrollment_id
      or p_request.terms is distinct from pool_private.practice_terms(p_ride)
      or not coalesce(pool_private.practice_eligible(p_ride, p_rider, p_request.adult_family_id, p_request.adult_id, p_at), false)
      then 'invalid'
    else p_request.status
  end
$$;

create function pool_private.practice_can_request(p_ride public.rides, p_rider public.ride_riders,
  p_started boolean, p_at timestamptz) returns boolean
language sql stable set search_path = '' as $$
  select p_rider.ride_id = p_ride.id and pool_private.participates(p_ride.id, p_rider.family_id)
    and p_ride.cancelled_at is null and p_ride.direction = 'outbound'
    and not p_started and p_at < p_ride.starts_at - interval '15 minutes'
$$;

create function pool_private.close_practice_requests(p_ids uuid[], p_reason text) returns void
language sql set search_path = '' as $$
  with closed as (
    update public.ride_handoff_requests set status = 'closed', closed_at = clock_timestamp(), closed_reason = p_reason
    where id = any(p_ids) and status <> 'closed' returning id
  )
  update public.ride_handoffs set version = version + 1
  where external_request_id in (select id from closed)
$$;

create function pool_private.practice_ride_families(p_ride uuid, p_extra uuid) returns uuid[]
language sql stable set search_path = '' as $$
  select coalesce(array_agg(family_id order by family_id), '{}'::uuid[]) from (
    select family_id from public.ride_families where ride_id = p_ride
    union select driver_family_id from public.driver_proposals where ride_id = p_ride and status in ('pending', 'confirmed')
    union select q.adult_family_id from public.ride_handoffs h
      join public.ride_handoff_requests q on q.id = h.external_request_id where h.ride_id = p_ride
    union select p_extra where p_extra is not null
  ) roots
$$;

create or replace function pool_private.lock_driver_ride(p_ride uuid, p_driver_family uuid default null) returns public.rides
language plpgsql security definer set search_path = '' as $$
declare
  r public.rides;
  roots uuid[];
begin
  perform pool_private.require_actor();
  roots := pool_private.practice_ride_families(p_ride, p_driver_family);
  perform 1 from public.families where id = any(roots) order by id for update;
  select * into r from public.rides where id = p_ride;
  if not found then raise exception 'unavailable' using errcode = 'PT404'; end if;
  perform 1 from public.circles where id = r.circle_id for update;
  select * into r from public.rides where id = p_ride for update;
  if roots is distinct from pool_private.practice_ride_families(p_ride, p_driver_family) then
    raise exception 'stale_handoff' using errcode = 'PT409';
  end if;
  return r;
end $$;

create or replace function pool_private.lock_own_ride(p_ride uuid, p_family uuid) returns public.rides
language plpgsql security definer set search_path = '' as $$
declare
  r public.rides := pool_private.lock_driver_ride(p_ride, p_family);
begin
  if not pool_private.member_of(p_family) or not pool_private.ride_family_active(r.circle_id, p_family)
    or not exists(select 1 from public.ride_families where ride_id = p_ride and family_id = p_family) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  return r;
end $$;

create function pool_private.handoff_settings(p_family_id uuid)
returns table(circle_id uuid, circle_name text, available boolean, availability_version integer, adults jsonb)
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := pool_private.require_actor();
  observed_at timestamptz := clock_timestamp();
begin
  if not pool_private.member_of(p_family_id) then raise exception 'unavailable' using errcode = 'PT404'; end if;
  return query
    select c.id, c.name, coalesce(own.available, false), coalesce(own.version, 0),
      coalesce((select jsonb_agg(jsonb_build_object(
        'adult_id', pref.adult_id, 'family_id', pref.family_id, 'name', p.display_name, 'family_name', f.name,
        'available', pool_private.practice_volunteer(c.id, pref.family_id, pref.adult_id, observed_at),
        'approvals', (select jsonb_agg(jsonb_build_object('child_id', h.child_id, 'version', h.version,
          'approved', h.revoked_at is null) order by h.child_id)
          from public.child_handoff_adults h where h.circle_id = c.id and h.child_family_id = p_family_id
            and h.adult_id = pref.adult_id and h.adult_family_id = pref.family_id))
        order by p.display_name, pref.adult_id)
      from public.circle_handoff_preferences pref
      join public.profiles p on p.id = pref.adult_id
      join public.families f on f.id = pref.family_id
      where pref.circle_id = c.id and pref.family_id <> p_family_id and (
        pool_private.practice_volunteer(c.id, pref.family_id, pref.adult_id, observed_at)
        or exists(select 1 from public.child_handoff_adults h where h.circle_id = c.id and h.child_family_id = p_family_id
          and h.adult_id = pref.adult_id and h.adult_family_id = pref.family_id and h.revoked_at is null)
      )), '[]'::jsonb)
    from public.circle_families cf join public.circles c on c.id = cf.circle_id
    left join public.circle_handoff_preferences own on own.circle_id = c.id
      and own.family_id = p_family_id and own.adult_id = actor
    where cf.family_id = p_family_id and cf.removed_at is null
    order by c.name, c.id;
end $$;

create function pool_private.handoff_candidates(p_ride_id uuid, p_child_id uuid)
returns table(adult_id uuid, adult_family_id uuid, adult_name text, family_name text)
language plpgsql security definer set search_path = '' as $$
declare
  r public.rides;
  rr public.ride_riders;
  observed_at timestamptz := clock_timestamp();
begin
  perform pool_private.require_actor();
  select * into r from public.rides where id = p_ride_id;
  select * into rr from public.ride_riders where ride_id = p_ride_id and child_id = p_child_id;
  if not coalesce(pool_private.practice_can_request(r, rr,
    exists(select 1 from public.ride_trips where ride_id = p_ride_id), observed_at), false) then return; end if;
  return query select approval.adult_id, approval.adult_family_id, p.display_name, f.name
    from public.child_handoff_adults approval
    join public.profiles p on p.id = approval.adult_id
    join public.families f on f.id = approval.adult_family_id
    where approval.child_id = rr.child_id and approval.circle_id = r.circle_id
      and pool_private.practice_eligible(r, rr, approval.adult_family_id, approval.adult_id, observed_at)
    order by p.display_name, approval.adult_id;
end $$;

-- Shared by the preview and the locked writes, with one clock reading per check.
create function pool_private.practice_impact(p_circle uuid, p_adult_family uuid, p_adult uuid,
  p_child_family uuid, p_child uuid, p_at timestamptz)
returns table(request_id uuid, ride_id uuid, version integer, child_name text, destination text, ends_at timestamptz, timezone text)
language sql stable set search_path = '' as $$
  select q.id, r.id, h.version, rr.display_name, r.destination_summary, r.ends_at, r.timezone
  from public.ride_handoff_requests q
  join public.ride_handoffs h on h.external_request_id = q.id
  join public.ride_riders rr on rr.enrollment_id = q.enrollment_id
  join public.rides r on r.id = q.ride_id
  where q.circle_id = p_circle and q.adult_family_id = p_adult_family and q.adult_id = p_adult
    and (p_child is null or (q.child_family_id = p_child_family and q.child_id = p_child))
    and r.cancelled_at is null and not exists(select 1 from public.ride_trips where ride_id = r.id)
    and ((q.status = 'pending' and q.reply_deadline > p_at) or (q.status = 'accepted' and r.ends_at > p_at))
$$;

create function pool_private.practice_impact_key(p_ids uuid[], p_versions integer[]) returns text
language sql immutable set search_path = '' as $$
  select encode(extensions.digest(convert_to(jsonb_build_array(p_ids, p_versions)::text, 'UTF8'), 'sha256'), 'hex')
$$;

create function pool_private.authorize_practice_setting(p_family uuid, p_circle uuid, p_adult_family uuid,
  p_adult uuid, p_child uuid) returns void
language plpgsql set search_path = '' as $$
declare
  actor uuid := pool_private.require_actor();
begin
  if not pool_private.member_of(p_family) or not pool_private.ride_family_active(p_circle, p_family)
    or (p_child is null and (p_family is distinct from p_adult_family or actor is distinct from p_adult))
    or (p_child is not null and (p_family = p_adult_family or not exists(
      select 1 from public.children where id = p_child and family_id = p_family))) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
end $$;

create function pool_private.handoff_change_impact(p_family_id uuid, p_circle_id uuid,
  p_adult_family_id uuid, p_adult_id uuid, p_child_id uuid)
returns table(affected_count integer, fingerprint text, summaries jsonb)
language plpgsql security definer set search_path = '' as $$
begin
  perform pool_private.authorize_practice_setting(p_family_id, p_circle_id, p_adult_family_id, p_adult_id, p_child_id);
  return query select count(*)::integer,
    pool_private.practice_impact_key(array_agg(i.request_id order by i.request_id), array_agg(i.version order by i.request_id)),
    case when p_child_id is null then coalesce(jsonb_agg(jsonb_build_object(
      'child_name', i.child_name, 'destination', i.destination, 'ends_at', i.ends_at, 'timezone', i.timezone)
      order by i.ends_at, i.request_id), '[]'::jsonb) else '[]'::jsonb end
  from pool_private.practice_impact(p_circle_id, p_adult_family_id, p_adult_id, p_family_id, p_child_id, clock_timestamp()) i;
end $$;

create function pool_private.invalidate_practice_impact(p_circle uuid, p_adult_family uuid, p_adult uuid,
  p_child_family uuid, p_child uuid, p_expected text, p_reason text) returns uuid[]
language plpgsql set search_path = '' as $$
declare
  ids uuid[];
  versions integer[];
  affected_rides uuid[];
begin
  perform 1 from public.rides r where r.id in (
    select ride_id from pool_private.practice_impact(p_circle, p_adult_family, p_adult, p_child_family, p_child, clock_timestamp())
  ) order by r.id for update;
  select array_agg(i.request_id order by i.request_id), array_agg(i.version order by i.request_id),
    array_agg(distinct i.ride_id order by i.ride_id)
  into ids, versions, affected_rides
  from pool_private.practice_impact(p_circle, p_adult_family, p_adult, p_child_family, p_child, clock_timestamp()) i;
  if p_expected is distinct from pool_private.practice_impact_key(ids, versions) then
    raise exception 'impact_changed' using errcode = 'PT409';
  end if;
  perform pool_private.close_practice_requests(ids, p_reason);
  return array(select id from public.rides where id = any(affected_rides) and ends_at > clock_timestamp() order by id);
end $$;

create function pool_private.set_handoff_availability(p_family_id uuid, p_circle_id uuid, p_available boolean,
  p_version integer, p_impact text)
returns table(available boolean, version integer)
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := pool_private.require_actor();
  saved public.circle_handoff_preferences;
begin
  if p_available is null or p_version is null or p_version < 0 then raise exception 'validation' using errcode = 'PT400'; end if;
  perform 1 from public.families where id = p_family_id for update;
  perform 1 from public.circles where id = p_circle_id for update;
  perform pool_private.authorize_practice_setting(p_family_id, p_circle_id, p_family_id, actor, null);
  select * into saved from public.circle_handoff_preferences p
    where p.circle_id = p_circle_id and p.family_id = p_family_id and p.adult_id = actor;
  if coalesce(saved.available, false) = p_available then
    return query select p_available, coalesce(saved.version, 0);
    return;
  end if;
  if coalesce(saved.version, 0) <> p_version then raise exception 'stale_handoff' using errcode = 'PT409'; end if;
  if not p_available then
    perform pool_private.invalidate_practice_impact(p_circle_id, p_family_id, actor, null, null, p_impact, 'paused');
  end if;
  return query insert into public.circle_handoff_preferences as pref(circle_id, family_id, adult_id, available)
    values (p_circle_id, p_family_id, actor, p_available)
    on conflict (circle_id, family_id, adult_id) do update set available = excluded.available, version = pref.version + 1
    returning pref.available, pref.version;
end $$;

create function pool_private.set_child_handoff_adult(p_family_id uuid, p_circle_id uuid, p_child_id uuid,
  p_adult_family_id uuid, p_adult_id uuid, p_approved boolean, p_version integer, p_impact text)
returns table(approved boolean, version integer, invalidated_rides uuid[])
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := pool_private.require_actor();
  saved public.child_handoff_adults;
  affected uuid[] := '{}'::uuid[];
  revoked_at timestamptz;
begin
  if p_approved is null or p_version is null or p_version < 0 or p_child_id is null
    or p_adult_id is null or p_adult_family_id is null then raise exception 'validation' using errcode = 'PT400'; end if;
  perform 1 from public.families where id in (p_family_id, p_adult_family_id) order by id for update;
  perform 1 from public.circles where id = p_circle_id for update;
  perform pool_private.authorize_practice_setting(p_family_id, p_circle_id, p_adult_family_id, p_adult_id, p_child_id);
  select * into saved from public.child_handoff_adults h where h.child_id = p_child_id
    and h.circle_id = p_circle_id and h.adult_family_id = p_adult_family_id and h.adult_id = p_adult_id;
  if (saved.version is not null and saved.revoked_at is null) = p_approved then
    -- A lost response can recover the actionable rides from the closures of
    -- this approval version while they still need a replacement.
    if not p_approved and saved.version = p_version + 1 then
      select array(select distinct r.id
        from public.ride_handoff_requests q join public.ride_handoffs h on h.external_request_id = q.id
        join public.rides r on r.id = q.ride_id
        where q.child_id = p_child_id and q.child_family_id = p_family_id and q.circle_id = p_circle_id
          and q.adult_id = p_adult_id and q.adult_family_id = p_adult_family_id
          and q.closed_reason = 'revoked' and q.closed_at >= saved.revoked_at
          and r.cancelled_at is null and r.ends_at > clock_timestamp()
          and pool_private.participates(r.id, p_family_id)
          and not exists(select 1 from public.ride_trips where ride_id = r.id)
        order by r.id) into affected;
    end if;
    return query select p_approved, coalesce(saved.version, 0), affected;
    return;
  end if;
  if coalesce(saved.version, 0) <> p_version then raise exception 'stale_handoff' using errcode = 'PT409'; end if;
  if p_approved then
    if not pool_private.practice_volunteer(p_circle_id, p_adult_family_id, p_adult_id, clock_timestamp()) then
      raise exception 'invalid_recipient' using errcode = 'PT422';
    end if;
  else
    revoked_at := clock_timestamp();
    affected := pool_private.invalidate_practice_impact(p_circle_id, p_adult_family_id, p_adult_id,
      p_family_id, p_child_id, p_impact, 'revoked');
  end if;
  return query insert into public.child_handoff_adults as approval(child_id, child_family_id, circle_id,
    adult_id, adult_family_id, approved_by, revoked_at)
    values (p_child_id, p_family_id, p_circle_id, p_adult_id, p_adult_family_id, actor, revoked_at)
    on conflict (child_id, circle_id, adult_id, adult_family_id) do update
    set approved_by = excluded.approved_by, revoked_at = excluded.revoked_at, version = approval.version + 1
    returning approval.revoked_at is null, approval.version, affected;
end $$;

create function pool_private.request_handoff(p_request_id uuid, p_ride_id uuid, p_child_id uuid, p_enrollment_id uuid,
  p_revision integer, p_version integer, p_adult_family_id uuid, p_adult_id uuid) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := pool_private.require_actor();
  r public.rides;
  rr public.ride_riders;
  h public.ride_handoffs;
  existing public.ride_handoff_requests;
  written_at timestamptz;
  terms bytea;
begin
  if p_request_id is null or p_child_id is null or p_enrollment_id is null or p_revision is null
    or p_version is null or p_version < 0 or p_adult_family_id is null or p_adult_id is null then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  r := pool_private.lock_driver_ride(p_ride_id, p_adult_family_id);
  select * into existing from public.ride_handoff_requests where id = p_request_id;
  if found then
    if existing.requested_by <> actor or existing.ride_id <> p_ride_id or existing.child_id <> p_child_id
      or existing.enrollment_id <> p_enrollment_id or existing.creation_revision <> p_revision
      or existing.creation_version <> p_version or existing.adult_id <> p_adult_id
      or existing.adult_family_id <> p_adult_family_id then raise exception 'request_reused' using errcode = 'PT409'; end if;
    if not pool_private.participates(r.id, existing.child_family_id) then
      raise exception 'unavailable' using errcode = 'PT404';
    end if;
    return coalesce((select current_handoff.version from public.ride_handoffs current_handoff
      join public.ride_riders enrollment using (ride_id, child_id)
      where enrollment.enrollment_id = existing.enrollment_id), 0);
  end if;
  select * into rr from public.ride_riders where ride_id = r.id and child_id = p_child_id;
  if not found then
    if not pool_private.can_read_ride(r.id) then raise exception 'unavailable' using errcode = 'PT404'; end if;
    raise exception 'stale_enrollment' using errcode = 'PT409';
  end if;
  if not pool_private.participates(r.id, rr.family_id) then raise exception 'unavailable' using errcode = 'PT404'; end if;
  perform pool_private.check_ride_revision(r, p_revision);
  if rr.enrollment_id <> p_enrollment_id then raise exception 'stale_enrollment' using errcode = 'PT409'; end if;
  if exists(select 1 from public.ride_trips where ride_id = r.id) then raise exception 'trip_frozen' using errcode = 'PT423'; end if;
  select * into h from public.ride_handoffs where ride_id = r.id and child_id = rr.child_id for update;
  if coalesce(h.version, 0) <> p_version then raise exception 'stale_handoff' using errcode = 'PT409'; end if;
  terms := pool_private.practice_terms(r);
  written_at := clock_timestamp();
  if written_at >= r.starts_at - interval '15 minutes' then raise exception 'expired' using errcode = 'PT410'; end if;
  if terms is null or not pool_private.practice_eligible(r, rr, p_adult_family_id, p_adult_id, written_at) then
    raise exception 'invalid_recipient' using errcode = 'PT422';
  end if;
  -- Replacing the current arrangement and creating its successor are atomic.
  if h.external_request_id is not null then
    update public.ride_handoff_requests set status = 'closed', closed_at = written_at, closed_reason = 'replaced'
    where id = h.external_request_id and status <> 'closed';
  end if;
  insert into public.ride_handoff_requests(id, ride_id, circle_id, child_id, child_family_id, enrollment_id,
    requested_by, adult_id, adult_family_id, terms, creation_revision, creation_version, created_at, reply_deadline)
    values (p_request_id, r.id, r.circle_id, rr.child_id, rr.family_id, rr.enrollment_id, actor,
      p_adult_id, p_adult_family_id, terms, p_revision, p_version, written_at, r.starts_at - interval '15 minutes')
    on conflict (id) do nothing;
  if not found then raise exception 'request_reused' using errcode = 'PT409'; end if;
  insert into public.ride_handoffs as current_handoff(ride_id, child_id, family_id,
    recipient_kind, external_request_id, designated_by, designated_at)
    values (r.id, rr.child_id, rr.family_id, 'external', p_request_id, actor, written_at)
    on conflict (ride_id, child_id) do update set recipient_kind = 'external',
      external_request_id = excluded.external_request_id, recipient_id = null, recipient_name = null,
      designated_by = excluded.designated_by, designated_at = excluded.designated_at, version = current_handoff.version + 1
    returning version into p_version;
  return p_version;
end $$;

create function pool_private.respond_handoff(p_command_id uuid, p_request_id uuid, p_version integer, p_action text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := pool_private.require_actor();
  q public.ride_handoff_requests;
  r public.rides;
  rr public.ride_riders;
  h public.ride_handoffs;
  binding pool_private.handoff_responses;
  written_at timestamptz;
begin
  if p_command_id is null or p_request_id is null or p_version is null or p_version < 1 or p_action is null
    or p_action not in ('accept', 'decline', 'withdraw') then raise exception 'validation' using errcode = 'PT400'; end if;
  select * into q from public.ride_handoff_requests where id = p_request_id and adult_id = actor;
  if not found then raise exception 'unavailable' using errcode = 'PT404'; end if;
  r := pool_private.lock_driver_ride(q.ride_id, q.adult_family_id);
  if not pool_private.practice_member(q.circle_id, q.adult_family_id, actor, clock_timestamp()) then
    raise exception 'unavailable' using errcode = 'PT404';
  end if;
  select * into q from public.ride_handoff_requests where id = p_request_id for update;
  select * into binding from pool_private.handoff_responses where command_id = p_command_id;
  if found then
    if binding.request_id <> q.id or binding.actor_id <> actor or binding.action <> p_action
      or binding.expected_version <> p_version then raise exception 'request_reused' using errcode = 'PT409'; end if;
    return q.status;
  end if;
  select * into h from public.ride_handoffs where external_request_id = q.id for update;
  if not found or h.version <> p_version or q.status = 'closed' or r.cancelled_at is not null then
    raise exception 'stale_handoff' using errcode = 'PT409';
  end if;
  if exists(select 1 from public.ride_trips where ride_id = r.id) then raise exception 'trip_frozen' using errcode = 'PT423'; end if;
  if (p_action = 'withdraw' and q.status <> 'accepted') or (p_action <> 'withdraw' and q.status <> 'pending') then
    raise exception 'stale_handoff' using errcode = 'PT409';
  end if;
  select * into rr from public.ride_riders where ride_id = r.id and child_id = q.child_id;
  if rr.enrollment_id is distinct from q.enrollment_id then raise exception 'stale_enrollment' using errcode = 'PT409'; end if;
  if q.terms is distinct from pool_private.practice_terms(r) then raise exception 'stale_terms' using errcode = 'PT409'; end if;
  written_at := clock_timestamp();
  if p_action <> 'withdraw' and written_at >= q.reply_deadline then raise exception 'expired' using errcode = 'PT410'; end if;
  if written_at >= r.ends_at then raise exception 'handoff_expired' using errcode = 'PT410'; end if;
  if not pool_private.practice_eligible(r, rr, q.adult_family_id, actor, written_at) then
    raise exception 'invalid_recipient' using errcode = 'PT422';
  end if;
  insert into pool_private.handoff_responses(command_id, request_id, actor_id, action, expected_version)
    values (p_command_id, q.id, actor, p_action, p_version) on conflict (command_id) do nothing;
  if not found then raise exception 'request_reused' using errcode = 'PT409'; end if;
  if p_action = 'accept' then
    update public.ride_handoff_requests set status = 'accepted', accepted_at = written_at where id = q.id;
    update public.ride_handoffs set version = version + 1 where external_request_id = q.id;
    return 'accepted';
  end if;
  perform pool_private.close_practice_requests(array[q.id], case p_action when 'decline' then 'declined' else 'withdrawn' end);
  return 'closed';
end $$;

-- Preserve current ordinary trip and driver safeguards while adding practice arrangements.
create or replace function pool_private.designate_recipient(p_ride_id uuid,p_child_id uuid,p_recipient_id uuid,p_revision integer,p_version integer) returns integer
language plpgsql security definer set search_path='' as $$
declare a uuid:=pool_private.require_actor(); r public.rides; rr public.ride_riders; h public.ride_handoffs;
begin
  r:=pool_private.lock_driver_ride(p_ride_id);
  select * into rr from public.ride_riders where ride_id=r.id and child_id=p_child_id;
  if not found or not pool_private.participates(r.id,rr.family_id) then raise exception 'unavailable' using errcode='PT404'; end if;
  perform pool_private.check_ride_revision(r,p_revision);
  if exists(select 1 from public.ride_trips where ride_id=r.id) then raise exception 'trip_frozen' using errcode='PT423'; end if;
  if p_version is null or p_version<0 or p_recipient_id is null then raise exception 'validation' using errcode='PT400'; end if;
  if not exists(select 1 from public.family_members fm where fm.family_id=rr.family_id and fm.user_id=p_recipient_id and fm.removed_at is null)
    or not exists(select 1 from auth.users where id=p_recipient_id and email_confirmed_at is not null and not is_anonymous) then raise exception 'invalid_recipient' using errcode='PT422'; end if;
  select * into h from public.ride_handoffs where ride_id=r.id and child_id=rr.child_id;
  if found then
    if h.version=p_version+1 and h.recipient_id=p_recipient_id and h.designated_by=a then return h.version; end if;
    if h.version<>p_version then raise exception 'stale_recipient' using errcode='PT409'; end if;
    if h.external_request_id is not null then
      update public.ride_handoff_requests set status = 'closed', closed_at = clock_timestamp(), closed_reason = 'replaced'
      where id = h.external_request_id and status <> 'closed';
    end if;
    update public.ride_handoffs set recipient_kind = 'guardian', external_request_id = null, recipient_id=p_recipient_id,recipient_name=(select display_name from public.profiles where id=p_recipient_id),designated_by=a,designated_at=clock_timestamp(),version=version+1
      where ride_id=r.id and child_id=rr.child_id returning version into p_version;
  else
    if p_version<>0 then raise exception 'stale_recipient' using errcode='PT409'; end if;
    insert into public.ride_handoffs(ride_id,child_id,family_id,recipient_id,recipient_name,designated_by) values(r.id,rr.child_id,rr.family_id,p_recipient_id,(select display_name from public.profiles where id=p_recipient_id),a) returning version into p_version;
  end if;
  return p_version;
end $$;

create or replace function pool_private.start_trip(p_ride uuid) returns void language plpgsql security definer set search_path='' as $$
declare r public.rides; a public.driver_assignments; p public.driver_proposals; v public.vehicles; observed_at timestamptz;
begin
  select * into r from public.rides where id=p_ride;
  select * into a from public.driver_assignments where ride_id=r.id and released_at is null;
  select * into p from public.driver_proposals where id=a.proposal_id;
  if a.id is null or p.status<>'confirmed' or r.cancelled_at is not null or r.revision<>a.ride_revision or p.roster<>pool_private.ride_roster(r.id)
    or jsonb_array_length(p.roster)=0 then raise exception 'invalid_assignment' using errcode='PT409'; end if;
  if not pool_private.driver_is_member(r.circle_id,p.driver_family_id,a.driver_id) or exists(
    select 1 from public.ride_families where ride_id=r.id and status='joined' and not pool_private.ride_family_active(circle_id,family_id))
    then raise exception 'membership_changed' using errcode='PT409'; end if;
  perform 1 from public.profiles where id=a.driver_id for update;
  select * into v from public.vehicles where id=a.vehicle_id for update;
  if v.driver_id<>a.driver_id or v.version<>a.vehicle_version or v.retired_at is not null then raise exception 'stale_vehicle' using errcode='PT409'; end if;
  if p.accepted_at is null or not p.restraints_confirmed or p.available_seats is null or p.available_seats<jsonb_array_length(p.roster)
    or p.available_seats>v.passenger_seats then raise exception 'capacity_or_restraints' using errcode='PT422'; end if;
  if exists(select 1 from public.ride_trips t join public.driver_assignments other on other.id=t.assignment_id
    where t.completed_at is null and (other.driver_id=a.driver_id or other.vehicle_id=a.vehicle_id))
    then raise exception 'unfinished_driver_or_vehicle_trip' using errcode='PT424'; end if;
  observed_at := clock_timestamp();
  if exists(select 1 from public.ride_handoffs where ride_id = r.id and recipient_kind = 'external') then
    if observed_at >= r.ends_at then raise exception 'handoff_expired' using errcode = 'PT410'; end if;
    if observed_at < r.starts_at - interval '1 hour' then raise exception 'pickup_too_early' using errcode = 'PT422'; end if;
  end if;
  if exists(select 1 from public.ride_riders rr
    left join public.ride_handoffs h on h.ride_id = rr.ride_id and h.child_id = rr.child_id
    left join public.ride_handoff_requests q on q.id = h.external_request_id
    where rr.ride_id = r.id and (coalesce(h.status, '') <> 'scheduled'
      or pool_private.practice_arrangement(r, rr, h, q, false, observed_at) not in ('guardian', 'accepted'))) then
    raise exception 'recipient_required' using errcode = 'PT422';
  end if;
  insert into public.ride_trips(ride_id,assignment_id,ride_revision) values(r.id,a.id,a.ride_revision);
end $$;

create or replace function pool_private.transition_child(p_request_id uuid,p_ride_id uuid,p_child_id uuid,p_revision integer,p_version integer,p_kind text) returns text
language plpgsql security definer set search_path='' as $$
declare actor uuid:=pool_private.require_actor(); r public.rides; h public.ride_handoffs; e public.ride_events; request public.ride_event_requests; t timestamptz; prior text; q public.ride_handoff_requests; external_actor boolean;
begin
  r:=pool_private.lock_driver_ride(p_ride_id);
  select * into h from public.ride_handoffs where ride_id=r.id and child_id=p_child_id for update;
  if p_kind = 'completed' and h.recipient_kind = 'external' then
    select * into q from public.ride_handoff_requests where id = h.external_request_id;
    external_actor := q.adult_id = actor and q.status = 'accepted'
      and exists(select 1 from public.ride_riders where ride_id = r.id and child_id = h.child_id
        and enrollment_id = q.enrollment_id)
      and pool_private.practice_member(q.circle_id, q.adult_family_id, actor, clock_timestamp())
      and exists(select 1 from public.ride_trips where ride_id = r.id);
  end if;
  if not coalesce(external_actor, false) and not pool_private.can_read_ride(r.id) then
    raise exception 'unavailable' using errcode='PT404';
  end if;
  if h.ride_id is null then raise exception 'recipient_required' using errcode='PT422'; end if;
  if p_kind in ('picked_up','awaiting_handoff') then
    if not pool_private.confirmed_driver(r.id) then raise exception 'unavailable' using errcode='PT404'; end if;
  elsif p_kind='completed' then
    if not coalesce(external_actor, false) and
      (h.recipient_id is distinct from actor or not pool_private.participates(r.id,h.family_id)) then raise exception 'unavailable' using errcode='PT404'; end if;
  else raise exception 'validation' using errcode='PT400'; end if;
  if p_request_id is null or p_version is null or p_version<1 then raise exception 'validation' using errcode='PT400'; end if;
  perform pool_private.check_ride_revision(r,p_revision);
  select * into request from public.ride_event_requests where request_id=p_request_id;
  if found and (request.ride_id<>r.id or request.child_id<>h.child_id or request.kind<>p_kind or request.actor_id<>actor or request.previous_version<>p_version)
    then raise exception 'request_reused' using errcode='PT409'; end if;
  select * into e from public.ride_events where ride_id=r.id and child_id=h.child_id and kind=p_kind;
  if found then
    if e.actor_id=actor and e.previous_version=p_version then
      perform pool_private.bind_ride_event_request(p_request_id,e);
      return h.status;
    end if;
    raise exception 'stale_event' using errcode='PT409';
  end if;
  if h.version<>p_version then raise exception 'stale_progress' using errcode='PT409'; end if;
  prior:=case p_kind when 'picked_up' then 'scheduled' when 'awaiting_handoff' then 'picked_up' else 'awaiting_handoff' end;
  if h.status<>prior or exists(select 1 from public.ride_trips where ride_id=r.id and completed_at is not null)
    then raise exception 'invalid_transition' using errcode='PT409'; end if;
  if not exists(select 1 from public.ride_trips where ride_id=r.id) then
    if p_kind<>'picked_up' then raise exception 'invalid_transition' using errcode='PT409'; end if;
    perform pool_private.start_trip(r.id);
  end if;
  t:=clock_timestamp();
  insert into public.ride_events(request_id,ride_id,child_id,kind,previous_version,actor_id,actor_name,occurred_at)
    select p_request_id,r.id,h.child_id,p_kind,h.version,actor,display_name,t from public.profiles where id=actor returning * into e;
  perform pool_private.bind_ride_event_request(p_request_id,e);
  update public.ride_handoffs set status=p_kind,version=version+1,
    picked_up_at=case when p_kind='picked_up' then t else picked_up_at end,
    arrived_at=case when p_kind='awaiting_handoff' then t else arrived_at end,
    completed_at=case when p_kind='completed' then t else completed_at end where ride_id=r.id and child_id=h.child_id;
  if p_kind='completed' and not exists(select 1 from public.ride_handoffs where ride_id=r.id and status<>'completed') then
    update public.ride_trips set completed_at=t where ride_id=r.id;
    update public.driver_assignments set released_at=t,release_reason='completed' where ride_id=r.id and released_at is null;
  end if;
  return p_kind;
end $$;

create or replace function pool_private.finalize_driver(p_id uuid) returns text language plpgsql security definer set search_path = '' as $$
declare p public.driver_proposals; r public.rides; v public.vehicles; original public.driver_assignments;
begin
  select * into p from public.driver_proposals where id=p_id;
  select * into r from public.rides where id=p.ride_id;
  if p.status<>'pending' then return p.status; end if;
  if exists(select 1 from public.ride_trips where ride_id=r.id) then raise exception 'trip_frozen' using errcode='PT423'; end if;
  if p.mode<>'initial' then
    select * into original from public.driver_assignments where id=p.original_assignment_id for update;
    if original.ride_id<>r.id or original.ride_revision<>p.original_assignment_revision or
      (p.mode='optional_swap' and (original.released_at is not null or original.ride_revision<>r.revision)) or
      (p.mode='unavailable' and (original.release_reason is distinct from 'withdrawn' or exists(select 1 from public.driver_assignments where ride_id=r.id and released_at is null)))
      then raise exception 'stale_original' using errcode='PT409'; end if;
  end if;
  if p.deadline<=clock_timestamp() then raise exception 'expired' using errcode='PT410'; end if;
  if r.cancelled_at is not null or p.ride_revision<>r.revision or p.roster<>pool_private.ride_roster(r.id) then raise exception 'stale_plan' using errcode='PT409'; end if;
  if not pool_private.driver_is_member(r.circle_id,p.driver_family_id,p.driver_id)
    or exists(select 1 from public.ride_families where ride_id=r.id and status='joined' and not pool_private.ride_family_active(circle_id,family_id)) then raise exception 'membership_changed' using errcode='PT409'; end if;
  perform 1 from public.profiles where id=p.driver_id for update;
  select * into v from public.vehicles where id=p.vehicle_id for update;
  if p.deadline<=clock_timestamp() then raise exception 'expired' using errcode='PT410'; end if;
  if v.driver_id<>p.driver_id or v.version<>p.vehicle_version or v.retired_at is not null then raise exception 'stale_vehicle' using errcode='PT409'; end if;
  if v.passenger_seats<jsonb_array_length(p.roster) then raise exception 'insufficient_seats' using errcode='PT422'; end if;
  if p.accepted_at is null then return 'awaiting_confirmation'; end if;
  if not p.restraints_confirmed or p.available_seats<jsonb_array_length(p.roster) or p.available_seats>v.passenger_seats then raise exception 'capacity_or_restraints' using errcode='PT422'; end if;
  if p.deadline<=clock_timestamp() then raise exception 'expired' using errcode='PT410'; end if;
  if exists(select 1 from public.ride_trips t join public.driver_assignments active on active.id=t.assignment_id
    where t.completed_at is null and (active.driver_id=p.driver_id or active.vehicle_id=p.vehicle_id)) then raise exception 'unfinished_trip' using errcode='PT424'; end if;
  -- Release the outgoing driver in the same transaction as the INSERT.
  -- Any exception (including a waiting exclusion check or deadline) restores it.
  if p.mode='optional_swap' then
    update public.driver_assignments set released_at=clock_timestamp(),release_reason='replaced' where id=original.id;
    update public.driver_proposals set status='invalidated',closed_at=clock_timestamp() where id=original.proposal_id;
  end if;
  begin
    insert into public.driver_assignments(proposal_id,ride_id,ride_revision,driver_id,vehicle_id,vehicle_version,starts_at,ends_at)
      values(p.id,r.id,r.revision,p.driver_id,p.vehicle_id,p.vehicle_version,r.starts_at,r.ends_at);
  exception when exclusion_violation then raise exception 'driver_or_vehicle_reserved' using errcode='PT424';
  end;
  if p.deadline<=clock_timestamp() then raise exception 'expired' using errcode='PT410'; end if;
  update public.driver_proposals set status='confirmed',closed_at=clock_timestamp() where id=p.id;
  if p.deadline<=clock_timestamp() then raise exception 'expired' using errcode='PT410'; end if;
  perform pool_private.close_practice_requests(array(
    select q.id from public.ride_handoffs h join public.ride_handoff_requests q on q.id = h.external_request_id
    where h.ride_id = r.id and q.adult_id = p.driver_id
  ), 'confirmed_driver');
  return 'confirmed';
end $$;

create or replace function pool_private.guard_trip_membership() returns trigger language plpgsql security definer set search_path='' as $$
declare c uuid;
begin
  if old.removed_at is not null or new.removed_at is null then return new; end if;
  for c in select id from public.circles where id in (select circle_id from public.circle_families where family_id=new.family_id
    and (tg_table_name='family_members' or circle_id=(to_jsonb(new)->>'circle_id')::uuid)) order by id loop
    perform 1 from public.circles where id=c for update;
    perform 1 from public.rides where circle_id=c order by id for update;
    if exists(select 1 from public.ride_trips t join public.rides r on r.id=t.ride_id
      join public.driver_assignments a on a.id=t.assignment_id join public.driver_proposals p on p.id=a.proposal_id
      where r.circle_id=c and t.completed_at is null and (
      exists(select 1 from public.ride_handoffs h join public.ride_handoff_requests q on q.id = h.external_request_id
        where h.ride_id = r.id and q.status = 'accepted' and q.adult_family_id = new.family_id
          and (tg_table_name = 'circle_families' or q.adult_id = (to_jsonb(new)->>'user_id')::uuid))
      or case when tg_table_name='circle_families' then
        p.driver_family_id=new.family_id or exists(select 1 from public.ride_riders rr where rr.ride_id=r.id and rr.family_id=new.family_id)
      else
        (p.driver_family_id=new.family_id and p.driver_id=(to_jsonb(new)->>'user_id')::uuid) or
        exists(select 1 from public.ride_handoffs h where h.ride_id=r.id and h.family_id=new.family_id and h.recipient_id=(to_jsonb(new)->>'user_id')::uuid) or
        exists(select 1 from public.ride_driver_consents dc where dc.proposal_id=p.id and dc.family_id=new.family_id and dc.guardian_id=(to_jsonb(new)->>'user_id')::uuid and dc.revoked_at is null)
      end)) then raise exception 'active_trip_responsibility' using errcode='PT423'; end if;
  end loop;
  return new;
end $$;

create function pool_private.practice_membership_removed() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  scope uuid;
  adult uuid := (to_jsonb(new)->>'user_id')::uuid;
begin
  if old.removed_at is not null or new.removed_at is null then return new; end if;
  -- The existing before-update guard already holds these circle and ride locks.
  for scope in select cf.circle_id from public.circle_families cf where cf.family_id = new.family_id
    and (tg_table_name = 'family_members' or cf.circle_id = (to_jsonb(new)->>'circle_id')::uuid)
    order by cf.circle_id
  loop
    update public.circle_handoff_preferences set available = false, version = version + 1
      where circle_id = scope and family_id = new.family_id and (adult is null or adult_id = adult) and available;
    update public.child_handoff_adults set revoked_at = clock_timestamp(), version = version + 1
      where circle_id = scope and revoked_at is null and (
        (adult_family_id = new.family_id and (adult is null or adult_id = adult))
        or (adult is null and child_family_id = new.family_id));
    perform pool_private.close_practice_requests(array(
      select q.id from public.ride_handoff_requests q where q.circle_id = scope and q.status <> 'closed'
        and not exists(select 1 from public.ride_trips where ride_id = q.ride_id)
        and ((q.adult_family_id = new.family_id and (adult is null or q.adult_id = adult))
          or (adult is null and q.child_family_id = new.family_id))
    ), 'membership');
  end loop;
  return new;
end $$;
create trigger practice_guardian_removed after update on public.family_members
  for each row execute function pool_private.practice_membership_removed();
create trigger practice_circle_family_removed after update on public.circle_families
  for each row execute function pool_private.practice_membership_removed();

create function pool_private.practice_ride_closed() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_table_name = 'ride_riders' then
    perform pool_private.close_practice_requests(array(select id from public.ride_handoff_requests
      where enrollment_id = old.enrollment_id and status <> 'closed'), 'rider_removed');
    return old;
  end if;
  perform pool_private.close_practice_requests(array(select id from public.ride_handoff_requests
    where ride_id = old.id and status <> 'closed'), 'cancelled');
  return new;
end $$;
create trigger practice_enrollment_removed before delete on public.ride_riders
  for each row execute function pool_private.practice_ride_closed();
create trigger practice_ride_cancelled before update on public.rides
  for each row when (old.cancelled_at is null and new.cancelled_at is not null)
  execute function pool_private.practice_ride_closed();

create function pool_private.can_read_handoff_event(p_ride uuid, p_child uuid, p_kind text, p_actor uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select case when h.recipient_kind = 'guardian' then pool_private.can_read_ride(p_ride)
    else pool_private.participates(p_ride, h.family_id)
      or pool_private.confirmed_driver(p_ride)
      or (p_kind = 'completed' and p_actor = q.adult_id and q.adult_id = pool_private.actor()
        and pool_private.practice_member(q.circle_id, q.adult_family_id, q.adult_id, clock_timestamp()))
    end from public.ride_handoffs h left join public.ride_handoff_requests q on q.id = h.external_request_id
    where h.ride_id = p_ride and h.child_id = p_child), false)
$$;

drop policy handoff_read on public.ride_handoffs;
create policy handoff_read on public.ride_handoffs for select to authenticated using (
  (recipient_kind = 'guardian' and pool_private.can_read_ride(ride_id))
  or (recipient_kind = 'external' and pool_private.participates(ride_id, family_id)));
drop policy event_read on public.ride_events;
create policy event_read on public.ride_events for select to authenticated using (
  pool_private.can_read_handoff_event(ride_id, child_id, kind, actor_id));

-- Private recipient projection. Pending rows omit the exact destination, and
-- completed rows retain only acknowledgement fields.
create function pool_private.practice_recipient_rows(p_actor uuid, p_id uuid, p_after uuid, p_limit integer, p_tasks boolean)
returns table(request_id uuid, ride_id uuid, child_id uuid, ride_revision integer, handoff_version integer,
  state text, child_name text, guardian_name text, family_name text, circle_name text, destination_summary text,
  destination text, ends_at timestamptz, timezone text, reply_deadline timestamptz, driver_name text, completed_at timestamptz,
  can_answer boolean, can_withdraw boolean, can_confirm boolean)
language sql set search_path = '' as $$
  with observed as materialized (select clock_timestamp() as at)
  select q.id, r.id, rr.child_id, r.revision, h.version, effective.state,
    case when h.completed_at is null then rr.display_name end,
    case when h.completed_at is null then guardian.display_name end,
    case when h.completed_at is null then family.name end,
    case when h.completed_at is null then c.name end,
    case when h.completed_at is null then r.destination_summary end,
    case when effective.state not in ('pending', 'completed') then loc.destination end,
    case when h.completed_at is null then r.ends_at end, r.timezone,
    case when h.completed_at is null then q.reply_deadline end,
    case when effective.state not in ('pending', 'completed') then driver.display_name end,
    h.completed_at, effective.state = 'pending', effective.state = 'accepted' and t.ride_id is null,
    effective.state = 'awaiting_handoff'
  from public.ride_handoff_requests q
  join public.ride_handoffs h on h.external_request_id = q.id
  join public.ride_riders rr on rr.enrollment_id = q.enrollment_id
  join public.rides r on r.id = q.ride_id
  join public.ride_locations loc on loc.ride_id = r.id
  join public.profiles guardian on guardian.id = q.requested_by
  join public.families family on family.id = q.child_family_id
  join public.circles c on c.id = q.circle_id
  left join public.ride_trips t on t.ride_id = r.id
  left join public.driver_assignments a on a.ride_id = r.id and a.released_at is null
  left join public.profiles driver on driver.id = a.driver_id
  cross join observed
  cross join lateral (select case when h.status = 'scheduled' then
    pool_private.practice_arrangement(r, rr, h, q, t.ride_id is not null, observed.at) else h.status end as state) effective
  where q.adult_id = p_actor and (p_id is null or q.id = p_id) and (p_after is null or q.id > p_after)
    and r.cancelled_at is null and effective.state in ('pending', 'accepted', 'picked_up', 'awaiting_handoff', 'completed')
    and (not p_tasks or h.completed_at is null)
    and pool_private.practice_member(q.circle_id, q.adult_family_id, p_actor, observed.at)
  order by q.id limit p_limit
$$;

create function pool_private.handoff_request_detail(p_request_id uuid)
returns table(request_id uuid, ride_id uuid, child_id uuid, ride_revision integer, handoff_version integer,
  state text, child_name text, guardian_name text, family_name text, circle_name text, destination_summary text,
  destination text, ends_at timestamptz, timezone text, reply_deadline timestamptz, driver_name text, completed_at timestamptz,
  can_answer boolean, can_withdraw boolean, can_confirm boolean)
language sql security definer set search_path = '' as $$
  select * from pool_private.practice_recipient_rows(pool_private.require_actor(), p_request_id, null, 1, false)
  where p_request_id is not null
$$;

create function pool_private.my_handoff_tasks(p_after_id uuid, p_limit integer)
returns table(request_id uuid, ride_id uuid, child_id uuid, ride_revision integer, handoff_version integer,
  state text, child_name text, guardian_name text, family_name text, circle_name text, destination_summary text,
  destination text, ends_at timestamptz, timezone text, reply_deadline timestamptz, driver_name text, completed_at timestamptz,
  can_answer boolean, can_withdraw boolean, can_confirm boolean)
language plpgsql security definer set search_path = '' as $$
begin
  if p_limit is null or p_limit not between 1 and 100 then raise exception 'validation' using errcode = 'PT400'; end if;
  return query select task.request_id, task.ride_id, task.child_id, task.ride_revision, task.handoff_version,
    task.state, task.child_name, null::text, null::text, null::text, task.destination_summary,
    null::text, task.ends_at, task.timezone, task.reply_deadline, null::text, null::timestamptz,
    task.can_answer, task.can_withdraw, task.can_confirm
  from pool_private.practice_recipient_rows(pool_private.require_actor(), null, p_after_id, p_limit, true) task;
end $$;

create function pool_private.handoff_statuses(p_ride_ids uuid[])
returns table(ride_id uuid, child_id uuid, enrollment_id uuid, handoff_version integer, progress text,
  arrangement text, recipient_name text, request_id uuid, can_request_external boolean, needs_replan boolean,
  pickup_blocked boolean, pickup_opens_at timestamptz)
language sql security definer set search_path = '' as $$
  with observed as materialized (select clock_timestamp() as at, pool_private.require_actor() as actor)
  select r.id, rr.child_id, case when viewer.guardian then rr.enrollment_id end,
    case when viewer.guardian or viewer.recipient or (viewer.driver and (effective.state in ('guardian', 'accepted')
      or rr.family_id is not null and t.ride_id is not null)) then h.version end,
    coalesce(h.status, 'scheduled'),
    case when viewer.guardian or viewer.recipient then effective.state
      when effective.state in ('guardian', 'accepted') then 'ready' else 'waiting' end,
    case when h.recipient_kind = 'guardian' then h.recipient_name
      when viewer.guardian or viewer.recipient or (viewer.driver and effective.state = 'accepted') then p.display_name end,
    case when viewer.recipient and effective.state in ('pending', 'accepted') then q.id end,
    pool_private.practice_can_request(r, rr, t.ride_id is not null, observed.at),
    viewer.guardian and r.cancelled_at is null and t.ride_id is null and r.ends_at > observed.at
      and coalesce(h.recipient_kind = 'external' and effective.state not in ('pending', 'accepted'), false),
    t.ride_id is null and (effective.state not in ('guardian', 'accepted')
      or (h.recipient_kind = 'external' and (observed.at < r.starts_at - interval '1 hour' or observed.at >= r.ends_at))),
    case when t.ride_id is null and h.recipient_kind = 'external' and observed.at < r.starts_at - interval '1 hour'
      then r.starts_at - interval '1 hour' end
  from public.rides r
  join public.ride_riders rr on rr.ride_id = r.id
  left join public.ride_handoffs h on h.ride_id = r.id and h.child_id = rr.child_id
  left join public.ride_handoff_requests q on q.id = h.external_request_id
  left join public.profiles p on p.id = q.adult_id
  left join public.ride_trips t on t.ride_id = r.id
  cross join observed
  cross join lateral (select pool_private.practice_arrangement(r, rr, h, q, t.ride_id is not null, observed.at) as state) effective
  cross join lateral (select pool_private.participates(r.id, rr.family_id) as guardian,
    pool_private.confirmed_driver(r.id) as driver,
    q.adult_id = observed.actor and pool_private.practice_member(q.circle_id, q.adult_family_id, q.adult_id, observed.at) as recipient) viewer
  where r.id = any(p_ride_ids) and pool_private.can_read_ride(r.id)
  order by r.id, rr.child_id
$$;

create function pool_private.practice_replan_rides(p_after_id uuid, p_limit integer, p_now timestamptz)
returns setof public.rides language sql stable set search_path = '' as $$
  select r.*
  from public.rides r where r.cancelled_at is null and r.ends_at > p_now
    and (p_after_id is null or r.id > p_after_id) and not exists(select 1 from public.ride_trips t where t.ride_id = r.id)
    and exists(select 1 from public.ride_handoffs h
      join public.ride_handoff_requests q on q.id = h.external_request_id
      join public.ride_riders rr on rr.ride_id = h.ride_id and rr.child_id = h.child_id
      where h.ride_id = r.id and pool_private.participates(r.id, h.family_id)
        and pool_private.practice_arrangement(r, rr, h, q, false, p_now) not in ('pending', 'accepted'))
  order by r.id limit p_limit
$$;

create function pool_private.my_handoff_replans(p_after_id uuid, p_limit integer)
returns table(ride_id uuid, pickup_summary text, destination_summary text, starts_at timestamptz,
  ends_at timestamptz, timezone text, direction text, revision integer, circle_id uuid)
language plpgsql security definer set search_path = '' as $$
declare
  observed_at timestamptz := clock_timestamp();
begin
  perform pool_private.require_actor();
  if p_limit is null or p_limit not between 1 and 100 then raise exception 'validation' using errcode = 'PT400'; end if;
  return query select r.id, r.pickup_summary, r.destination_summary, r.starts_at, r.ends_at, r.timezone, r.direction, r.revision, r.circle_id
  from pool_private.practice_replan_rides(p_after_id, p_limit, observed_at) r
  order by r.id;
end $$;

create or replace function pool_private.trip_attention(p_after_id uuid, p_limit integer)
returns table(ride_id uuid, pickup_summary text, destination_summary text, started_at timestamptz,
  awaiting_count integer, missing_recipient_count integer, is_driver boolean)
language plpgsql security definer set search_path = '' as $$
declare
  observed_at timestamptz := clock_timestamp();
begin
  perform pool_private.require_actor();
  if p_limit is null or p_limit not between 1 and 100 then raise exception 'validation' using errcode = 'PT400'; end if;
  return query select r.id, r.pickup_summary, r.destination_summary, t.started_at,
    (select count(*)::integer from public.ride_handoffs h where h.ride_id = r.id and h.status = 'awaiting_handoff'),
    (select count(*)::integer from public.ride_riders rr
      left join public.ride_handoffs h on h.ride_id = rr.ride_id and h.child_id = rr.child_id
      left join public.ride_handoff_requests q on q.id = h.external_request_id
      where rr.ride_id = r.id and pool_private.participates(r.id, rr.family_id)
        and pool_private.practice_arrangement(r, rr, h, q, t.ride_id is not null, observed_at) not in ('guardian', 'pending', 'accepted')),
    pool_private.confirmed_driver(r.id)
  from public.rides r join public.driver_assignments a on a.ride_id = r.id and a.released_at is null
    left join public.ride_trips t on t.ride_id = r.id
  where r.cancelled_at is null and t.completed_at is null and (t.ride_id is not null or r.ends_at > observed_at)
    and pool_private.can_read_ride(r.id) and (p_after_id is null or r.id > p_after_id)
  order by r.id limit p_limit;
end $$;

-- The exposed API is invoker-only. Helpers are private to the RPC and policy implementations.

revoke all on function pool_private.practice_account(uuid, timestamptz) from public, anon, authenticated;
revoke all on function pool_private.practice_member(uuid, uuid, uuid, timestamptz) from public, anon, authenticated;
revoke all on function pool_private.practice_volunteer(uuid, uuid, uuid, timestamptz) from public, anon, authenticated;
revoke all on function pool_private.practice_eligible(public.rides, public.ride_riders, uuid, uuid, timestamptz) from public, anon, authenticated;
revoke all on function pool_private.practice_terms(public.rides) from public, anon, authenticated;
revoke all on function pool_private.practice_arrangement(public.rides, public.ride_riders, public.ride_handoffs, public.ride_handoff_requests, boolean, timestamptz) from public, anon, authenticated;
revoke all on function pool_private.practice_can_request(public.rides, public.ride_riders, boolean, timestamptz) from public, anon, authenticated;
revoke all on function pool_private.practice_replan_rides(uuid, integer, timestamptz) from public, anon, authenticated;
revoke all on function pool_private.close_practice_requests(uuid[], text) from public, anon, authenticated;
revoke all on function pool_private.practice_ride_families(uuid, uuid) from public, anon, authenticated;
create function public.handoff_settings(p_family_id uuid) returns table(circle_id uuid, circle_name text, available boolean, availability_version integer, adults jsonb)
language sql security invoker set search_path = '' as $$
  select * from pool_private.handoff_settings(p_family_id)
$$;
revoke all on function public.handoff_settings(uuid) from public, anon, authenticated;
grant execute on function public.handoff_settings(uuid) to authenticated;
revoke all on function pool_private.handoff_settings(uuid) from public, anon, authenticated;
grant execute on function pool_private.handoff_settings(uuid) to authenticated;
create function public.handoff_candidates(p_ride_id uuid, p_child_id uuid) returns table(adult_id uuid, adult_family_id uuid, adult_name text, family_name text)
language sql security invoker set search_path = '' as $$
  select * from pool_private.handoff_candidates(p_ride_id, p_child_id)
$$;
revoke all on function public.handoff_candidates(uuid, uuid) from public, anon, authenticated;
grant execute on function public.handoff_candidates(uuid, uuid) to authenticated;
revoke all on function pool_private.handoff_candidates(uuid, uuid) from public, anon, authenticated;
grant execute on function pool_private.handoff_candidates(uuid, uuid) to authenticated;
revoke all on function pool_private.practice_impact(uuid, uuid, uuid, uuid, uuid, timestamptz) from public, anon, authenticated;
revoke all on function pool_private.practice_impact_key(uuid[], integer[]) from public, anon, authenticated;
revoke all on function pool_private.authorize_practice_setting(uuid, uuid, uuid, uuid, uuid) from public, anon, authenticated;
create function public.handoff_change_impact(p_family_id uuid, p_circle_id uuid,
  p_adult_family_id uuid, p_adult_id uuid, p_child_id uuid default null) returns table(affected_count integer, fingerprint text, summaries jsonb)
language sql security invoker set search_path = '' as $$
  select * from pool_private.handoff_change_impact(p_family_id, p_circle_id, p_adult_family_id, p_adult_id, p_child_id)
$$;
revoke all on function public.handoff_change_impact(uuid, uuid, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.handoff_change_impact(uuid, uuid, uuid, uuid, uuid) to authenticated;
revoke all on function pool_private.handoff_change_impact(uuid, uuid, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function pool_private.handoff_change_impact(uuid, uuid, uuid, uuid, uuid) to authenticated;
revoke all on function pool_private.invalidate_practice_impact(uuid, uuid, uuid, uuid, uuid, text, text) from public, anon, authenticated;
create function public.set_handoff_availability(p_family_id uuid, p_circle_id uuid, p_available boolean,
  p_version integer, p_impact text default null) returns table(available boolean, version integer)
language sql security invoker set search_path = '' as $$
  select * from pool_private.set_handoff_availability(p_family_id, p_circle_id, p_available, p_version, p_impact)
$$;
revoke all on function public.set_handoff_availability(uuid, uuid, boolean, integer, text) from public, anon, authenticated;
grant execute on function public.set_handoff_availability(uuid, uuid, boolean, integer, text) to authenticated;
revoke all on function pool_private.set_handoff_availability(uuid, uuid, boolean, integer, text) from public, anon, authenticated;
grant execute on function pool_private.set_handoff_availability(uuid, uuid, boolean, integer, text) to authenticated;
create function public.set_child_handoff_adult(p_family_id uuid, p_circle_id uuid, p_child_id uuid,
  p_adult_family_id uuid, p_adult_id uuid, p_approved boolean, p_version integer, p_impact text default null) returns table(approved boolean, version integer, invalidated_rides uuid[])
language sql security invoker set search_path = '' as $$
  select * from pool_private.set_child_handoff_adult(p_family_id, p_circle_id, p_child_id, p_adult_family_id, p_adult_id, p_approved, p_version, p_impact)
$$;
revoke all on function public.set_child_handoff_adult(uuid, uuid, uuid, uuid, uuid, boolean, integer, text) from public, anon, authenticated;
grant execute on function public.set_child_handoff_adult(uuid, uuid, uuid, uuid, uuid, boolean, integer, text) to authenticated;
revoke all on function pool_private.set_child_handoff_adult(uuid, uuid, uuid, uuid, uuid, boolean, integer, text) from public, anon, authenticated;
grant execute on function pool_private.set_child_handoff_adult(uuid, uuid, uuid, uuid, uuid, boolean, integer, text) to authenticated;
create function public.request_handoff(p_request_id uuid, p_ride_id uuid, p_child_id uuid, p_enrollment_id uuid,
  p_revision integer, p_version integer, p_adult_family_id uuid, p_adult_id uuid) returns integer
language sql security invoker set search_path = '' as $$
  select pool_private.request_handoff(p_request_id, p_ride_id, p_child_id, p_enrollment_id, p_revision, p_version, p_adult_family_id, p_adult_id)
$$;
revoke all on function public.request_handoff(uuid, uuid, uuid, uuid, integer, integer, uuid, uuid) from public, anon, authenticated;
grant execute on function public.request_handoff(uuid, uuid, uuid, uuid, integer, integer, uuid, uuid) to authenticated;
revoke all on function pool_private.request_handoff(uuid, uuid, uuid, uuid, integer, integer, uuid, uuid) from public, anon, authenticated;
grant execute on function pool_private.request_handoff(uuid, uuid, uuid, uuid, integer, integer, uuid, uuid) to authenticated;
create function public.respond_handoff(p_command_id uuid, p_request_id uuid, p_version integer, p_action text) returns text
language sql security invoker set search_path = '' as $$
  select pool_private.respond_handoff(p_command_id, p_request_id, p_version, p_action)
$$;
revoke all on function public.respond_handoff(uuid, uuid, integer, text) from public, anon, authenticated;
grant execute on function public.respond_handoff(uuid, uuid, integer, text) to authenticated;
revoke all on function pool_private.respond_handoff(uuid, uuid, integer, text) from public, anon, authenticated;
grant execute on function pool_private.respond_handoff(uuid, uuid, integer, text) to authenticated;
revoke all on function pool_private.practice_membership_removed() from public, anon, authenticated;
revoke all on function pool_private.practice_ride_closed() from public, anon, authenticated;
revoke all on function pool_private.can_read_handoff_event(uuid, uuid, text, uuid) from public, anon, authenticated;
grant execute on function pool_private.can_read_handoff_event(uuid, uuid, text, uuid) to authenticated;
revoke all on function pool_private.practice_recipient_rows(uuid, uuid, uuid, integer, boolean) from public, anon, authenticated;
create function public.handoff_request_detail(p_request_id uuid) returns table(request_id uuid, ride_id uuid, child_id uuid, ride_revision integer, handoff_version integer,
  state text, child_name text, guardian_name text, family_name text, circle_name text, destination_summary text,
  destination text, ends_at timestamptz, timezone text, reply_deadline timestamptz, driver_name text, completed_at timestamptz,
  can_answer boolean, can_withdraw boolean, can_confirm boolean)
language sql security invoker set search_path = '' as $$
  select * from pool_private.handoff_request_detail(p_request_id)
$$;
revoke all on function public.handoff_request_detail(uuid) from public, anon, authenticated;
grant execute on function public.handoff_request_detail(uuid) to authenticated;
revoke all on function pool_private.handoff_request_detail(uuid) from public, anon, authenticated;
grant execute on function pool_private.handoff_request_detail(uuid) to authenticated;
create function public.my_handoff_tasks(p_after_id uuid default null, p_limit integer default 26) returns table(request_id uuid, ride_id uuid, child_id uuid, ride_revision integer, handoff_version integer,
  state text, child_name text, guardian_name text, family_name text, circle_name text, destination_summary text,
  destination text, ends_at timestamptz, timezone text, reply_deadline timestamptz, driver_name text, completed_at timestamptz,
  can_answer boolean, can_withdraw boolean, can_confirm boolean)
language sql security invoker set search_path = '' as $$
  select * from pool_private.my_handoff_tasks(p_after_id, p_limit)
$$;
revoke all on function public.my_handoff_tasks(uuid, integer) from public, anon, authenticated;
grant execute on function public.my_handoff_tasks(uuid, integer) to authenticated;
revoke all on function pool_private.my_handoff_tasks(uuid, integer) from public, anon, authenticated;
grant execute on function pool_private.my_handoff_tasks(uuid, integer) to authenticated;
create function public.handoff_statuses(p_ride_ids uuid[]) returns table(ride_id uuid, child_id uuid, enrollment_id uuid, handoff_version integer, progress text,
  arrangement text, recipient_name text, request_id uuid, can_request_external boolean, needs_replan boolean,
  pickup_blocked boolean, pickup_opens_at timestamptz)
language sql security invoker set search_path = '' as $$
  select * from pool_private.handoff_statuses(p_ride_ids)
$$;
revoke all on function public.handoff_statuses(uuid[]) from public, anon, authenticated;
grant execute on function public.handoff_statuses(uuid[]) to authenticated;
revoke all on function pool_private.handoff_statuses(uuid[]) from public, anon, authenticated;
grant execute on function pool_private.handoff_statuses(uuid[]) to authenticated;
create function public.my_handoff_replans(p_after_id uuid default null, p_limit integer default 26) returns table(ride_id uuid, pickup_summary text, destination_summary text, starts_at timestamptz,
  ends_at timestamptz, timezone text, direction text, revision integer, circle_id uuid)
language sql security invoker set search_path = '' as $$
  select * from pool_private.my_handoff_replans(p_after_id, p_limit)
$$;
revoke all on function public.my_handoff_replans(uuid, integer) from public, anon, authenticated;
grant execute on function public.my_handoff_replans(uuid, integer) to authenticated;
revoke all on function pool_private.my_handoff_replans(uuid, integer) from public, anon, authenticated;
grant execute on function pool_private.my_handoff_replans(uuid, integer) to authenticated;

-- Notification prompts use the same arrangement check as first pickup.
create function pool_private.notification_handoff_arrangements(p_ride uuid, p_now timestamptz)
returns table(child_id uuid, family_id uuid, status text, arrangement text, is_external boolean)
language sql stable set search_path = '' as $$
  select rr.child_id, rr.family_id, h.status,
    pool_private.practice_arrangement(r, rr, h, q, false, p_now), h.recipient_kind = 'external'
  from public.rides r
  join public.ride_riders rr on rr.ride_id = r.id
  left join public.ride_handoffs h on h.ride_id = rr.ride_id and h.child_id = rr.child_id
  left join public.ride_handoff_requests q on q.id = h.external_request_id
  where r.id = p_ride
$$;

revoke all on function pool_private.notification_handoff_arrangements(uuid, timestamptz) from public, anon, authenticated;

create or replace function pool_private.notification_missing_guardians(p_ride uuid)
returns table(child_id uuid, family_id uuid)
language sql stable set search_path = '' as $$
  select h.child_id, h.family_id
  from pool_private.notification_handoff_arrangements(p_ride, statement_timestamp()) h
  where h.status is distinct from 'scheduled' or h.arrangement not in ('guardian', 'pending', 'accepted')
$$;

create or replace function pool_private.notification_ready_for_pickup(p_ride uuid, p_assignment uuid) returns boolean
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
      and not exists (
        select from pool_private.notification_handoff_arrangements(r.id, statement_timestamp()) h
        where h.status is distinct from 'scheduled' or h.arrangement not in ('guardian', 'accepted')
          or (h.is_external and statement_timestamp() >= r.ends_at))
      and not exists (select from public.ride_trips t join public.driver_assignments other on other.id = t.assignment_id
        where t.completed_at is null and (other.driver_id = a.driver_id or other.vehicle_id = a.vehicle_id)))
$$;

create or replace function pool_private.notification_summary() returns jsonb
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
  with action_cards as materialized (
    select * from pool_private.notification_action_cards(v_actor,v_now,v_settings)
  ), actions as (
    select count(*) filter (where a.on_card) as action_count, count(*) filter (where a.invitation) as invitation_count
    from action_cards a
  ), waiting_rides as (
    select a.key from action_cards a where a.home_reply
    union
    select 'ride/' || task.ride_id
    from pool_private.practice_recipient_rows(v_actor, null, null, null, true) task
    where task.can_answer or task.can_confirm
    union
    select 'ride/' || r.id from pool_private.practice_replan_rides(null, null, v_now) r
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
  select to_jsonb(actions) || jsonb_build_object('home_reply_count',(select count(*) from waiting_rides),
    'unread_count',(select count(*) from updates where unread),
    'home_updates',coalesce((select jsonb_agg(payload order by occurred_at desc,key desc) from home),'[]'))
  into v_summary from actions;
  return v_summary;
end $$;
