-- ============================================================
-- 0119 — MPN on PO lines, and MPN approval at receiving (feature A1).
--
--   * A PO line can name the MPN being ordered (optional; it must be one
--     of that part code's MPNs). PO revisions carry it over.
--   * A GRN line needs MPN approval when
--       - its PO line names an MPN and a different one (or none) arrived, or
--       - the MPN was typed new at receiving (it is saved as 'pending').
--     Such a line is recorded but never becomes stock until approved, and
--     the GRN cannot be signed while it waits. Approving makes it stock (if
--     the GRN is already fully signed) and activates a new MPN. Rejecting
--     removes the line — nothing was inwarded — and tells the receiver why.
--   * Approvers: Approval Rights → "MPN" (either slot). With none set up,
--     any active Admin.
-- ============================================================

-- ---- 1. MPN status: receivers may add a new MPN, but only as pending ----
alter table public.component_mpns
  add column if not exists status text not null default 'active'
  check (status in ('active', 'pending'));

drop policy if exists component_mpns_ins_pending on public.component_mpns;
create policy component_mpns_ins_pending on public.component_mpns for insert to authenticated
  with check (
    status = 'pending'
    and public.auth_role() in ('admin', 'team_lead', 'team_member', 'inventory_admin', 'floor')
  );

-- Activating a pending MPN happens only through decide_grn_mpn below, not by
-- editing the row (inventory_admin can otherwise update component_mpns).
create or replace function public.component_mpns_guard_status()
returns trigger language plpgsql set search_path = public as $$
begin
  if old.status = 'pending' and new.status = 'active'
     and coalesce(current_setting('webber.mpn_approval', true), '') <> 'on' then
    raise exception 'A new MPN is activated by approving it on its GRN line';
  end if;
  return new;
end $$;
drop trigger if exists trg_component_mpns_guard_status on public.component_mpns;
create trigger trg_component_mpns_guard_status before update of status on public.component_mpns
  for each row execute function public.component_mpns_guard_status();

-- ---- 2. Who approves MPNs ----
alter table public.approval_rights drop constraint approval_rights_document_type_check;
alter table public.approval_rights add constraint approval_rights_document_type_check
  check (document_type in ('po', 'grn', 'job_work', 'mpn'));

create or replace function public.can_approve_mpn(p_user uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select case
    when exists (select 1 from public.approval_rights where document_type = 'mpn')
      then exists (select 1 from public.approval_rights where document_type = 'mpn' and user_id = p_user)
    else exists (select 1 from public.profiles where id = p_user and role = 'admin' and is_active)
  end;
$$;
revoke all on function public.can_approve_mpn(uuid) from public, anon;
grant execute on function public.can_approve_mpn(uuid) to authenticated;

-- ---- 3. MPN on PO lines ----
alter table public.po_lines add column if not exists mpn_id uuid references public.component_mpns(id);
create index if not exists idx_po_lines_mpn on public.po_lines(mpn_id);

create or replace function public.po_line_mpn_belongs()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.mpn_id is not null and not exists (
    select 1 from public.component_mpns where id = new.mpn_id and component_id = new.component_id
  ) then
    raise exception 'That MPN does not belong to the selected component';
  end if;
  return new;
end $$;
drop trigger if exists trg_po_line_mpn_belongs on public.po_lines;
create trigger trg_po_line_mpn_belongs before insert or update of mpn_id, component_id on public.po_lines
  for each row execute function public.po_line_mpn_belongs();

-- clone_po_revision lists po_lines columns one by one, so it would drop
-- mpn_id on every revision. Patch its three inserts; fail loudly unless each
-- pattern occurs exactly once. Matching ignores whitespace (spaces, tabs,
-- line breaks), since the live body's layout can differ from the file's.
do $$
declare
  v_def text;
  v_new text;
  v_re  text;
  v_n   int;
  r     record;
begin
  v_def := pg_get_functiondef('public.clone_po_revision(uuid, text, uuid, jsonb, uuid)'::regprocedure);
  v_new := v_def;
  for r in
    select * from (values
      -- 'update' kind: the edited line takes the patch's MPN (else keeps its own)
      ($s$(po_id, component_id, project_id, requisition_line_id, qty_ordered, rate, amount, expected_date, created_by)$s$,
       $s$(po_id, component_id, project_id, requisition_line_id, qty_ordered, rate, amount, expected_date, created_by, mpn_id)$s$),
      ($s$nullif(p_patch->>'expected_date','')::date,
        p_actor
      )
      returning id into v_new_line_id;$s$,
       $s$nullif(p_patch->>'expected_date','')::date,
        p_actor,
        case when p_patch ? 'mpn_id' then nullif(p_patch->>'mpn_id','')::uuid else v_line.mpn_id end
      )
      returning id into v_new_line_id;$s$),
      -- unchanged lines copy theirs
      ($s$approval_status, approved_by, approved_at, rejection_reason, created_by)$s$,
       $s$approval_status, approved_by, approved_at, rejection_reason, created_by, mpn_id)$s$),
      ($s$v_line.approval_status, v_line.approved_by, v_line.approved_at, v_line.rejection_reason, p_actor$s$,
       $s$v_line.approval_status, v_line.approved_by, v_line.approved_at, v_line.rejection_reason, p_actor, v_line.mpn_id$s$),
      -- 'add' kind
      ($s$(po_id, component_id, project_id, qty_ordered, rate, amount, expected_date, created_by)$s$,
       $s$(po_id, component_id, project_id, qty_ordered, rate, amount, expected_date, created_by, mpn_id)$s$),
      ($s$nullif(p_patch->>'expected_date','')::date, p_actor
    );$s$,
       $s$nullif(p_patch->>'expected_date','')::date, p_actor, nullif(p_patch->>'mpn_id','')::uuid
    );$s$)
    ) as t(old_s, new_s)
  loop
    -- Escape regex metacharacters, then let any run of whitespace match any other.
    v_re := regexp_replace(r.old_s, '([.^$|?*+()\[\]{}\\])', '\\\1', 'g');
    v_re := regexp_replace(v_re, '\s+', '\\s+', 'g');
    select count(*) into v_n from regexp_matches(v_new, v_re, 'g');
    if v_n <> 1 then
      raise exception '0119 clone_po_revision: expected exactly one of (found %): %', v_n, r.old_s;
    end if;
    v_new := regexp_replace(v_new, v_re, r.new_s);
  end loop;
  execute v_new;
end $$;

-- ---- 4. MPN check on GRN lines ----
alter table public.grn_lines
  add column if not exists mpn_check text check (mpn_check in ('pending', 'approved')),
  add column if not exists mpn_checked_by uuid references public.profiles(id),
  add column if not exists mpn_checked_at timestamptz;
create index if not exists idx_grn_lines_mpn_pending on public.grn_lines(grn_id) where mpn_check = 'pending';

-- Does receiving p_mpn against p_po_line need approval?
create or replace function public._mpn_needs_approval(p_po_line uuid, p_mpn uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select
    coalesce((select status = 'pending' from public.component_mpns where id = p_mpn), false)
    or coalesce((select pl.mpn_id is not null and pl.mpn_id is distinct from p_mpn
                   from public.po_lines pl where pl.id = p_po_line), false);
$$;
revoke all on function public._mpn_needs_approval(uuid, uuid) from public, anon, authenticated;

create or replace function public.grn_line_mpn_check()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    -- Never taken from the client: always worked out here.
    new.mpn_check := case when public._mpn_needs_approval(new.po_line_id, new.mpn_id) then 'pending' end;
    new.mpn_checked_by := null;
    new.mpn_checked_at := null;
  elsif (new.mpn_check is distinct from old.mpn_check
         or new.mpn_checked_by is distinct from old.mpn_checked_by
         or new.mpn_checked_at is distinct from old.mpn_checked_at)
        and coalesce(current_setting('webber.mpn_approval', true), '') <> 'on' then
    raise exception 'MPN approval is changed only by approving or rejecting it';
  end if;
  return new;
end $$;
drop trigger if exists trg_grn_line_mpn_check on public.grn_lines;
create trigger trg_grn_line_mpn_check before insert or update on public.grn_lines
  for each row execute function public.grn_line_mpn_check();

-- Tell the approvers a line is waiting.
create or replace function public.grn_line_mpn_notify()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  v_grn_no text;
  v_comp   text;
begin
  if new.mpn_check is distinct from 'pending' then return null; end if;
  select grn_no into v_grn_no from public.grns where id = new.grn_id;
  select component_no into v_comp from public.components where id = new.component_id;
  insert into public.notifications(type, message, link_path, created_by, recipient_id)
  select 'mpn_approval',
         format('MPN approval needed: %s on %s.', coalesce(v_comp, 'a component'), coalesce(v_grn_no, 'a GRN')),
         '/grn/' || new.grn_id, new.created_by, u.id
    from (
      select user_id as id from public.approval_rights where document_type = 'mpn'
      union
      select id from public.profiles
       where role = 'admin' and is_active
         and not exists (select 1 from public.approval_rights where document_type = 'mpn')
    ) u;
  return null;
end $$;
drop trigger if exists trg_grn_line_mpn_notify on public.grn_lines;
create trigger trg_grn_line_mpn_notify after insert on public.grn_lines
  for each row execute function public.grn_line_mpn_notify();

-- ---- 5. A line waiting on MPN approval never becomes stock ----
do $$
declare
  v_def text;
  v_new text;
  v_old_s text := $s$if not found or rec.processed_at is not null then$s$;
begin
  v_def := pg_get_functiondef('public.process_grn_line(uuid)'::regprocedure);
  if (length(v_def) - length(replace(v_def, v_old_s, ''))) / length(v_old_s) <> 1 then
    raise exception '0119 process_grn_line: expected exactly one processed_at guard';
  end if;
  v_new := replace(v_def, v_old_s,
    $s$if not found or rec.processed_at is not null or rec.mpn_check is not distinct from 'pending' then$s$);
  execute v_new;
end $$;

-- ---- 6. A GRN can't be signed while an MPN waits for approval ----
-- (0104's sign_grn, plus the guard first.) Pending inspections count too:
-- signing approves them, and their MPN would then need approving.
create or replace function public.sign_grn(p_grn_id uuid, p_signature_id uuid, p_actor uuid)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  v_res     jsonb;
  v_role    public.role;
  v_irn     record;
  v_appr    jsonb;
  v_n       int := 0;
  v_waiting text;
begin
  select string_agg(distinct c.component_no, ', ') into v_waiting
    from (
      select component_id from public.grn_lines
       where grn_id = p_grn_id and mpn_check = 'pending'
      union all
      select component_id from public.irns
       where grn_id = p_grn_id and status = 'pending_approval'
         and public._mpn_needs_approval(po_line_id, mpn_id)
    ) w
    join public.components c on c.id = w.component_id;
  if v_waiting is not null then
    return jsonb_build_object('error',
      format('Approve the MPN first — waiting on: %s. The GRN can be signed once that is done.', v_waiting));
  end if;

  -- Signature first: if the signer isn't allowed to sign this slot, nothing
  -- else happens.
  v_res := public._record_signature('grn', p_grn_id, p_signature_id, p_actor);
  if v_res ? 'error' then return v_res; end if;

  select role into v_role from public.profiles where id = p_actor;
  if v_role in ('admin', 'team_lead') then
    for v_irn in
      select id, irn_no from public.irns
       where grn_id = p_grn_id and status = 'pending_approval'
       order by created_at
       for update
    loop
      v_appr := public.approve_irn(v_irn.id, p_actor, p_signature_id, 'Approved by signing the GRN');
      if v_appr ? 'error' then
        -- Undo the signature and any approvals already made in this call.
        raise exception 'Could not approve inspection %: %', v_irn.irn_no, v_appr->>'error';
      end if;
      v_n := v_n + 1;
    end loop;
  end if;

  return v_res || jsonb_build_object('irns_approved', v_n);
end; $function$;
revoke all on function public.sign_grn(uuid, uuid, uuid) from public, anon;
grant execute on function public.sign_grn(uuid, uuid, uuid) to authenticated;

-- ---- 7. Approve or reject ----
create or replace function public.decide_grn_mpn(p_line_id uuid, p_approve boolean, p_reason text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_actor  uuid := auth.uid();
  v_line   public.grn_lines;
  v_grn_no text;
  v_comp   text;
  v_mpn    record;
  v_reason text := nullif(trim(coalesce(p_reason, '')), '');
begin
  if v_actor is null or not public.can_approve_mpn(v_actor) then
    return jsonb_build_object('error', 'You are not an MPN approver (Masters → Approval Rights → MPN).');
  end if;

  select * into v_line from public.grn_lines where id = p_line_id for update;
  if not found then return jsonb_build_object('error', 'GRN line not found.'); end if;
  if v_line.mpn_check is distinct from 'pending' then
    return jsonb_build_object('error', 'This line is not waiting for MPN approval.');
  end if;

  select grn_no into v_grn_no from public.grns where id = v_line.grn_id;
  select component_no into v_comp from public.components where id = v_line.component_id;
  select id, mpn, status into v_mpn from public.component_mpns where id = v_line.mpn_id;

  perform set_config('webber.mpn_approval', 'on', true);

  if p_approve then
    update public.component_mpns set status = 'active' where id = v_line.mpn_id and status = 'pending';
    update public.grn_lines
       set mpn_check = 'approved', mpn_checked_by = v_actor, mpn_checked_at = now()
     where id = p_line_id;
    if public.document_fully_signed('grn', v_line.grn_id) then
      perform public.process_grn_line(p_line_id);
    end if;
    if v_line.created_by is not null and v_line.created_by <> v_actor then
      insert into public.notifications(type, message, link_path, created_by, recipient_id)
      values ('mpn_approval', format('MPN approved: %s on %s.', coalesce(v_comp, 'component'), coalesce(v_grn_no, 'GRN')),
              '/grn/' || v_line.grn_id, v_actor, v_line.created_by);
    end if;
    perform set_config('webber.mpn_approval', 'off', true);
    return jsonb_build_object('ok', true);
  end if;

  if v_reason is null then
    perform set_config('webber.mpn_approval', 'off', true);
    return jsonb_build_object('error', 'Give a reason for rejecting.');
  end if;

  -- Nothing was inwarded, so the line simply goes (the audit log keeps it).
  -- An inspection that produced it is marked rejected with the reason.
  update public.irns
     set grn_line_id = null, status = 'rejected',
         rejection_reason = 'MPN rejected: ' || v_reason
   where grn_line_id = p_line_id;
  delete from public.grn_lines where id = p_line_id;

  -- A new MPN typed for this line alone goes with it.
  if v_mpn.status = 'pending' and not exists (select 1 from public.grn_lines where mpn_id = v_mpn.id)
     and not exists (select 1 from public.irns where mpn_id = v_mpn.id and status = 'pending_approval')
     and not exists (select 1 from public.po_lines where mpn_id = v_mpn.id)
     and not exists (select 1 from public.inventory_lot_mpns where mpn_id = v_mpn.id) then
    update public.irns set mpn_id = null where mpn_id = v_mpn.id;
    delete from public.component_mpns where id = v_mpn.id;
  end if;

  if v_line.created_by is not null then
    insert into public.notifications(type, message, link_path, created_by, recipient_id)
    values ('mpn_approval',
            format('MPN rejected — %s × %s on %s was not inwarded: %s',
                   coalesce(v_comp, 'component'), v_line.qty_received, coalesce(v_grn_no, 'GRN'), v_reason),
            '/grn/' || v_line.grn_id, v_actor, v_line.created_by);
  end if;
  perform set_config('webber.mpn_approval', 'off', true);
  return jsonb_build_object('ok', true);
end $$;
revoke all on function public.decide_grn_mpn(uuid, boolean, text) from public, anon;
grant execute on function public.decide_grn_mpn(uuid, boolean, text) to authenticated;
