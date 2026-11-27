-- ============================================================
-- 0121 — MPN in requisitions, and consuming a chosen MPN (feature A2).
--
--   * A requisition line can ask for one MPN of its part code (blank = any).
--   * consume_from_lot takes an optional MPN. With one, only that MPN comes
--     off the box (the per-MPN breakdown is bookkeeping for a mixed box, so
--     "these 3 are MPN-B" is the user's call at the scan). When the line(s)
--     for that part on the requisition all name an MPN, the scan must use one
--     of them; a single one is applied automatically.
--   * If the project's reserved slice holds a different MPN, the chosen MPN
--     comes out of the box's open stock instead, and the auto-release that
--     already runs after every consumption hands back whatever reservation
--     the project no longer needs — in effect swapping the MPNs.
-- ============================================================

-- ---- 1. requisition_lines.mpn_id ----
alter table public.requisition_lines add column if not exists mpn_id uuid references public.component_mpns(id);
create index if not exists idx_requisition_lines_mpn on public.requisition_lines(mpn_id);
-- Same rule as PO lines (0119): the MPN must belong to the line's component.
drop trigger if exists trg_requisition_line_mpn_belongs on public.requisition_lines;
create trigger trg_requisition_line_mpn_belongs before insert or update of mpn_id, component_id on public.requisition_lines
  for each row execute function public.po_line_mpn_belongs();

-- ---- 2. _move_mpn: a consumption can be limited to one MPN ----
-- consume_from_lot sets webber.consume_mpn for the duration of its issues.
-- Only "use up" moves (p_to null) honour it; transfers move whatever is there.
create or replace function public._move_mpn(
  p_from uuid, p_to uuid, p_qty numeric, p_user uuid, p_movement uuid default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  r      record;
  v_left numeric := p_qty;
  v_take numeric;
  v_only text := case when p_to is null then nullif(current_setting('webber.consume_mpn', true), '') end;
begin
  if p_from is null or p_qty is null or p_qty <= 0 then return; end if;
  for r in
    select id, mpn_id, qty from public.inventory_lot_mpns
     where lot_id = p_from and qty > 0
       and (v_only is null or mpn_id::text = v_only)
     order by created_at desc, id
     for update
  loop
    exit when v_left <= 0;
    v_take := least(v_left, r.qty);
    update public.inventory_lot_mpns set qty = qty - v_take where id = r.id;
    if p_to is not null then
      insert into public.inventory_lot_mpns(lot_id, mpn_id, qty, created_by)
      values (p_to, r.mpn_id, v_take, p_user)
      on conflict (lot_id, mpn_id) do update set qty = public.inventory_lot_mpns.qty + excluded.qty;
    end if;
    if p_movement is not null then
      insert into public.stock_movement_mpns(movement_id, mpn_id, qty)
      values (p_movement, r.mpn_id, v_take)
      on conflict (movement_id, mpn_id) do update set qty = public.stock_movement_mpns.qty + excluded.qty;
    end if;
    v_left := v_left - v_take;
  end loop;
end $$;
revoke all on function public._move_mpn(uuid, uuid, numeric, uuid, uuid) from public, anon, authenticated;

-- ---- 3. consume_from_lot(…, p_mpn_id) ----
-- 0098's body (with the 0100/0115 role list), plus the MPN rules above.
drop function if exists public.consume_from_lot(uuid, uuid, numeric, uuid, text);
create function public.consume_from_lot(
  p_lot_id uuid, p_project_id uuid, p_qty numeric,
  p_requisition_id uuid default null, p_note text default null, p_mpn_id uuid default null
) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  v_role     public.role;
  v_uid      uuid := auth.uid();
  v_scan     public.inventory_lots;
  v_root     public.inventory_lots;
  v_ids      uuid[];
  v_id       uuid;
  v_avail    numeric;
  v_left     numeric;
  v_qty      numeric;
  v_take     numeric;
  v_ref      text;
  v_released numeric := 0;
  v_mpn      uuid := p_mpn_id;
  v_mpn_txt  text;
  v_req_mpns uuid[];
  v_req_any  boolean;
begin
  v_role := public.auth_role();
  if v_role is null or v_role not in ('admin', 'team_lead', 'team_member', 'floor', 'inventory_admin') then
    return jsonb_build_object('error', 'Not authorized.');
  end if;
  if p_project_id is null then
    if v_role <> 'admin' then
      return jsonb_build_object('error', 'Only Admin can consume stock without a project.');
    end if;
    if coalesce(trim(p_note), '') = '' then
      return jsonb_build_object('error', 'Enter a reason (e.g. R&D, sample) for stock consumption.');
    end if;
  end if;
  if p_qty is null or p_qty <= 0 then
    return jsonb_build_object('error', 'Enter a quantity to consume.');
  end if;

  select * into v_scan from public.inventory_lots where id = p_lot_id;
  if not found then return jsonb_build_object('error', 'Lot not found.'); end if;
  if v_scan.jw_stage = 'raw' then
    return jsonb_build_object('error', 'This is a raw job-work lot — send it for job work and receive the completed part before consuming.');
  end if;

  -- The requisition's MPN for this part, when every line for it names one.
  if p_requisition_id is not null then
    select array_agg(distinct mpn_id) filter (where mpn_id is not null), bool_or(mpn_id is null)
      into v_req_mpns, v_req_any
      from public.requisition_lines
     where requisition_id = p_requisition_id and component_id = v_scan.component_id;
    if v_req_mpns is not null and not coalesce(v_req_any, true) then
      if v_mpn is null and array_length(v_req_mpns, 1) = 1 then
        v_mpn := v_req_mpns[1];
      elsif v_mpn is null or not (v_mpn = any(v_req_mpns)) then
        return jsonb_build_object('error', format('This requisition asks for MPN %s for this part — pick that MPN.',
          (select string_agg(mpn, ' or ') from public.component_mpns where id = any(v_req_mpns))));
      end if;
    end if;
  end if;
  if v_mpn is not null then
    select mpn into v_mpn_txt from public.component_mpns where id = v_mpn and component_id = v_scan.component_id;
    if not found then return jsonb_build_object('error', 'That MPN does not belong to this part.'); end if;
  end if;

  select * into v_root from public.inventory_lots
   where id = coalesce(v_scan.source_lot_id, v_scan.id);

  perform 1 from public.inventory_lots
   where id = v_root.id or source_lot_id = v_root.id
   for update;

  select array_agg(id order by grp, (id <> v_root.id), created_at, id) into v_ids
  from (
    select id, created_at,
           case when project_id = p_project_id and status in ('issued', 'open') then 0
                when project_id is null and status = 'open' then 1 end as grp
      from public.inventory_lots
     where (id = v_root.id or source_lot_id = v_root.id)
       and qty_on_hand > 0
       and jw_stage is distinct from 'raw'
  ) f
  where grp is not null;

  -- With an MPN, a lot can give at most what it holds of that MPN.
  select coalesce(sum(case when v_mpn is null then l.qty_on_hand
                           else least(l.qty_on_hand, coalesce(m.qty, 0)) end), 0)
    into v_avail
    from public.inventory_lots l
    left join public.inventory_lot_mpns m on m.lot_id = l.id and m.mpn_id = v_mpn
   where l.id = any(coalesce(v_ids, '{}'));

  if v_avail <= 0 then
    if v_root.project_id is not null and v_root.project_id is distinct from p_project_id and v_root.qty_on_hand > 0 then
      return jsonb_build_object('error', 'This lot is reserved for another project and cannot be consumed here.');
    end if;
    if v_mpn is not null then
      return jsonb_build_object('error', format('No MPN %s left in this box for this project.', v_mpn_txt));
    end if;
    return jsonb_build_object('error', 'Nothing left on hand in this lot.');
  end if;
  if p_qty > v_avail then
    return jsonb_build_object('error', 'Only ' || trim_scale(v_avail) || ' available in this lot'
      || case when v_mpn is not null then ' as MPN ' || v_mpn_txt else '' end || '.');
  end if;

  v_ref := case when p_requisition_id is not null then 'requisition'
                when p_project_id is not null then 'scan'
                else 'scan-stock' end;
  v_left := p_qty;

  perform set_config('webber.consume_mpn', coalesce(v_mpn::text, ''), true);
  foreach v_id in array v_ids loop
    exit when v_left <= 0;
    select l.qty_on_hand, case when v_mpn is null then l.qty_on_hand
                               else least(l.qty_on_hand, coalesce(m.qty, 0)) end
      into v_qty, v_take
      from public.inventory_lots l
      left join public.inventory_lot_mpns m on m.lot_id = l.id and m.mpn_id = v_mpn
     where l.id = v_id;
    v_take := least(v_take, v_left);
    continue when v_take <= 0;
    insert into public.stock_movements(
      lot_id, component_id, movement_type, qty, project_id,
      reference_type, reference_id, note, performed_by, created_by)
    values (v_id, v_scan.component_id, 'issue', -v_take, p_project_id,
            v_ref, p_requisition_id, nullif(trim(p_note), ''), v_uid, v_uid);
    v_left := v_left - v_take;
  end loop;
  perform set_config('webber.consume_mpn', '', true);

  if p_project_id is not null then
    v_released := public._auto_release(p_project_id, v_scan.component_id, v_uid);
  end if;

  return jsonb_build_object('ok', true, 'released', v_released, 'mpn', v_mpn_txt);
end $$;
revoke all on function public.consume_from_lot(uuid, uuid, numeric, uuid, text, uuid) from public, anon;
grant execute on function public.consume_from_lot(uuid, uuid, numeric, uuid, text, uuid) to authenticated;
