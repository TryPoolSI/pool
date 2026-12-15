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
  v_actor uuid := pool_private.actor();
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
  v_actor uuid := pool_private.actor();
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
  v_actor uuid := pool_private.actor();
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
  v_actor uuid := pool_private.actor();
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

  select t.*
  into v_token
  from public.calendar_feed_tokens t
  join auth.users u
    on u.id = t.user_id
  where t.token_digest = p_token_digest
    and t.revoked_at is null
    and u.email_confirmed_at is not null
    and u.email is not null
    and not u.is_anonymous
    and u.deleted_at is null
    and (u.banned_until is null or u.banned_until <= now());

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
          and (
            da_any.released_at is null
            or (da_any.id = rt.assignment_id and da_any.release_reason = 'completed')
          )
      ) as has_driver
    from public.rides r
    join public.circles c
      on c.id = r.circle_id
    left join public.ride_trips rt
      on rt.ride_id = r.id
     and rt.completed_at is not null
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
     and (
       da_self.released_at is null
       or (da_self.id = rt.assignment_id and da_self.release_reason = 'completed')
     )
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

-- Expose coarse ride direction on driver_status projections so driver-only
-- exports preserve outbound vs return trip identity.
drop function public.driver_status(uuid);
drop function public.driver_statuses(uuid[]);
drop function public.driver_inbox(timestamptz,uuid,integer,boolean);
drop function pool_private.driver_status(uuid[],boolean,boolean,timestamptz,uuid,integer);

create function pool_private.driver_status(p_ride_ids uuid[],p_driver_only boolean,p_pending_only boolean,p_after_start timestamptz,p_after_id uuid,p_limit integer) returns table(proposal_id uuid,ride_id uuid,ride_revision integer,driver_id uuid,driver_name text,vehicle_id uuid,vehicle_label text,vehicle_version integer,passenger_seats integer,available_seats integer,restraints_confirmed boolean,accepted_at timestamptz,deadline timestamptz,proposal_status text,coverage text,rider_count integer,booster_count integer,child_seat_count integer,consent_count integer,pickup_summary text,destination_summary text,starts_at timestamptz,ends_at timestamptz,timezone text,is_driver boolean,cancelled_at timestamptz,mode text,current_assignment_id uuid,current_assignment_revision integer,current_driver_name text,current_proposal_id uuid,current_proposal_revision integer,is_current_driver boolean,current_assignment_release_reason text,is_completed_driver boolean,direction text) language plpgsql security definer set search_path = '' as $$
begin
  perform pool_private.require_actor();
  if p_driver_only is null or p_pending_only is null or p_limit is null or p_limit not between 1 and 1000
    or (p_ride_ids is null and not p_driver_only)
    or (p_ride_ids is not null and (cardinality(p_ride_ids)>1000 or cardinality(p_ride_ids)<>(select count(distinct x) from unnest(p_ride_ids) x)))
    or ((p_after_start is null)<>(p_after_id is null)) or (p_after_start is not null and not isfinite(p_after_start)) then raise exception 'validation' using errcode='PT400'; end if;
  return query select p.id,r.id,p.ride_revision,p.driver_id,pr.display_name,v.id,v.label,p.vehicle_version,v.passenger_seats,p.available_seats,p.restraints_confirmed,p.accepted_at,p.deadline,
    case when p.status='pending' and p.deadline<=clock_timestamp() then 'expired' else p.status end,
    case when exists(select 1 from public.ride_trips t join public.driver_assignments a on a.id=t.assignment_id where t.ride_id=r.id and t.completed_at is not null) then 'confirmed' when exists(select 1 from public.driver_assignments a where a.ride_id=r.id and a.released_at is null) then 'confirmed'
      when p.status='pending' and p.deadline>clock_timestamp() then 'awaiting_confirmation' else 'needs_driver' end,
    jsonb_array_length(p.roster),
    (select count(*)::integer from jsonb_array_elements(p.roster) x where x->>'seat'='booster'),
    (select count(*)::integer from jsonb_array_elements(p.roster) x where x->>'seat'='child-seat'),
    (select count(*)::integer from public.ride_driver_consents c where c.proposal_id=p.id and c.revoked_at is null),
    r.pickup_summary,r.destination_summary,r.starts_at,r.ends_at,r.timezone,p.driver_id=pool_private.actor(),r.cancelled_at,p.mode,origin.id,origin.ride_revision,
    (select display_name from public.profiles where id=origin.driver_id),origin.proposal_id,origin.ride_revision,
    origin.released_at is null and origin.driver_id=pool_private.actor(),origin.release_reason,
    exists(select 1 from public.ride_trips t join public.driver_assignments completed on completed.id=t.assignment_id
      where t.ride_id=r.id and t.completed_at is not null and completed.driver_id=pool_private.actor()),
    r.direction
    from public.driver_proposals p join public.rides r on r.id=p.ride_id join public.vehicles v on v.id=p.vehicle_id join public.profiles pr on pr.id=p.driver_id
    left join lateral (select a.* from public.driver_assignments a where a.ride_id=r.id
      order by (a.released_at is null) desc,a.confirmed_at desc,a.id desc limit 1) origin on true
    where (p_ride_ids is null or r.id=any(p_ride_ids))
      and (not p_driver_only or p.driver_id=pool_private.actor() or (not p_pending_only and pool_private.confirmed_driver(r.id)))
      and (not p_pending_only or (p.status='pending' and p.deadline>clock_timestamp()))
      and (p_after_start is null or (r.starts_at,r.id)>(p_after_start,p_after_id)) and
      (exists(select 1 from public.ride_families rf where rf.ride_id=r.id and rf.status in ('joined','invited')
         and pool_private.member_of(rf.family_id) and pool_private.ride_family_active(rf.circle_id,rf.family_id)) or
       (p.driver_id=pool_private.actor() and pool_private.driver_is_member(r.circle_id,p.driver_family_id,p.driver_id)) or pool_private.confirmed_driver(r.id))
      and p.id=(select newest.id from public.driver_proposals newest where newest.ride_id=r.id order by newest.ride_revision desc,newest.request_order desc limit 1)
    order by r.starts_at,r.id limit p_limit;
end $$;

create function public.driver_status(p_ride_id uuid) returns table(proposal_id uuid,ride_id uuid,ride_revision integer,driver_id uuid,driver_name text,vehicle_id uuid,vehicle_label text,vehicle_version integer,passenger_seats integer,available_seats integer,restraints_confirmed boolean,accepted_at timestamptz,deadline timestamptz,proposal_status text,coverage text,rider_count integer,booster_count integer,child_seat_count integer,consent_count integer,pickup_summary text,destination_summary text,starts_at timestamptz,ends_at timestamptz,timezone text,is_driver boolean,cancelled_at timestamptz,mode text,current_assignment_id uuid,current_assignment_revision integer,current_driver_name text,current_proposal_id uuid,current_proposal_revision integer,is_current_driver boolean,current_assignment_release_reason text,is_completed_driver boolean,direction text) language sql security invoker set search_path = '' as $$ select * from pool_private.driver_status(array[p_ride_id],false,false,null,null,1) $$;
revoke all on function public.driver_status(uuid) from public,anon,authenticated;
grant execute on function public.driver_status(uuid) to authenticated;

create function public.driver_statuses(p_ride_ids uuid[]) returns table(proposal_id uuid,ride_id uuid,ride_revision integer,driver_id uuid,driver_name text,vehicle_id uuid,vehicle_label text,vehicle_version integer,passenger_seats integer,available_seats integer,restraints_confirmed boolean,accepted_at timestamptz,deadline timestamptz,proposal_status text,coverage text,rider_count integer,booster_count integer,child_seat_count integer,consent_count integer,pickup_summary text,destination_summary text,starts_at timestamptz,ends_at timestamptz,timezone text,is_driver boolean,cancelled_at timestamptz,mode text,current_assignment_id uuid,current_assignment_revision integer,current_driver_name text,current_proposal_id uuid,current_proposal_revision integer,is_current_driver boolean,current_assignment_release_reason text,is_completed_driver boolean,direction text) language sql security invoker set search_path = '' as $$ select * from pool_private.driver_status(p_ride_ids,false,false,null,null,1000) $$;
revoke all on function public.driver_statuses(uuid[]) from public,anon,authenticated;
grant execute on function public.driver_statuses(uuid[]) to authenticated;

create function public.driver_inbox(p_after_start timestamptz default null,p_after_id uuid default null,p_limit integer default 26,p_pending_only boolean default false) returns table(proposal_id uuid,ride_id uuid,ride_revision integer,driver_id uuid,driver_name text,vehicle_id uuid,vehicle_label text,vehicle_version integer,passenger_seats integer,available_seats integer,restraints_confirmed boolean,accepted_at timestamptz,deadline timestamptz,proposal_status text,coverage text,rider_count integer,booster_count integer,child_seat_count integer,consent_count integer,pickup_summary text,destination_summary text,starts_at timestamptz,ends_at timestamptz,timezone text,is_driver boolean,cancelled_at timestamptz,mode text,current_assignment_id uuid,current_assignment_revision integer,current_driver_name text,current_proposal_id uuid,current_proposal_revision integer,is_current_driver boolean,current_assignment_release_reason text,is_completed_driver boolean,direction text) language sql security invoker set search_path = '' as $$ select * from pool_private.driver_status(null,true,p_pending_only,p_after_start,p_after_id,p_limit) $$;
revoke all on function public.driver_inbox(timestamptz,uuid,integer,boolean) from public,anon,authenticated;
grant execute on function public.driver_inbox(timestamptz,uuid,integer,boolean) to authenticated;

revoke all on function pool_private.driver_status(uuid[],boolean,boolean,timestamptz,uuid,integer) from public,anon,authenticated;
grant execute on function pool_private.driver_status(uuid[],boolean,boolean,timestamptz,uuid,integer) to authenticated;
