-- ============================================================
-- 0123 — A BOM line can name the MPN it needs (feature A5, BOM import).
-- Optional, and must be one of the line's part code's MPNs.
-- ============================================================

alter table public.bom_lines add column if not exists mpn_id uuid references public.component_mpns(id);
create index if not exists idx_bom_lines_mpn on public.bom_lines(mpn_id);
drop trigger if exists trg_bom_line_mpn_belongs on public.bom_lines;
create trigger trg_bom_line_mpn_belongs before insert or update of mpn_id, component_id on public.bom_lines
  for each row execute function public.po_line_mpn_belongs();
