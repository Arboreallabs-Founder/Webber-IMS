-- ============================================================
-- 0124 — Deleting a PO keeps an audit trail and, below Admin/Founder,
-- goes through approval (feature A8).
--
--   * A PO (with its whole revision chain) can be deleted only while no
--     goods have been received against any version of it. Anything else is
--     cancelled or revised instead.
--   * Admin / Founder delete directly, with a reason.
--   * Team Lead requests it (draft, pending signature or sent); an Admin or
--     Founder approves or rejects the request. Both sides are notified.
--   * Deleting is soft: the POs are marked deleted + cancelled (lines too),
--     and hidden from every screen, view and report by RLS. They stay in
--     the table, readable by Admin / Founder through deleted_purchase_orders().
-- ============================================================

alter table public.purchase_orders
  add column if not exists deleted_at timestamptz,
  add column if not exists deleted_by uuid references public.profiles(id),
  add column if not exists delete_reason text,
  add column if not exists delete_requested_at timestamptz,
  add column if not exists delete_requested_by uuid references public.profiles(id),
  add column if not exists delete_request_reason text;

-- Hidden everywhere once deleted (views over purchase_orders run as the caller).
drop policy if exists po_sel on public.purchase_orders;
create policy po_sel on public.purchase_orders for select to authenticated using (deleted_at is null);

-- The whole revision chain a PO belongs to.
create or replace function public._po_lineage(p_po uuid)
returns setof uuid language sql stable security definer set search_path = public as $$
  with r as (select coalesce(root_po_id, id) as root from public.purchase_orders where id = p_po)
  select po.id from public.purchase_orders po, r where po.id = r.root or po.root_po_id = r.root;
$$;
revoke all on function public._po_lineage(uuid) from public, anon, authenticated;

create or replace function public._soft_delete_po(p_po uuid, p_actor uuid, p_reason text)
returns void language plpgsql security definer set search_path = public as $$
begin
  perform set_config('yaha.po_line_approval_bypass', 'on', true);
  update public.po_lines set line_status = 'cancelled'
   where po_id in (select public._po_lineage(p_po));
  perform set_config('yaha.po_line_approval_bypass', 'off', true);
  update public.purchase_orders
     set deleted_at = now(), deleted_by = p_actor, delete_reason = p_reason, status = 'cancelled'
   where id in (select public._po_lineage(p_po));
end $$;
revoke all on function public._soft_delete_po(uuid, uuid, text) from public, anon, authenticated;

-- Delete (Admin / Founder) or request deletion (Team Lead).
create or replace function public.delete_po(p_po_id uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_actor  uuid := auth.uid();
  v_role   public.role := public.auth_role();
  v_po     public.purchase_orders;
  v_reason text := nullif(trim(coalesce(p_reason, '')), '');
begin
  select * into v_po from public.purchase_orders where id = p_po_id and deleted_at is null for update;
  if not found then return jsonb_build_object('error', 'PO not found.'); end if;
  if v_reason is null then return jsonb_build_object('error', 'Give a reason for deleting this PO.'); end if;
  if exists (
    select 1 from public.grn_lines gl join public.po_lines pl on pl.id = gl.po_line_id
     where pl.po_id in (select public._po_lineage(p_po_id))
  ) then
    return jsonb_build_object('error', 'Goods have already been received against this PO — cancel or revise it instead.');
  end if;

  if v_role in ('admin', 'founder') then
    perform public._soft_delete_po(p_po_id, v_actor, v_reason);
    return jsonb_build_object('ok', true, 'deleted', true);
  end if;

  if v_role = 'team_lead' then
    if v_po.status not in ('draft', 'pending_signature', 'sent') then
      return jsonb_build_object('error', 'Only a draft, unsigned or sent PO can be deleted — cancel or revise it instead.');
    end if;
    if v_po.delete_requested_at is not null then
      return jsonb_build_object('error', 'Deletion has already been requested — waiting for Admin / Founder.');
    end if;
    update public.purchase_orders
       set delete_requested_at = now(), delete_requested_by = v_actor, delete_request_reason = v_reason
     where id = p_po_id;
    insert into public.notifications(type, message, link_path, created_by, recipient_id)
    select 'po_delete_request', format('Deletion requested for PO %s: %s', v_po.po_no, v_reason),
           '/purchase-orders/' || p_po_id, v_actor, p.id
      from public.profiles p where p.role in ('admin', 'founder') and p.is_active and p.id <> v_actor;
    return jsonb_build_object('ok', true, 'requested', true);
  end if;

  return jsonb_build_object('error', 'Only Admin / Founder can delete a PO, or a Team Lead can request it.');
end $$;
revoke all on function public.delete_po(uuid, text) from public, anon;
grant execute on function public.delete_po(uuid, text) to authenticated;

create or replace function public.decide_po_delete(p_po_id uuid, p_approve boolean, p_reason text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_actor uuid := auth.uid();
  v_po    public.purchase_orders;
begin
  if public.auth_role() not in ('admin', 'founder') then
    return jsonb_build_object('error', 'Only Admin / Founder can decide a PO deletion.');
  end if;
  select * into v_po from public.purchase_orders where id = p_po_id and deleted_at is null for update;
  if not found or v_po.delete_requested_at is null then
    return jsonb_build_object('error', 'No deletion request on this PO.');
  end if;

  if p_approve then
    if exists (
      select 1 from public.grn_lines gl join public.po_lines pl on pl.id = gl.po_line_id
       where pl.po_id in (select public._po_lineage(p_po_id))
    ) then
      return jsonb_build_object('error', 'Goods have been received against this PO since the request — it can no longer be deleted.');
    end if;
    perform public._soft_delete_po(p_po_id, v_actor, v_po.delete_request_reason);
  else
    update public.purchase_orders
       set delete_requested_at = null, delete_requested_by = null, delete_request_reason = null
     where id = p_po_id;
  end if;

  if v_po.delete_requested_by is not null and v_po.delete_requested_by <> v_actor then
    insert into public.notifications(type, message, link_path, created_by, recipient_id)
    values ('po_delete_request',
            case when p_approve then format('PO %s was deleted as you requested.', v_po.po_no)
                 else format('Deletion of PO %s was not approved%s', v_po.po_no,
                             coalesce(': ' || nullif(trim(p_reason), ''), '.')) end,
            case when p_approve then '/purchase-orders' else '/purchase-orders/' || p_po_id end,
            v_actor, v_po.delete_requested_by);
  end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.decide_po_delete(uuid, boolean, text) from public, anon;
grant execute on function public.decide_po_delete(uuid, boolean, text) to authenticated;

-- The audit view: deleted POs, for Admin / Founder only.
create or replace function public.deleted_purchase_orders()
returns table(id uuid, po_no text, vendor_name text, deleted_at timestamptz, deleted_by_name text,
              delete_reason text, requested_by_name text)
language sql stable security definer set search_path = public as $$
  select po.id, po.po_no, v.name, po.deleted_at, d.full_name, po.delete_reason, r.full_name
    from public.purchase_orders po
    left join public.vendors v on v.id = po.vendor_id
    left join public.profiles d on d.id = po.deleted_by
    left join public.profiles r on r.id = po.delete_requested_by
   where po.deleted_at is not null and public.auth_role() in ('admin', 'founder')
   order by po.deleted_at desc;
$$;
revoke all on function public.deleted_purchase_orders() from public, anon;
grant execute on function public.deleted_purchase_orders() to authenticated;
