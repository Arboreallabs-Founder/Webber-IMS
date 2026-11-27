-- ============================================================
-- 0120 — Every ledger entry records the MPN(s) it moved (feature A3).
--
-- 0116 logged MPNs only on stock going OUT (issues, stock-take shortfalls).
-- Now stock_movement_mpns also covers:
--   * receipts from a GRN line (the line's MPN)
--   * reversals of a consumption (exactly what it took)
--   * a stock-take that finds more, when the lot has a single MPN
--   * transfers into / out of a reserved slice (both sides of the move)
-- Past receipts are backfilled from their GRN line. Past transfers can't be
-- reconstructed and stay blank.
-- ============================================================

-- ---- 1. The trigger: receipts, reversals and stock-take gains log too ----
create or replace function public.stock_movements_track_mpn()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_mpn uuid;
begin
  if new.lot_id is null or new.qty = 0 then return null; end if;

  if new.qty < 0 and new.movement_type in ('issue', 'adjustment') then
    perform public._move_mpn(new.lot_id, null, -new.qty, new.created_by, new.id);

  elsif new.movement_type = 'return' and new.reference_type = 'consumption_reversal'
        and new.reference_id is not null then
    insert into public.inventory_lot_mpns(lot_id, mpn_id, qty, created_by)
    select new.lot_id, m.mpn_id, m.qty, new.created_by
      from public.stock_movement_mpns m where m.movement_id = new.reference_id
    on conflict (lot_id, mpn_id) do update set qty = public.inventory_lot_mpns.qty + excluded.qty;
    insert into public.stock_movement_mpns(movement_id, mpn_id, qty)
    select new.id, m.mpn_id, m.qty
      from public.stock_movement_mpns m where m.movement_id = new.reference_id
    on conflict (movement_id, mpn_id) do update set qty = public.stock_movement_mpns.qty + excluded.qty;

  elsif new.qty > 0 and new.movement_type = 'adjustment'
        and (select count(*) from public.inventory_lot_mpns where lot_id = new.lot_id) = 1 then
    update public.inventory_lot_mpns set qty = qty + new.qty where lot_id = new.lot_id
    returning mpn_id into v_mpn;
    insert into public.stock_movement_mpns(movement_id, mpn_id, qty) values (new.id, v_mpn, new.qty)
    on conflict (movement_id, mpn_id) do update set qty = public.stock_movement_mpns.qty + excluded.qty;

  elsif new.movement_type = 'receipt' and new.reference_type = 'grn' and new.reference_id is not null then
    -- The lot's breakdown is written by process_grn_line; this only logs it.
    select mpn_id into v_mpn from public.grn_lines where id = new.reference_id;
    if v_mpn is not null then
      insert into public.stock_movement_mpns(movement_id, mpn_id, qty) values (new.id, v_mpn, new.qty)
      on conflict (movement_id, mpn_id) do update set qty = public.stock_movement_mpns.qty + excluded.qty;
    end if;
  end if;

  return null;
end $$;
revoke all on function public.stock_movements_track_mpn() from public, anon, authenticated;

-- ---- 2. Transfers log the MPNs on both sides (0116's bodies + logging) ----
create or replace function public._make_slice(
  p_from_lot uuid, p_qty numeric, p_status public.lot_status, p_project uuid,
  p_ref_type text, p_ref_id uuid, p_user uuid
) returns uuid
language plpgsql security definer set search_path = public as $$
declare
  v_from public.inventory_lots;
  v_id   uuid;
  v_out  uuid;
  v_in   uuid;
begin
  select * into v_from from public.inventory_lots where id = p_from_lot;

  insert into public.inventory_lots(
    lot_code, component_id, grn_line_id, vendor_id, project_id, qty_on_hand, qty_initial,
    unit_cost, location, is_serialized, status, jw_stage,
    piece_length, piece_width, piece_weight, source_lot_id, created_by)
  values (
    'LOT-' || to_char(now(), 'YYMMDD') || '-' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 8),
    v_from.component_id,
    case when v_from.source_lot_id is not null then v_from.grn_line_id end,
    v_from.vendor_id, p_project, 0, p_qty,
    v_from.unit_cost, v_from.location, v_from.is_serialized, p_status, v_from.jw_stage,
    v_from.piece_length, v_from.piece_width, v_from.piece_weight,
    coalesce(v_from.source_lot_id, v_from.id), p_user)
  returning id into v_id;

  insert into public.stock_movements(
    lot_id, component_id, movement_type, qty, project_id,
    reference_type, reference_id, performed_by, created_by)
  values (v_from.id, v_from.component_id, 'transfer', -p_qty, coalesce(p_project, v_from.project_id),
     p_ref_type, p_ref_id, p_user, p_user)
  returning id into v_out;
  insert into public.stock_movements(
    lot_id, component_id, movement_type, qty, project_id,
    reference_type, reference_id, performed_by, created_by)
  values (v_id, v_from.component_id, 'transfer', p_qty, coalesce(p_project, v_from.project_id),
     p_ref_type, p_ref_id, p_user, p_user)
  returning id into v_in;

  perform public._move_mpn(v_from.id, v_id, p_qty, p_user, v_out);
  insert into public.stock_movement_mpns(movement_id, mpn_id, qty)
  select v_in, mpn_id, qty from public.stock_movement_mpns where movement_id = v_out;

  return v_id;
end $$;

create or replace function public._release_lot(p_lot uuid, p_qty numeric, p_ref text, p_user uuid)
returns void
language plpgsql security definer set search_path = public as $$
declare
  v_lot  public.inventory_lots;
  v_src  public.inventory_lots;
  v_left numeric;
  v_out  uuid;
  v_in   uuid;
begin
  select * into v_lot from public.inventory_lots where id = p_lot for update;
  if not found or v_lot.status <> 'issued' or p_qty is null or p_qty <= 0 or p_qty > v_lot.qty_on_hand then
    raise exception 'Invalid release of % from lot %', p_qty, p_lot;
  end if;

  if v_lot.source_lot_id is not null then
    select * into v_src from public.inventory_lots where id = v_lot.source_lot_id for update;

    if v_src.project_id is null and v_src.status in ('open', 'consumed') then
      insert into public.stock_movements(
        lot_id, component_id, movement_type, qty, project_id,
        reference_type, reference_id, performed_by, created_by)
      values (v_lot.id, v_lot.component_id, 'transfer', -p_qty, v_lot.project_id, p_ref, v_lot.id, p_user, p_user)
      returning id into v_out;
      insert into public.stock_movements(
        lot_id, component_id, movement_type, qty, project_id,
        reference_type, reference_id, performed_by, created_by)
      values (v_src.id, v_lot.component_id, 'transfer',  p_qty, v_lot.project_id, p_ref, v_lot.id, p_user, p_user)
      returning id into v_in;
      perform public._move_mpn(v_lot.id, v_src.id, p_qty, p_user, v_out);
      insert into public.stock_movement_mpns(movement_id, mpn_id, qty)
      select v_in, mpn_id, qty from public.stock_movement_mpns where movement_id = v_out;

      select qty_on_hand into v_left from public.inventory_lots where id = v_lot.id;
      if v_left <= 0 and not exists (
        select 1 from public.stock_movements
        where lot_id = v_lot.id and movement_type in ('receipt', 'issue', 'return', 'adjustment')
      ) then
        begin
          delete from public.stock_movements where lot_id = v_lot.id;
          delete from public.inventory_lots where id = v_lot.id;
        exception when foreign_key_violation then
          null; -- something else points at the slice; keep it, it is empty anyway
        end;
      end if;
      return;
    end if;

    if p_qty = v_lot.qty_on_hand then
      update public.inventory_lots set status = 'open', project_id = null where id = v_lot.id;
    else
      perform public._make_slice(v_lot.id, p_qty, 'open', null, p_ref, v_lot.id, p_user);
    end if;
    return;
  end if;

  if p_qty < v_lot.qty_on_hand then
    perform public._make_slice(v_lot.id, v_lot.qty_on_hand - p_qty, 'issued', v_lot.project_id, p_ref, v_lot.id, p_user);
  end if;
  update public.inventory_lots set status = 'open', project_id = null where id = v_lot.id;
end $$;

revoke all on function public._make_slice(uuid, numeric, public.lot_status, uuid, text, uuid, uuid) from public, anon, authenticated;
revoke all on function public._release_lot(uuid, numeric, text, uuid) from public, anon, authenticated;

-- ---- 3. Backfill past receipts from their GRN line ----
insert into public.stock_movement_mpns(movement_id, mpn_id, qty)
select sm.id, gl.mpn_id, sm.qty
  from public.stock_movements sm
  join public.grn_lines gl on gl.id = sm.reference_id
 where sm.movement_type = 'receipt' and sm.reference_type = 'grn'
   and gl.mpn_id is not null and sm.qty > 0
on conflict (movement_id, mpn_id) do nothing;
