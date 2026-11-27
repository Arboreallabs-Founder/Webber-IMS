-- ============================================================
-- 0122 — MPN is required at inward, unless the user may skip it (A6).
--
--   * profiles.can_inward_without_mpn: set per user on the Users screen,
--     for fixed components whose MPN varies. Off for everyone by default.
--   * A GRN line with no MPN is refused unless the person who received it
--     has that permission. Not asked for:
--       - job-work returns (the part came back from our own job worker)
--       - consumables (gloves, tape… carry no manufacturer part number)
--       - writes with no signed-in user (import scripts, maintenance)
--       - a line made by approving an inspection submitted with no MPN:
--         the rule is checked when the inspection is submitted (app), so a
--         report raised before this change can still be approved.
--   * Part code stays mandatory as before. Stock without an MPN shows as
--     "MPN: unspecified" (lot page, inventory filter, MPN-wise export).
-- ============================================================

alter table public.profiles add column if not exists can_inward_without_mpn boolean not null default false;

create or replace function public.grn_line_requires_mpn()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_actor uuid := coalesce(new.created_by, auth.uid());
begin
  if new.mpn_id is not null or new.jw_line_id is not null or v_actor is null then
    return new;
  end if;
  if coalesce((select is_consumable from public.components where id = new.component_id), false) then
    return new;
  end if;
  if coalesce((select can_inward_without_mpn from public.profiles where id = v_actor), false) then
    return new;
  end if;
  -- Approving an inspection that was submitted without an MPN.
  if exists (
    select 1 from public.irns
     where grn_id = new.grn_id and component_id = new.component_id
       and status = 'pending_approval' and mpn_id is null and qty = new.qty_received
  ) then
    return new;
  end if;
  raise exception 'Pick the MPN (Manufacturer Part No.) received — inwarding without one needs the "Inward without MPN" permission.'
    using errcode = 'check_violation';
end $$;
drop trigger if exists trg_grn_line_requires_mpn on public.grn_lines;
create trigger trg_grn_line_requires_mpn before insert on public.grn_lines
  for each row execute function public.grn_line_requires_mpn();

-- Stock held with no MPN, per component — for the inventory "MPN: unspecified"
-- filter. A lot's stock not covered by its MPN breakdown counts here.
create or replace view public.v_component_mpn_unspecified
with (security_invoker = true) as
select l.component_id,
       sum(greatest(l.qty_on_hand - coalesce(m.qty, 0), 0)) as unspecified_qty
  from public.inventory_lots l
  left join (select lot_id, sum(qty) as qty from public.inventory_lot_mpns group by lot_id) m on m.lot_id = l.id
 where l.qty_on_hand > 0
 group by l.component_id
having sum(greatest(l.qty_on_hand - coalesce(m.qty, 0), 0)) > 0;
grant select on public.v_component_mpn_unspecified to authenticated;

-- The Users screen reads the new flag through admin_list_users (0106).
drop function if exists public.admin_list_users();
create function public.admin_list_users()
 returns table(id uuid, email text, full_name text, role public.role, is_factory_admin boolean, is_active boolean,
               created_at timestamptz, can_inward_without_mpn boolean)
 language sql
 stable security definer
 set search_path to 'public', 'auth'
as $function$
  select p.id, u.email::text, p.full_name, p.role, p.is_factory_admin, p.is_active, p.created_at, p.can_inward_without_mpn
  from public.profiles p
  join auth.users u on u.id = p.id
  where public.auth_role() = 'admin' and not public.auth_is_factory_admin()
  order by p.created_at;
$function$;
revoke execute on function public.admin_list_users() from public, anon;
grant execute on function public.admin_list_users() to authenticated;
