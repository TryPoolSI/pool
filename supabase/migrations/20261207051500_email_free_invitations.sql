-- Additive email-free invitation flows:
-- 1. Shareable expiring single-use invitation code and link
-- 2. Account personal code and in-app addressed invitations

alter table public.invitations
  add column delivery_mode text not null default 'email'
    check (delivery_mode in ('email', 'shareable', 'account')),
  add column code_digest bytea unique
    check (code_digest is null or octet_length(code_digest) = 32),
  add column recipient_id uuid references auth.users(id),
  add column recipient_code_last4 text
    check (recipient_code_last4 is null or recipient_code_last4 ~ '^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$'),
  add column declined_at timestamptz,
  alter column email drop not null,
  alter column token_digest drop not null;

alter table public.invitations
  add constraint invitations_delivery_mode_fields_check check (
    (delivery_mode = 'email' and email is not null and token_digest is not null and code_digest is null and recipient_id is null and recipient_code_last4 is null) or
    (delivery_mode = 'shareable' and email is null and token_digest is not null and code_digest is not null and recipient_id is null and recipient_code_last4 is null) or
    (delivery_mode = 'account' and email is null and token_digest is null and code_digest is null and recipient_id is not null and recipient_code_last4 is not null)
  );

create index invitations_account_pending
  on public.invitations(recipient_id, created_at desc)
  where delivery_mode = 'account' and consumed_at is null and revoked_at is null and declined_at is null;

create index invitations_created_by_recent
  on public.invitations(created_by, created_at desc);

create table public.personal_codes (
  user_id uuid primary key references auth.users(id),
  code text not null check (code ~ '^POOL-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}-[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{4}$'),
  code_digest bytea not null unique check (octet_length(code_digest) = 32),
  created_at timestamptz not null default now(),
  rotated_at timestamptz not null default now()
);

alter table public.personal_codes enable row level security;
revoke all on public.personal_codes from public, anon, authenticated;

create table pool_private.rate_limits (
  actor_id uuid not null references auth.users(id),
  bucket text not null check (bucket in ('shareable_redeem', 'personal_code_send', 'invitation_create', 'personal_code_rotate')),
  window_started_at timestamptz not null default clock_timestamp(),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  primary key (actor_id, bucket)
);

-- Unbiased 5-bit selection per byte (256 is an exact multiple of 32).
create function pool_private.random_code_chars(p_length integer) returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_alphabet constant text := '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  v_bytes bytea := extensions.gen_random_bytes(p_length);
  v_out text := '';
  v_i integer;
begin
  for v_i in 0..(p_length - 1) loop
    v_out := v_out || substr(v_alphabet, (get_byte(v_bytes, v_i) % 32) + 1, 1);
  end loop;
  return v_out;
end $$;

create function pool_private.format_code(p_prefix text, p_chars text) returns text
language sql immutable security definer set search_path = '' as $$
  select p_prefix || '-' || substr(p_chars, 1, 4) || '-' || substr(p_chars, 5, 4) || '-' || substr(p_chars, 9, 4)
$$;

create function pool_private.normalize_invitation_code(p_input text) returns text
language plpgsql immutable security definer set search_path = '' as $$
declare v_norm text;
begin
  if p_input is null then return null; end if;
  v_norm := upper(regexp_replace(btrim(p_input), '[\s-]+', '', 'g'));
  if v_norm !~ '^JOIN[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$' then return null; end if;
  return v_norm;
end $$;

create function pool_private.normalize_personal_code(p_input text) returns text
language plpgsql immutable security definer set search_path = '' as $$
declare v_norm text;
begin
  if p_input is null then return null; end if;
  v_norm := upper(regexp_replace(btrim(p_input), '[\s-]+', '', 'g'));
  if v_norm !~ '^POOL[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{12}$' then return null; end if;
  return v_norm;
end $$;

create function pool_private.touch_rate_limit(p_actor uuid, p_bucket text, p_window interval) returns integer
language plpgsql security definer set search_path = '' as $$
declare v_row pool_private.rate_limits;
begin
  insert into pool_private.rate_limits(actor_id, bucket, window_started_at, attempt_count)
  values (p_actor, p_bucket, clock_timestamp(), 0)
  on conflict (actor_id, bucket) do nothing;
  select * into v_row from pool_private.rate_limits where actor_id = p_actor and bucket = p_bucket for update;
  if v_row.window_started_at <= clock_timestamp() - p_window then
    update pool_private.rate_limits
    set window_started_at = clock_timestamp(), attempt_count = 0
    where actor_id = p_actor and bucket = p_bucket;
    return 0;
  end if;
  return v_row.attempt_count;
end $$;

create function pool_private.increment_rate_limit(p_actor uuid, p_bucket text) returns void
language sql security definer set search_path = '' as $$
  update pool_private.rate_limits
  set attempt_count = attempt_count + 1
  where actor_id = p_actor and bucket = p_bucket
$$;

create function pool_private.check_scope_pending_limit(p_kind text, p_scope_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_pending integer;
begin
  select count(*) into v_pending
  from public.invitations i
  where i.kind = p_kind
    and coalesce(i.family_id, i.circle_id) = p_scope_id
    and i.consumed_at is null
    and i.revoked_at is null
    and i.declined_at is null
    and i.expires_at > clock_timestamp();
  if v_pending >= 25 then
    raise exception 'too_many_pending' using errcode = 'PT429';
  end if;
end $$;

create function pool_private.inviter_name_for(p_user_id uuid) returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select p.display_name from public.profiles p where p.id = p_user_id), 'Pool member')
$$;

create function pool_private.my_personal_code() returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_chars text;
  v_code text;
  v_digest bytea;
  v_constraint text;
begin
  select code into v_code from public.personal_codes where user_id = v_actor;
  if found then return v_code; end if;

  loop
    v_chars := pool_private.random_code_chars(12);
    v_code := pool_private.format_code('POOL', v_chars);
    v_digest := extensions.digest('POOL' || v_chars, 'sha256');
    begin
      insert into public.personal_codes(user_id, code, code_digest)
      values (v_actor, v_code, v_digest)
      on conflict (user_id) do nothing;
      exit;
    exception when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'personal_codes_code_digest_key' then
        continue;
      end if;
      raise;
    end;
  end loop;

  select code into v_code from public.personal_codes where user_id = v_actor;
  return v_code;
end $$;

create function pool_private.rotate_personal_code() returns text
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_attempts integer;
  v_chars text;
  v_code text;
  v_digest bytea;
  v_constraint text;
begin
  v_attempts := pool_private.touch_rate_limit(v_actor, 'personal_code_rotate', interval '24 hours');
  if v_attempts >= 5 then
    raise exception 'rate_limited' using errcode = 'PT429';
  end if;

  loop
    v_chars := pool_private.random_code_chars(12);
    v_code := pool_private.format_code('POOL', v_chars);
    v_digest := extensions.digest('POOL' || v_chars, 'sha256');
    begin
      insert into public.personal_codes(user_id, code, code_digest, rotated_at)
      values (v_actor, v_code, v_digest, clock_timestamp())
      on conflict (user_id) do update
        set code = excluded.code,
            code_digest = excluded.code_digest,
            rotated_at = clock_timestamp();
      exit;
    exception when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'personal_codes_code_digest_key' then
        continue;
      end if;
      raise;
    end;
  end loop;

  perform pool_private.increment_rate_limit(v_actor, 'personal_code_rotate');
  return v_code;
end $$;

create or replace function pool_private.create_invitation(p_kind text, p_scope_id uuid, p_email text)
returns table(invitation_id uuid, token text)
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_token text := encode(extensions.gen_random_bytes(32), 'hex');
  v_id uuid;
  v_creates integer;
begin
  perform pool_private.lock_scope(p_kind, p_scope_id);
  if not pool_private.administers(p_kind, p_scope_id) then raise exception 'not_found' using errcode = 'PT404'; end if;
  if p_email is null or length(btrim(p_email)) not between 3 and 254 or btrim(p_email) !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' then
    raise exception 'validation' using errcode = 'PT400'; end if;
  perform pool_private.check_scope_pending_limit(p_kind, p_scope_id);
  v_creates := pool_private.touch_rate_limit(v_actor, 'invitation_create', interval '15 minutes');
  if v_creates >= 30 then raise exception 'rate_limited' using errcode = 'PT429'; end if;
  insert into public.invitations(kind, family_id, circle_id, delivery_mode, email, token_digest, created_by)
    values(p_kind, case when p_kind = 'guardian' then p_scope_id end, case when p_kind = 'circle' then p_scope_id end,
      'email', lower(btrim(p_email)), extensions.digest(v_token, 'sha256'), v_actor) returning id into v_id;
  perform pool_private.increment_rate_limit(v_actor, 'invitation_create');
  return query select v_id, v_token;
end $$;

create function pool_private.create_shareable_invitation(p_kind text, p_scope_id uuid)
returns table(invitation_id uuid, token text, code text, expires_at timestamptz)
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_token text := encode(extensions.gen_random_bytes(32), 'hex');
  v_chars text;
  v_code text;
  v_code_digest bytea;
  v_id uuid;
  v_expires timestamptz;
  v_creates integer;
  v_constraint text;
begin
  perform pool_private.lock_scope(p_kind, p_scope_id);
  if not pool_private.administers(p_kind, p_scope_id) then raise exception 'not_found' using errcode = 'PT404'; end if;
  perform pool_private.check_scope_pending_limit(p_kind, p_scope_id);
  v_creates := pool_private.touch_rate_limit(v_actor, 'invitation_create', interval '15 minutes');
  if v_creates >= 30 then raise exception 'rate_limited' using errcode = 'PT429'; end if;

  loop
    v_chars := pool_private.random_code_chars(12);
    v_code := pool_private.format_code('JOIN', v_chars);
    v_code_digest := extensions.digest('JOIN' || v_chars, 'sha256');
    begin
      insert into public.invitations(kind, family_id, circle_id, delivery_mode, token_digest, code_digest, created_by)
      values (
        p_kind,
        case when p_kind = 'guardian' then p_scope_id end,
        case when p_kind = 'circle' then p_scope_id end,
        'shareable',
        extensions.digest(v_token, 'sha256'),
        v_code_digest,
        v_actor
      )
      returning id, public.invitations.expires_at into v_id, v_expires;
      exit;
    exception when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'invitations_code_digest_key' then
        continue;
      end if;
      raise;
    end;
  end loop;

  perform pool_private.increment_rate_limit(v_actor, 'invitation_create');
  return query select v_id, v_token, v_code, v_expires;
end $$;

create function pool_private.create_personal_code_invitation(p_kind text, p_scope_id uuid, p_personal_code text)
returns table(status text, invitation_id uuid)
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_norm text;
  v_attempts integer;
  v_creates integer;
  v_recipient uuid;
  v_id uuid;
begin
  perform pool_private.lock_scope(p_kind, p_scope_id);
  if not pool_private.administers(p_kind, p_scope_id) then raise exception 'not_found' using errcode = 'PT404'; end if;
  v_norm := pool_private.normalize_personal_code(p_personal_code);
  if v_norm is null then raise exception 'validation' using errcode = 'PT400'; end if;

  v_attempts := pool_private.touch_rate_limit(v_actor, 'personal_code_send', interval '15 minutes');
  if v_attempts >= 10 then raise exception 'rate_limited' using errcode = 'PT429'; end if;

  select pc.user_id into v_recipient
  from public.personal_codes pc
  join auth.users u on u.id = pc.user_id
  where pc.code_digest = extensions.digest(v_norm, 'sha256')
    and u.email_confirmed_at is not null
    and u.email is not null
    and not u.is_anonymous
    and u.deleted_at is null
    and (u.banned_until is null or u.banned_until <= now());

  if not found then
    perform pool_private.increment_rate_limit(v_actor, 'personal_code_send');
    return query select 'not_found'::text, null::uuid;
    return;
  end if;

  if v_recipient = v_actor then
    raise exception 'self_invite' using errcode = 'PT400';
  end if;

  if exists(
    select 1 from public.invitations i
    where i.kind = p_kind
      and coalesce(i.family_id, i.circle_id) = p_scope_id
      and i.delivery_mode = 'account'
      and i.recipient_id = v_recipient
      and i.consumed_at is null
      and i.revoked_at is null
      and i.declined_at is null
      and i.expires_at > clock_timestamp()
  ) then
    raise exception 'already_invited' using errcode = 'PT409';
  end if;

  perform pool_private.check_scope_pending_limit(p_kind, p_scope_id);
  v_creates := pool_private.touch_rate_limit(v_actor, 'invitation_create', interval '15 minutes');
  if v_creates >= 30 then raise exception 'rate_limited' using errcode = 'PT429'; end if;

  insert into public.invitations(
    kind, family_id, circle_id, delivery_mode, recipient_id, recipient_code_last4, created_by
  )
  values (
    p_kind,
    case when p_kind = 'guardian' then p_scope_id end,
    case when p_kind = 'circle' then p_scope_id end,
    'account',
    v_recipient,
    right(v_norm, 4),
    v_actor
  )
  returning id into v_id;

  perform pool_private.increment_rate_limit(v_actor, 'invitation_create');
  return query select 'created'::text, v_id;
end $$;

-- Drop and recreate preview/list/accept wrappers whose signatures or return columns expand.
drop function public.invitation_preview(text, text);
drop function pool_private.invitation_preview(text, text);

create function pool_private.invitation_preview(p_kind text default null, p_token text default null)
returns table(kind text, scope_name text, inviter_name text, expires_at timestamptz)
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_inv public.invitations;
  v_email text;
begin
  select lower(email) into v_email from auth.users where id = v_actor;
  if p_token is null or p_token !~ '^[a-f0-9]{64}$' then raise exception 'unavailable' using errcode = 'PT404'; end if;
  select * into v_inv
  from public.invitations i
  where i.token_digest = extensions.digest(p_token, 'sha256')
    and (p_kind is null or i.kind = p_kind)
    and (p_kind is not null or i.delivery_mode = 'shareable');
  if not found then raise exception 'unavailable' using errcode = 'PT404'; end if;
  if v_inv.delivery_mode = 'email' and v_inv.email <> v_email then raise exception 'unavailable' using errcode = 'PT404'; end if;
  if v_inv.delivery_mode = 'account' and v_inv.recipient_id <> v_actor then raise exception 'unavailable' using errcode = 'PT404'; end if;
  if v_inv.revoked_at is not null or v_inv.declined_at is not null or v_inv.consumed_at is not null
     or v_inv.expires_at <= clock_timestamp() or not pool_private.inviter_authorized(v_inv.id) then
    raise exception 'expired_or_used' using errcode = 'PT410';
  end if;
  return query
    select v_inv.kind, coalesce(f.name, c.name), pool_private.inviter_name_for(v_inv.created_by), v_inv.expires_at
    from (select 1) x
    left join public.families f on f.id = v_inv.family_id
    left join public.circles c on c.id = v_inv.circle_id;
end $$;

create function pool_private.invitation_preview_code(p_code text)
returns table(status text, kind text, scope_name text, inviter_name text, expires_at timestamptz)
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_norm text;
  v_attempts integer;
  v_inv public.invitations;
begin
  v_norm := pool_private.normalize_invitation_code(p_code);
  if v_norm is null then raise exception 'validation' using errcode = 'PT400'; end if;
  v_attempts := pool_private.touch_rate_limit(v_actor, 'shareable_redeem', interval '15 minutes');
  if v_attempts >= 10 then raise exception 'rate_limited' using errcode = 'PT429'; end if;

  select * into v_inv
  from public.invitations
  where code_digest = extensions.digest(v_norm, 'sha256')
    and delivery_mode = 'shareable';

  if not found then
    perform pool_private.increment_rate_limit(v_actor, 'shareable_redeem');
    return query select 'unavailable'::text, null::text, null::text, null::text, null::timestamptz;
    return;
  end if;

  if v_inv.revoked_at is not null or v_inv.declined_at is not null or v_inv.consumed_at is not null
     or v_inv.expires_at <= clock_timestamp() or not pool_private.inviter_authorized(v_inv.id) then
    return query select 'expired_or_used'::text, null::text, null::text, null::text, null::timestamptz;
    return;
  end if;

  return query
    select 'ok'::text, v_inv.kind, coalesce(f.name, c.name), pool_private.inviter_name_for(v_inv.created_by), v_inv.expires_at
    from (select 1) x
    left join public.families f on f.id = v_inv.family_id
    left join public.circles c on c.id = v_inv.circle_id;
end $$;

create function pool_private.my_pending_invitations()
returns table(id uuid, kind text, scope_name text, inviter_name text, created_at timestamptz, expires_at timestamptz)
language plpgsql security definer set search_path = '' as $$
declare v_actor uuid := pool_private.require_actor();
begin
  return query
    select i.id, i.kind, coalesce(f.name, c.name), pool_private.inviter_name_for(i.created_by), i.created_at, i.expires_at
    from public.invitations i
    left join public.families f on f.id = i.family_id
    left join public.circles c on c.id = i.circle_id
    where i.delivery_mode = 'account'
      and i.recipient_id = v_actor
      and i.consumed_at is null
      and i.revoked_at is null
      and i.declined_at is null
      and i.expires_at > clock_timestamp()
      and pool_private.inviter_authorized(i.id)
    order by i.created_at desc
    limit 100;
end $$;

-- Shared transactional acceptance helper; caller passes a resolved invitation id.
create function pool_private.accept_invitation_row(
  p_inv_id uuid,
  p_actor uuid,
  p_family_id uuid,
  p_new_family_name text,
  p_display_name text
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_inv public.invitations;
  v_email text;
  v_family uuid := p_family_id;
  v_constraint text;
begin
  -- Read context without locking, then use one consistent order: receiving family,
  -- scope root, invitation. Re-read the invitation after waiting for the locks.
  select * into v_inv from public.invitations where id = p_inv_id;
  if not found then raise exception 'unavailable' using errcode = 'PT404'; end if;

  if v_inv.kind = 'circle' then
    if (p_family_id is null) = (p_new_family_name is null) then raise exception 'validation' using errcode = 'PT400'; end if;
    if p_family_id is not null then
      perform 1 from public.families where id = v_family for update;
      if not pool_private.owns_family(v_family) then raise exception 'not_found' using errcode = 'PT404'; end if;
    end if;
  elsif v_inv.kind = 'guardian' then
    if p_family_id is not null or p_new_family_name is not null then raise exception 'validation' using errcode = 'PT400'; end if;
    v_family := v_inv.family_id;
  else
    raise exception 'validation' using errcode = 'PT400';
  end if;

  perform pool_private.lock_scope(v_inv.kind, coalesce(v_inv.family_id, v_inv.circle_id));
  select * into v_inv from public.invitations where id = p_inv_id for update;

  -- Prevent an email/account change racing acceptance; use current, confirmed Auth data.
  select lower(email) into v_email
  from auth.users
  where id = p_actor and email_confirmed_at is not null and not is_anonymous
    and deleted_at is null and (banned_until is null or banned_until <= now())
  for share;

  if v_email is null then raise exception 'unavailable' using errcode = 'PT404'; end if;
  if v_inv.delivery_mode = 'email' and v_inv.email <> v_email then raise exception 'unavailable' using errcode = 'PT404'; end if;
  if v_inv.delivery_mode = 'account' and v_inv.recipient_id <> p_actor then raise exception 'unavailable' using errcode = 'PT404'; end if;

  if v_inv.revoked_at is not null or v_inv.declined_at is not null or v_inv.consumed_at is not null
     or v_inv.expires_at <= clock_timestamp() or not pool_private.inviter_authorized(v_inv.id) then
    raise exception 'expired_or_used' using errcode = 'PT410';
  end if;

  if p_display_name is null or length(btrim(p_display_name)) not between 1 and 80 then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  if v_inv.kind = 'guardian' then
    insert into public.profiles(id, display_name) values (p_actor, btrim(p_display_name)) on conflict(id) do nothing;
    if exists(select 1 from public.family_members where family_id = v_family and user_id = p_actor and removed_at is null) then
      raise exception 'already_member' using errcode = 'PT409';
    end if;
    begin
      insert into public.family_members(family_id, user_id, role) values (v_family, p_actor, 'guardian')
        on conflict(family_id, user_id) do update set role = 'guardian', joined_at = now(), removed_at = null;
    exception when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'family_members_one_active_per_user' then
        raise exception 'active_family_exists' using errcode = 'PT409';
      end if;
      raise;
    end;
  else
    if v_family is null then v_family := pool_private.create_family(p_new_family_name, p_display_name); end if;
    if exists(select 1 from public.circle_families where circle_id = v_inv.circle_id and family_id = v_family and removed_at is null) then
      raise exception 'already_member' using errcode = 'PT409';
    end if;
    insert into public.circle_families(circle_id, family_id) values (v_inv.circle_id, v_family)
      on conflict(circle_id, family_id) do update set joined_at = now(), removed_at = null;
  end if;

  update public.invitations
  set consumed_at = clock_timestamp(), consumed_by = p_actor, accepted_family_id = v_family
  where id = v_inv.id;

  return v_family;
end $$;

drop function public.accept_invitation(text, text, uuid, text, text);
drop function pool_private.accept_invitation(text, text, uuid, text, text);

create function pool_private.accept_invitation(
  p_kind text default null,
  p_token text default null,
  p_family_id uuid default null,
  p_new_family_name text default null,
  p_display_name text default null
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_inv public.invitations;
begin
  if p_token is null or p_token !~ '^[a-f0-9]{64}$' then raise exception 'unavailable' using errcode = 'PT404'; end if;
  select * into v_inv
  from public.invitations i
  where i.token_digest = extensions.digest(p_token, 'sha256')
    and (p_kind is null or i.kind = p_kind)
    and (p_kind is not null or i.delivery_mode = 'shareable');
  if not found then raise exception 'unavailable' using errcode = 'PT404'; end if;
  return pool_private.accept_invitation_row(v_inv.id, v_actor, p_family_id, p_new_family_name, p_display_name);
end $$;

create function pool_private.accept_invitation_code(
  p_code text,
  p_family_id uuid default null,
  p_new_family_name text default null,
  p_display_name text default null
) returns table(status text, family_id uuid)
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_norm text;
  v_attempts integer;
  v_inv public.invitations;
begin
  v_norm := pool_private.normalize_invitation_code(p_code);
  if v_norm is null then raise exception 'validation' using errcode = 'PT400'; end if;
  v_attempts := pool_private.touch_rate_limit(v_actor, 'shareable_redeem', interval '15 minutes');
  if v_attempts >= 10 then raise exception 'rate_limited' using errcode = 'PT429'; end if;

  select * into v_inv
  from public.invitations
  where code_digest = extensions.digest(v_norm, 'sha256')
    and delivery_mode = 'shareable';

  if not found then
    perform pool_private.increment_rate_limit(v_actor, 'shareable_redeem');
    return query select 'unavailable'::text, null::uuid;
    return;
  end if;

  return query select 'accepted'::text, pool_private.accept_invitation_row(v_inv.id, v_actor, p_family_id, p_new_family_name, p_display_name);
end $$;

create function pool_private.accept_account_invitation(
  p_id uuid,
  p_family_id uuid default null,
  p_new_family_name text default null,
  p_display_name text default null
) returns uuid
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_inv public.invitations;
begin
  select * into v_inv
  from public.invitations
  where id = p_id
    and delivery_mode = 'account'
    and recipient_id = v_actor;
  if not found then raise exception 'unavailable' using errcode = 'PT404'; end if;
  return pool_private.accept_invitation_row(v_inv.id, v_actor, p_family_id, p_new_family_name, p_display_name);
end $$;

create function pool_private.decline_invitation(p_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_actor uuid := pool_private.require_actor();
begin
  update public.invitations
  set declined_at = coalesce(declined_at, clock_timestamp())
  where id = p_id
    and delivery_mode = 'account'
    and recipient_id = v_actor
    and consumed_at is null
    and revoked_at is null;
  if not found then raise exception 'not_found' using errcode = 'PT404'; end if;
end $$;

create or replace function pool_private.remove_family_member(p_family_id uuid, p_user_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_actor uuid := pool_private.require_actor(); v_role text;
begin
  perform 1 from public.families where id = p_family_id for update;
  if not pool_private.member_of(p_family_id) or (v_actor <> p_user_id and not pool_private.owns_family(p_family_id)) then raise exception 'not_found' using errcode = 'PT404'; end if;
  select role into v_role from public.family_members where family_id = p_family_id and user_id = p_user_id and removed_at is null;
  if not found then raise exception 'not_found' using errcode = 'PT404'; end if;
  if v_role = 'owner' and (select count(*) from public.family_members where family_id = p_family_id and role = 'owner' and removed_at is null) <= 1 then
    raise exception 'last_owner' using errcode = 'PT409'; end if;
  if exists(select 1 from public.circles where coordinator_family_id = p_family_id and coordinator_id = p_user_id) then raise exception 'coordinator_required' using errcode = 'PT409'; end if;
  update public.family_members set removed_at = clock_timestamp() where family_id = p_family_id and user_id = p_user_id;
  update public.invitations set revoked_at = coalesce(revoked_at, clock_timestamp()) where family_id = p_family_id and consumed_at is null
    and (created_by = p_user_id or recipient_id = p_user_id or email = (select lower(email) from auth.users where id = p_user_id));
end $$;

create or replace function pool_private.remove_circle_family(p_circle_id uuid, p_family_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  perform pool_private.require_actor();
  -- Family first matches acceptance/create-circle and serializes owner authority.
  perform 1 from public.families where id = p_family_id for update;
  perform pool_private.lock_scope('circle', p_circle_id);
  if not pool_private.coordinates(p_circle_id) and not (pool_private.owns_family(p_family_id) and pool_private.in_circle(p_circle_id)) then raise exception 'not_found' using errcode = 'PT404'; end if;
  if exists(select 1 from public.circles where id = p_circle_id and coordinator_family_id = p_family_id) then raise exception 'coordinator_required' using errcode = 'PT409'; end if;
  update public.circle_families set removed_at = clock_timestamp() where circle_id = p_circle_id and family_id = p_family_id and removed_at is null;
  if not found then raise exception 'not_found' using errcode = 'PT404'; end if;
  update public.invitations i set revoked_at = coalesce(i.revoked_at, clock_timestamp()) where i.circle_id = p_circle_id and i.consumed_at is null
    and (
      i.email in (select lower(u.email) from auth.users u join public.family_members fm on fm.user_id = u.id
        where fm.family_id = p_family_id and fm.role = 'owner' and fm.removed_at is null)
      or i.recipient_id in (select fm.user_id from public.family_members fm
        where fm.family_id = p_family_id and fm.role = 'owner' and fm.removed_at is null)
    );
end $$;

drop function public.list_invitations(text, uuid);
drop function pool_private.list_invitations(text, uuid);

create function pool_private.list_invitations(p_kind text, p_scope_id uuid)
returns table(
  id uuid,
  email text,
  delivery_mode text,
  recipient_code_last4 text,
  created_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz,
  consumed_at timestamptz,
  declined_at timestamptz
)
language plpgsql security definer set search_path = '' as $$
begin
  perform pool_private.require_actor();
  if not pool_private.administers(p_kind, p_scope_id) then raise exception 'not_found' using errcode = 'PT404'; end if;
  return query
    select i.id, i.email, i.delivery_mode, i.recipient_code_last4, i.created_at, i.expires_at, i.revoked_at, i.consumed_at, i.declined_at
    from public.invitations i
    where i.kind = p_kind and coalesce(i.family_id, i.circle_id) = p_scope_id
    order by i.created_at desc
    limit 100;
end $$;

-- Public invoker RPC wrappers.
create function public.my_personal_code() returns text
language sql security invoker set search_path = '' as $$ select pool_private.my_personal_code() $$;

create function public.rotate_personal_code() returns text
language sql security invoker set search_path = '' as $$ select pool_private.rotate_personal_code() $$;

create function public.create_shareable_invitation(p_kind text, p_scope_id uuid)
returns table(invitation_id uuid, token text, code text, expires_at timestamptz)
language sql security invoker set search_path = '' as $$ select * from pool_private.create_shareable_invitation(p_kind, p_scope_id) $$;

create function public.create_personal_code_invitation(p_kind text, p_scope_id uuid, p_personal_code text)
returns table(status text, invitation_id uuid)
language sql security invoker set search_path = '' as $$ select * from pool_private.create_personal_code_invitation(p_kind, p_scope_id, p_personal_code) $$;

create function public.invitation_preview(p_kind text default null, p_token text default null)
returns table(kind text, scope_name text, inviter_name text, expires_at timestamptz)
language sql security invoker set search_path = '' as $$ select * from pool_private.invitation_preview(p_kind, p_token) $$;

create function public.invitation_preview_code(p_code text)
returns table(status text, kind text, scope_name text, inviter_name text, expires_at timestamptz)
language sql security invoker set search_path = '' as $$ select * from pool_private.invitation_preview_code(p_code) $$;

create function public.my_pending_invitations()
returns table(id uuid, kind text, scope_name text, inviter_name text, created_at timestamptz, expires_at timestamptz)
language sql security invoker set search_path = '' as $$ select * from pool_private.my_pending_invitations() $$;

create function public.accept_invitation(
  p_kind text default null,
  p_token text default null,
  p_family_id uuid default null,
  p_new_family_name text default null,
  p_display_name text default null
) returns uuid
language sql security invoker set search_path = '' as $$ select pool_private.accept_invitation(p_kind, p_token, p_family_id, p_new_family_name, p_display_name) $$;

create function public.accept_invitation_code(
  p_code text,
  p_family_id uuid default null,
  p_new_family_name text default null,
  p_display_name text default null
) returns table(status text, family_id uuid)
language sql security invoker set search_path = '' as $$ select * from pool_private.accept_invitation_code(p_code, p_family_id, p_new_family_name, p_display_name) $$;

create function public.accept_account_invitation(
  p_id uuid,
  p_family_id uuid default null,
  p_new_family_name text default null,
  p_display_name text default null
) returns uuid
language sql security invoker set search_path = '' as $$ select pool_private.accept_account_invitation(p_id, p_family_id, p_new_family_name, p_display_name) $$;

create function public.decline_invitation(p_id uuid) returns void
language sql security invoker set search_path = '' as $$ select pool_private.decline_invitation(p_id) $$;

create function public.list_invitations(p_kind text, p_scope_id uuid)
returns table(
  id uuid,
  email text,
  delivery_mode text,
  recipient_code_last4 text,
  created_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz,
  consumed_at timestamptz,
  declined_at timestamptz
)
language sql security invoker set search_path = '' as $$ select * from pool_private.list_invitations(p_kind, p_scope_id) $$;

-- Explicit execution grants: no anonymous or public execution.
revoke all on function
  pool_private.random_code_chars(integer),
  pool_private.format_code(text, text),
  pool_private.normalize_invitation_code(text),
  pool_private.normalize_personal_code(text),
  pool_private.touch_rate_limit(uuid, text, interval),
  pool_private.increment_rate_limit(uuid, text),
  pool_private.check_scope_pending_limit(text, uuid),
  pool_private.inviter_name_for(uuid),
  pool_private.my_personal_code(),
  pool_private.rotate_personal_code(),
  pool_private.create_shareable_invitation(text, uuid),
  pool_private.create_personal_code_invitation(text, uuid, text),
  pool_private.invitation_preview(text, text),
  pool_private.invitation_preview_code(text),
  pool_private.my_pending_invitations(),
  pool_private.accept_invitation_row(uuid, uuid, uuid, text, text),
  pool_private.accept_invitation(text, text, uuid, text, text),
  pool_private.accept_invitation_code(text, uuid, text, text),
  pool_private.accept_account_invitation(uuid, uuid, text, text),
  pool_private.decline_invitation(uuid),
  pool_private.list_invitations(text, uuid)
from public, anon, authenticated;

grant execute on function
  pool_private.my_personal_code(),
  pool_private.rotate_personal_code(),
  pool_private.create_shareable_invitation(text, uuid),
  pool_private.create_personal_code_invitation(text, uuid, text),
  pool_private.invitation_preview(text, text),
  pool_private.invitation_preview_code(text),
  pool_private.my_pending_invitations(),
  pool_private.accept_invitation(text, text, uuid, text, text),
  pool_private.accept_invitation_code(text, uuid, text, text),
  pool_private.accept_account_invitation(uuid, uuid, text, text),
  pool_private.decline_invitation(uuid),
  pool_private.list_invitations(text, uuid)
to authenticated;

revoke all on function
  public.my_personal_code(),
  public.rotate_personal_code(),
  public.create_shareable_invitation(text, uuid),
  public.create_personal_code_invitation(text, uuid, text),
  public.invitation_preview(text, text),
  public.invitation_preview_code(text),
  public.my_pending_invitations(),
  public.accept_invitation(text, text, uuid, text, text),
  public.accept_invitation_code(text, uuid, text, text),
  public.accept_account_invitation(uuid, uuid, text, text),
  public.decline_invitation(uuid),
  public.list_invitations(text, uuid)
from public, anon, authenticated;

grant execute on function
  public.my_personal_code(),
  public.rotate_personal_code(),
  public.create_shareable_invitation(text, uuid),
  public.create_personal_code_invitation(text, uuid, text),
  public.invitation_preview(text, text),
  public.invitation_preview_code(text),
  public.my_pending_invitations(),
  public.accept_invitation(text, text, uuid, text, text),
  public.accept_invitation_code(text, uuid, text, text),
  public.accept_account_invitation(uuid, uuid, text, text),
  public.decline_invitation(uuid),
  public.list_invitations(text, uuid)
to authenticated;
