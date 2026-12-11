-- Restricted self-only private account details alongside canonical profiles.display_name.
create table public.account_details (
  id uuid primary key references public.profiles(id),
  phone text check (phone is null or (phone = btrim(phone) and length(phone) between 1 and 40)),
  home_address text check (home_address is null or (home_address = btrim(home_address) and length(home_address) between 1 and 500))
);

alter table public.account_details enable row level security;
revoke all on public.account_details from public, anon, authenticated;
grant select on public.account_details to authenticated;

create policy account_details_read on public.account_details
  for select to authenticated
  using (id = (select pool_private.actor()));

create function pool_private.save_account_details(
  p_display_name text,
  p_phone text default null,
  p_home_address text default null
) returns table(display_name text, phone text, home_address text)
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
  v_display_name text := btrim(p_display_name);
  v_phone text := nullif(btrim(p_phone), '');
  v_home_address text := nullif(btrim(p_home_address), '');
begin
  if v_display_name is null or length(v_display_name) not between 1 and 80 then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  if v_phone is not null and length(v_phone) > 40 then
    raise exception 'validation' using errcode = 'PT400';
  end if;
  if v_home_address is not null and length(v_home_address) > 500 then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  -- Upserting profiles first serializes concurrent saves for the same actor
  -- and keeps display_name + private details atomic.
  insert into public.profiles (id, display_name)
  values (v_actor, v_display_name)
  on conflict (id) do update
    set display_name = excluded.display_name;

  insert into public.account_details (id, phone, home_address)
  values (v_actor, v_phone, v_home_address)
  on conflict (id) do update
    set phone = excluded.phone,
        home_address = excluded.home_address;

  return query select v_display_name, v_phone, v_home_address;
end $$;

create function public.save_account_details(
  p_display_name text,
  p_phone text default null,
  p_home_address text default null
) returns table(display_name text, phone text, home_address text)
language sql security invoker set search_path = '' as $$
  select * from pool_private.save_account_details(p_display_name, p_phone, p_home_address)
$$;

revoke all on function
  pool_private.save_account_details(text, text, text),
  public.save_account_details(text, text, text)
from public, anon, authenticated;

grant execute on function
  pool_private.save_account_details(text, text, text),
  public.save_account_details(text, text, text)
to authenticated;

-- RLS on public.account_details evaluates (select pool_private.actor()) as authenticated.
revoke all on function pool_private.actor() from public, anon;
grant execute on function pool_private.actor() to authenticated;

create or replace function pool_private.save_vehicle(p_id uuid,p_label text,p_passenger_seats integer,p_version integer,p_retire boolean) returns uuid language plpgsql security definer set search_path = '' as $$
declare v_actor uuid:=pool_private.require_actor(); v_vehicle public.vehicles;
begin
  -- Account details can create a profile before family onboarding.
  if not exists(select 1 from public.family_members where user_id=v_actor) then raise exception 'unavailable' using errcode='PT404'; end if;
  if p_id is null or p_label is null or length(btrim(p_label)) not between 1 and 80 or p_passenger_seats is null or p_passenger_seats not between 1 and 50 or p_version is null or p_retire is null then raise exception 'validation' using errcode='PT400'; end if;
  select * into v_vehicle from public.vehicles where id=p_id for update;
  if found then
    if v_vehicle.driver_id<>v_actor then raise exception 'unavailable' using errcode='PT404'; end if;
    if p_version=0 and v_vehicle.version=1 and v_vehicle.label=btrim(p_label) and v_vehicle.passenger_seats=p_passenger_seats and not p_retire and v_vehicle.retired_at is null then return p_id; end if;
    if v_vehicle.version<>p_version then raise exception 'stale_vehicle' using errcode='PT409'; end if;
    if exists(select 1 from public.driver_proposals where vehicle_id=p_id and status='pending' and deadline>clock_timestamp())
      or exists(select 1 from public.driver_assignments where vehicle_id=p_id and released_at is null) then raise exception 'vehicle_in_use' using errcode='PT423'; end if;
    update public.vehicles set label=btrim(p_label),passenger_seats=p_passenger_seats,version=version+1,
      retired_at=case when p_retire then clock_timestamp() else null end where id=p_id;
  else
    if p_version<>0 or p_retire then raise exception 'stale_vehicle' using errcode='PT409'; end if;
    insert into public.vehicles(id,driver_id,label,passenger_seats) values(p_id,v_actor,btrim(p_label),p_passenger_seats);
  end if;
  return p_id;
end $$;
