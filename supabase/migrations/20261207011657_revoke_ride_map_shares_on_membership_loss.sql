-- Remove the lease in the same transaction as membership loss. A later
-- rejoin must not rely on transaction-start timestamps to reject old shares.
create function pool_private.revoke_ride_map_membership_shares() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  case tg_relid
    when 'public.family_members'::regclass then
      -- An adult can have only one active family.
      delete from pool_private.ride_map_shares
      where user_id = old.user_id;
    when 'public.circle_families'::regclass then
      delete from pool_private.ride_map_shares share
      using public.rides ride, public.family_members member
      where share.ride_id = ride.id and ride.circle_id = old.circle_id
        and share.user_id = member.user_id and member.family_id = old.family_id
        and member.removed_at is null;
    when 'public.ride_families'::regclass then
      -- A still-assigned driver is eligible independently of rider enrollment.
      delete from pool_private.ride_map_shares share
      using public.family_members member, public.driver_assignments assignment
      where share.ride_id = old.ride_id and share.assignment_id = assignment.id
        and share.user_id <> assignment.driver_id
        and share.user_id = member.user_id and member.family_id = old.family_id
        and member.removed_at is null;
  end case;
  return new;
end
$$;

revoke all on function pool_private.revoke_ride_map_membership_shares()
  from public, anon, authenticated;

create trigger revoke_ride_map_shares_on_family_removal
after update of removed_at on public.family_members
for each row when (old.removed_at is null and new.removed_at is not null)
execute function pool_private.revoke_ride_map_membership_shares();

create trigger revoke_ride_map_shares_on_circle_removal
after update of removed_at on public.circle_families
for each row when (old.removed_at is null and new.removed_at is not null)
execute function pool_private.revoke_ride_map_membership_shares();

create trigger revoke_ride_map_shares_on_ride_withdrawal
after update of status on public.ride_families
for each row when (old.status = 'joined' and new.status <> 'joined')
execute function pool_private.revoke_ride_map_membership_shares();
