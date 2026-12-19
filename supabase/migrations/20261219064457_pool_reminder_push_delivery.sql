-- Deliver a claimed reminder through the existing per-device push ledger.
-- Only the trusted dispatcher can retrieve delivery credentials.
create function pool_private.claim_reminder_push_deliveries(
  p_ride_id uuid,
  p_user_id uuid,
  p_reminder_kind text,
  p_limit integer default 100
) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_now timestamptz := clock_timestamp();
  v_reminder pool_private.ride_reminder_dispatches;
  v_key text;
  v_payload jsonb;
  v_result jsonb;
begin
  if p_ride_id is null or p_user_id is null
    or p_reminder_kind is null or p_reminder_kind not in ('driver_pre_ride', 'family_pre_ride')
    or p_limit is null or p_limit not between 1 and 200 then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  select * into v_reminder
  from pool_private.ride_reminder_dispatches
  where ride_id = p_ride_id and user_id = p_user_id and reminder_kind = p_reminder_kind
  for update;
  if not found or (v_reminder.delivered_at is null and v_reminder.lease_expires_at <= v_now) then
    raise exception 'reminder lease unavailable' using errcode = 'PT409';
  end if;
  if v_reminder.delivered_at is not null then
    return jsonb_build_object('pending', 0, 'deliveries', '[]'::jsonb);
  end if;

  -- Recheck the current authorization and preference before every attempt.
  -- A withdrawn, cancelled or started ride must never produce a stale reminder.
  select jsonb_build_object(
    'ride_id', r.id, 'kind', p_reminder_kind,
    'minutes', greatest(1, round(extract(epoch from (r.starts_at - v_now)) / 60)::integer),
    'pickup_summary', r.pickup_summary, 'destination_summary', r.destination_summary
  ) into v_payload
  from public.rides r
  left join pool_private.notification_preferences_store pref on pref.user_id = p_user_id
  where r.id = p_ride_id and r.cancelled_at is null and r.starts_at > v_now
    and not exists (select 1 from public.ride_trips t where t.ride_id = r.id)
    and (
      (p_reminder_kind = 'driver_pre_ride'
        and r.starts_at <= v_now + make_interval(mins => pool_private.reminder_lead_minutes(coalesce(pref.driver_reminder, '30m')))
        and exists (
          select 1 from public.driver_assignments a
          join public.driver_proposals p on p.id = a.proposal_id
          join public.family_members fm on fm.family_id = p.driver_family_id
            and fm.user_id = p_user_id and fm.removed_at is null
          join public.circle_families cf on cf.circle_id = r.circle_id
            and cf.family_id = p.driver_family_id and cf.removed_at is null
          where a.ride_id = r.id and a.driver_id = p_user_id and a.released_at is null
        ))
      or (p_reminder_kind = 'family_pre_ride'
        and r.starts_at <= v_now + make_interval(mins => pool_private.reminder_lead_minutes(pref.family_reminder))
        and exists (
          select 1 from public.ride_families rf
          join public.family_members fm on fm.family_id = rf.family_id
            and fm.user_id = p_user_id and fm.removed_at is null
          join public.circle_families cf on cf.circle_id = r.circle_id
            and cf.family_id = rf.family_id and cf.removed_at is null
          where rf.ride_id = r.id and rf.status = 'joined'
        )
        and not exists (
          select 1 from public.driver_assignments a
          where a.ride_id = r.id and a.driver_id = p_user_id and a.released_at is null
        ))
    );
  if v_payload is null then
    return jsonb_build_object('pending', 0, 'deliveries', '[]'::jsonb);
  end if;

  v_key := 'reminder:' || p_ride_id || ':' || p_user_id || ':' || p_reminder_kind;
  with outstanding as materialized (
    select d.*, pd.claimed_at
    from pool_private.push_devices d
    left join pool_private.push_deliveries pd
      on pd.device_id = d.id and pd.dedupe_key = v_key
    where d.user_id = p_user_id and d.revoked_at is null and d.failure_count < 5
      and (d.transport <> 'web_push' or pool_private.trusted_web_push_endpoint(d.web_endpoint))
      and (pd.device_id is null or (pd.status = 'pending' and pd.attempts < 5))
  ), candidates as materialized (
    select d.* from outstanding d
    where d.claimed_at is null or d.claimed_at <= v_now - interval '2 minutes'
    order by d.id
    limit p_limit
  ), inserted as (
    insert into pool_private.push_deliveries (
      device_id, user_id, dedupe_key, kind, topic, status, attempts, claimed_at, created_at
    )
    select c.id, c.user_id, v_key, 'update', 'ride_reminders', 'pending', 1, v_now, v_now
    from candidates c
    on conflict (device_id, dedupe_key) do update set
      attempts = pool_private.push_deliveries.attempts + 1,
      claimed_at = v_now
    where pool_private.push_deliveries.status = 'pending' and pool_private.push_deliveries.attempts < 5
      and (pool_private.push_deliveries.claimed_at is null
        or pool_private.push_deliveries.claimed_at <= v_now - interval '2 minutes')
    returning device_id
  )
  select jsonb_build_object(
    'pending', (select count(*) from outstanding),
    'deliveries', coalesce(jsonb_agg(jsonb_build_object(
      'device_id', c.id, 'platform', c.platform, 'transport', c.transport,
      'expo_token', c.expo_token, 'web_endpoint', c.web_endpoint,
      'web_p256dh', c.web_p256dh, 'web_auth', c.web_auth,
      'dedupe_key', v_key, 'kind', 'update', 'topic', 'ride_reminders', 'payload', v_payload
    ) order by c.id), '[]'::jsonb)
  ) into v_result
  from candidates c join inserted i on i.device_id = c.id;
  return v_result;
end $$;

create function public.claim_reminder_push_deliveries(
  p_ride_id uuid,
  p_user_id uuid,
  p_reminder_kind text,
  p_limit integer default 100
) returns jsonb
language sql security invoker set search_path = '' as $$
  select pool_private.claim_reminder_push_deliveries(p_ride_id, p_user_id, p_reminder_kind, p_limit)
$$;

revoke all on function
  pool_private.claim_reminder_push_deliveries(uuid, uuid, text, integer),
  public.claim_reminder_push_deliveries(uuid, uuid, text, integer)
from public, anon, authenticated;
grant execute on function
  pool_private.claim_reminder_push_deliveries(uuid, uuid, text, integer),
  public.claim_reminder_push_deliveries(uuid, uuid, text, integer)
to service_role;
