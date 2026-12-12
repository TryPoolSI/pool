create table public.ride_planning_preferences (
  user_id uuid primary key references auth.users(id) on delete cascade,
  return_buffer_minutes integer not null default 60
    check (return_buffer_minutes in (30, 60, 90, 120)),
  preselect_original_families boolean not null default true
);

alter table public.ride_planning_preferences enable row level security;
revoke all on public.ride_planning_preferences from public, anon, authenticated;
grant select on public.ride_planning_preferences to authenticated;

create policy ride_planning_preferences_read on public.ride_planning_preferences
  for select to authenticated
  using (user_id = (select pool_private.actor()));

create function pool_private.save_ride_planning_preferences(
  p_return_buffer_minutes integer,
  p_preselect_original_families boolean
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_actor uuid := pool_private.require_actor();
begin
  if p_return_buffer_minutes is null or p_return_buffer_minutes not in (30, 60, 90, 120)
    or p_preselect_original_families is null then
    raise exception 'validation' using errcode = 'PT400';
  end if;

  insert into public.ride_planning_preferences (
    user_id, return_buffer_minutes, preselect_original_families
  ) values (v_actor, p_return_buffer_minutes, p_preselect_original_families)
  on conflict (user_id) do update
    set return_buffer_minutes = excluded.return_buffer_minutes,
        preselect_original_families = excluded.preselect_original_families;
end $$;

create function public.save_ride_planning_preferences(
  p_return_buffer_minutes integer,
  p_preselect_original_families boolean
) returns void
language sql security invoker set search_path = '' as $$
  select pool_private.save_ride_planning_preferences(
    p_return_buffer_minutes, p_preselect_original_families
  )
$$;

revoke all on function
  pool_private.save_ride_planning_preferences(integer, boolean),
  public.save_ride_planning_preferences(integer, boolean)
from public, anon, authenticated;

grant execute on function
  pool_private.save_ride_planning_preferences(integer, boolean),
  public.save_ride_planning_preferences(integer, boolean)
to authenticated;
