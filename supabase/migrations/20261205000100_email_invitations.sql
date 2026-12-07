alter table public.invitations
  add column email_delivery_started_at timestamptz,
  add column email_send_claim_until timestamptz,
  add column email_sent_at timestamptz,
  add constraint invitations_email_delivery_order
    check (email_sent_at is null or email_sent_at >= email_delivery_started_at and email_delivery_started_at is not null);

create index invitations_email_sender_recent
  on public.invitations (created_by, email_delivery_started_at)
  where email_delivery_started_at is not null;

-- Existing invitations remain valid. Only the server can prepare new emails.
revoke execute on function public.create_invitation(text, uuid, text),
  pool_private.create_invitation(text, uuid, text) from public, anon, authenticated, service_role;

create function pool_private.prepare_email_invitation(
  p_actor_id uuid, p_kind text, p_scope_id uuid, p_email text, p_token_secret text
) returns table(invitation_id uuid, token text, email text, email_sent_at timestamptz)
language plpgsql security definer
set search_path = ''
as $$
declare
  v_actor uuid;
  v_email text := lower(btrim(p_email));
  v_invitation public.invitations;
  v_id uuid;
  v_token text;
  v_now timestamptz;
begin
  -- The service role passes the user ID verified by the email endpoint.
  -- Recheck the current Auth record without changing PostgREST's JWT context.
  select u.id into v_actor from auth.users u
  where u.id = p_actor_id and u.email_confirmed_at is not null
    and u.email is not null and not u.is_anonymous and u.deleted_at is null
    and (u.banned_until is null or u.banned_until <= now());
  if v_actor is null then
    raise exception 'unauthenticated' using errcode = 'PT401';
  end if;

  if p_kind is null or p_kind not in ('guardian', 'circle')
    or v_email is null or length(v_email) not between 3 and 254
    or v_email !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  if p_token_secret is null or octet_length(p_token_secret) < 32 then
    raise exception 'invitation_delivery_unconfigured' using errcode = 'PT503';
  end if;

  -- Serialize the actor's send limit across different scopes. Other membership
  -- commands only take the existing scope locks and never need this advisory lock.
  perform pg_advisory_xact_lock(1150919072, hashtext(v_actor::text));
  perform pool_private.lock_scope(p_kind, p_scope_id);
  -- Match the owner and coordinator rules in pool_private.inviter_authorized.
  if not (case p_kind
    when 'guardian' then exists (
      select 1 from public.family_members fm
      where fm.family_id = p_scope_id and fm.user_id = v_actor
        and fm.role = 'owner' and fm.removed_at is null
    )
    when 'circle' then exists (
      select 1 from public.circles c
      join public.family_members fm
        on fm.family_id = c.coordinator_family_id and fm.user_id = c.coordinator_id
      join public.circle_families cf
        on cf.circle_id = c.id and cf.family_id = c.coordinator_family_id
      where c.id = p_scope_id and c.coordinator_id = v_actor and fm.role = 'owner'
        and fm.removed_at is null and cf.removed_at is null
    )
    else false
  end) then
    raise exception 'not_found' using errcode = 'PT404';
  end if;
  v_now := clock_timestamp();

  select i.* into v_invitation
  from public.invitations i
  where i.kind = p_kind and coalesce(i.family_id, i.circle_id) = p_scope_id
    and i.email = v_email and i.email_delivery_started_at is not null
    and i.revoked_at is null and i.consumed_at is null and i.expires_at > v_now
  order by i.created_at desc
  limit 1;
  if found then
    if v_invitation.email_sent_at is null then
      -- A retry uses the same acceptance link and mail-provider idempotency key.
      v_token := encode(extensions.hmac(v_invitation.id::text, p_token_secret, 'sha256'), 'hex');
      if extensions.digest(v_token, 'sha256') <> v_invitation.token_digest then
        raise exception 'invitation_delivery_key_changed' using errcode = 'PT409';
      end if;
    end if;
    return query select v_invitation.id, v_token, v_email, v_invitation.email_sent_at;
    return;
  end if;

  if (
    select count(*) from public.invitations i
    where i.created_by = v_actor and i.email_delivery_started_at > v_now - interval '1 hour'
  ) >= 20 then
    raise exception 'invitation_send_limit' using errcode = 'PT429';
  end if;

  v_id := gen_random_uuid();
  v_token := encode(extensions.hmac(v_id::text, p_token_secret, 'sha256'), 'hex');
  insert into public.invitations (
    id, kind, family_id, circle_id, email, token_digest, created_by,
    created_at, expires_at, email_delivery_started_at
  ) values (
    v_id, p_kind, case when p_kind = 'guardian' then p_scope_id end,
    case when p_kind = 'circle' then p_scope_id end, v_email,
    extensions.digest(v_token, 'sha256'), v_actor, v_now, v_now + interval '7 days', v_now
  );
  return query select v_id, v_token, v_email, null::timestamptz;
end
$$;

create function pool_private.mark_invitation_email_sent(p_invitation_id uuid)
returns boolean language sql security definer set search_path = '' as $$
  with marked as (
    update public.invitations
    set email_sent_at = coalesce(email_sent_at, clock_timestamp())
    where id = p_invitation_id and email_delivery_started_at is not null
      and revoked_at is null and expires_at > clock_timestamp()
    returning id
  )
  select exists (select 1 from marked)
$$;

-- SMTP doesn't deduplicate requests. Hold one short-lived send claim per invite
-- so concurrent requests cannot both send before the provider confirms it.
create function pool_private.claim_invitation_email_send(p_invitation_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare
  invitation public.invitations;
  checked_at timestamptz;
begin
  select i.* into invitation from public.invitations i
  where i.id = p_invitation_id for update;
  checked_at := clock_timestamp();
  if not found or invitation.email_delivery_started_at is null
    or invitation.revoked_at is not null or invitation.consumed_at is not null
    or invitation.expires_at <= checked_at then
    return 'closed';
  end if;
  if invitation.email_sent_at is not null then return 'sent'; end if;
  if invitation.email_send_claim_until > checked_at then return 'busy'; end if;

  update public.invitations
  set email_send_claim_until = checked_at + interval '30 seconds'
  where id = p_invitation_id;
  return 'claimed';
end
$$;

create function public.prepare_email_invitation(
  p_actor_id uuid, p_kind text, p_scope_id uuid, p_email text, p_token_secret text
) returns table(invitation_id uuid, token text, email text, email_sent_at timestamptz)
language sql security invoker set search_path = '' as $$
  select * from pool_private.prepare_email_invitation(
    p_actor_id, p_kind, p_scope_id, p_email, p_token_secret
  )
$$;

create function public.mark_invitation_email_sent(p_invitation_id uuid)
returns boolean language sql security invoker set search_path = '' as $$
  select pool_private.mark_invitation_email_sent(p_invitation_id)
$$;

create function public.claim_invitation_email_send(p_invitation_id uuid)
returns text language sql security invoker set search_path = '' as $$
  select pool_private.claim_invitation_email_send(p_invitation_id)
$$;

grant usage on schema pool_private to service_role;
revoke all on function public.prepare_email_invitation(uuid, text, uuid, text, text),
  public.claim_invitation_email_send(uuid),
  public.mark_invitation_email_sent(uuid),
  pool_private.prepare_email_invitation(uuid, text, uuid, text, text),
  pool_private.claim_invitation_email_send(uuid),
  pool_private.mark_invitation_email_sent(uuid) from public, anon, authenticated;
grant execute on function public.prepare_email_invitation(uuid, text, uuid, text, text),
  public.claim_invitation_email_send(uuid),
  public.mark_invitation_email_sent(uuid),
  pool_private.prepare_email_invitation(uuid, text, uuid, text, text),
  pool_private.claim_invitation_email_send(uuid),
  pool_private.mark_invitation_email_sent(uuid) to service_role;

drop function public.list_invitations(text, uuid);
drop function pool_private.list_invitations(text, uuid);

create function pool_private.list_invitations(p_kind text, p_scope_id uuid)
returns table(
  id uuid, email text, created_at timestamptz, expires_at timestamptz,
  revoked_at timestamptz, consumed_at timestamptz,
  email_delivery_started_at timestamptz, email_sent_at timestamptz
) language plpgsql security definer set search_path = '' as $$
begin
  perform pool_private.require_actor();
  if not pool_private.administers(p_kind, p_scope_id) then
    raise exception 'not_found' using errcode = 'PT404';
  end if;
  return query select i.id, i.email, i.created_at, i.expires_at, i.revoked_at, i.consumed_at,
    i.email_delivery_started_at, i.email_sent_at
  from public.invitations i
  where i.kind = p_kind and coalesce(i.family_id, i.circle_id) = p_scope_id
  order by i.created_at desc limit 100;
end
$$;

create function public.list_invitations(p_kind text, p_scope_id uuid)
returns table(
  id uuid, email text, created_at timestamptz, expires_at timestamptz,
  revoked_at timestamptz, consumed_at timestamptz,
  email_delivery_started_at timestamptz, email_sent_at timestamptz
) language sql security invoker set search_path = '' as $$
  select * from pool_private.list_invitations(p_kind, p_scope_id)
$$;

revoke all on function pool_private.list_invitations(text, uuid),
  public.list_invitations(text, uuid) from public, anon, authenticated;
grant execute on function pool_private.list_invitations(text, uuid),
  public.list_invitations(text, uuid) to authenticated;
