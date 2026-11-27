import Link from "next/link";
import { notFound } from "next/navigation";
import { AlertTriangle, ArrowLeft } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { getProfile, canWriteMasters, canSeeFinancials, canApproveBom, canManageUsers, requirePathAccess } from "@/lib/auth";
import { getVendors, getComponentsFull, getCustomers } from "@/lib/masters-data";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { FileSpreadsheet } from "lucide-react";
import { formatDate, formatINR, projectLabel } from "@/lib/utils";
import { LineItemEditor, type VariantParam } from "./line-item-editor";
import { BomPanel } from "./bom-panel";
import { IssuedPanel } from "./issued-panel";
import { DispatchedPanel, type DispatchRow } from "./dispatched-panel";
import { StockStatusPanel, type StockStatusRow } from "./stock-status-panel";
import { ShortfallPanel } from "./shortfall-panel";
import { loadShortfallSupply } from "@/lib/server/shortfall-supply";
import { PhaseBanner } from "./phase-banner";
import { HashTabs } from "@/components/hash-tabs";
import { SitePurchaseForm } from "./site-purchase-form";
import { FinishedGoodsForm } from "./finished-goods-form";
import { readAllIn } from "@/lib/server/read-all";
import {
  addLineItem,
  removeLineItem,
  generateBom,
  startCustomBom,
  approveBom,
  unapproveBom,
  submitBom,
  withdrawBom,
  sendBackBom,
  setBomNotNeeded,
  dispatchToClient,
  cancelDispatch,
  addManualBomLine,
  removeBomLine,
  importBomLines,
  updateProjectStatus,
  blockStockForBom,
  replaceShortfallWithAlternative,
} from "./actions";
import { logSitePurchase } from "../../site-purchases/actions";
import { raiseRequisitionInStock } from "../../requisitions/actions";
import { logFinishedGoods } from "../../finished-goods/actions";

type JwStockRow = {
  component_id: string;
  component_label: string;
  required: number;
  raw_available: number;
  sent_outstanding: number;
  completed_available: number;
  status: "ready" | "awaiting_return" | "needs_job_work" | "no_stock";
};
type JwOrderRow = {
  id: string;
  jw_no: string;
  vendor_name: string | null;
  status: string;
  sent_date: string | null;
  expected_date: string | null;
};

function variantText(sel: unknown): string {
  if (!sel || typeof sel !== "object") return "";
  return Object.entries(sel as Record<string, unknown>)
    .map(([k, v]) => `${k}: ${v}`)
    .join(", ");
}

export default async function ProjectDetailPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePathAccess("/projects");
  const { id } = await params;
  const profile = await getProfile();
  const canWrite = canWriteMasters(profile?.role);
  const supabase = await createClient();

  // Wave 1 (parallel): everything that only needs the route `id`, not any
  // other query's result — includes what used to be separate sequential
  // awaits (costing/shortfall/consumption/myJwOrders) purely because they
  // were written after earlier `await`s, not because they depended on them.
  const [
    { data: project },
    { data: products },
    { data: vparams },
    { data: lineItems },
    { data: bom },
    components,
    vendorsAll,
    customersAll,
    { data: costing },
    { data: shortfall },
    { data: consumption },
    { data: myJwOrders },
    { data: dispatchedByComp },
    { data: dispatchRecs },
    { data: projectFgs },
  ] = await Promise.all([
    supabase.from("projects").select("*").eq("id", id).single(),
    supabase.from("products").select("id, sku_code, model_name").order("sku_code"),
    supabase.from("product_variant_params").select("*").order("sort_order"),
    supabase.from("project_line_items").select("*").eq("project_id", id).order("created_at"),
    supabase.from("boms").select("id, status, approved_at, approved_by, submitted_at, submitted_by, review_note, first_approved_at").eq("project_id", id).maybeSingle(),
    getComponentsFull(),
    getVendors(),
    getCustomers(),
    supabase.from("v_project_costing")
      .select("customer_po_value, ordered_value, received_value, consumed_value, dispatched_value, wip_value")
      .eq("project_id", id)
      .maybeSingle(),
    supabase.from("v_project_shortfall")
      .select("component_id, required_qty, ordered_qty, on_hand, consumed_qty, sent_to_jw_qty, shortfall_qty")
      .eq("project_id", id),
    supabase.from("v_project_consumption").select("component_id, consumed_qty").eq("project_id", id),
    supabase.from("job_work_orders")
      .select("id, jw_no, vendor_id, status, sent_date, expected_date")
      .eq("project_id", id)
      .order("created_at", { ascending: false }),
    supabase.from("v_project_dispatched").select("component_id, dispatched_qty").eq("project_id", id),
    supabase.from("dispatches")
      .select("id, dispatch_no, dispatch_date, challan_no, vehicle_no, status, cancel_reason")
      .eq("project_id", id)
      .order("created_at", { ascending: false }),
    supabase.from("finished_goods")
      .select("id, serial_no, status, custom_name, product_id, project_line_item_id, dispatch_id")
      .eq("project_id", id)
      .order("serial_no"),
  ]);
  if (!project) notFound();
  const vendors = vendorsAll.filter((v) => v.is_active);
  // In-memory lookup against the wave-1 customer list — no query needed.
  const customer = project.customer_id ? customersAll.find((c) => c.id === project.customer_id) ?? null : null;

  const productLabel = new Map((products ?? []).map((p) => [p.id, `${p.sku_code} — ${p.model_name}`]));
  const componentLabel = new Map((components ?? []).map((c) => [c.id, `${c.component_no} — ${c.name}`]));

  let shortfallRows = (shortfall ?? [])
    .map((s) => ({
      component_id: s.component_id ?? "",
      component_label: s.component_id ? componentLabel.get(s.component_id) ?? "—" : "—",
      required: Number(s.required_qty ?? 0),
      ordered: Number(s.ordered_qty ?? 0),
      on_hand: Number(s.on_hand ?? 0),
      consumed: Number(s.consumed_qty ?? 0),
      sent_to_jw: Number(s.sent_to_jw_qty ?? 0),
      shortfall: Number(s.shortfall_qty ?? 0),
    }))
    .sort((a, b) => b.shortfall - a.shortfall);

  // "Available as alternative" — for each short component, check whether any
  // of its approved alternatives currently has free stock. "Free" mirrors
  // project_shortfall()'s own on-hand definition: general/untagged lots plus
  // this project's own, excluding stock already reserved to a different one.
  const shortComponentIds = shortfallRows.filter((r) => r.shortfall > 0).map((r) => r.component_id).filter(Boolean);
  const { data: altLinks } = shortComponentIds.length
    ? await supabase.from("component_alternatives").select("component_id, alternative_id").in("component_id", shortComponentIds)
    : { data: [] };
  const altIdsByComponent = new Map<string, string[]>();
  for (const a of altLinks ?? []) {
    (altIdsByComponent.get(a.component_id) ?? altIdsByComponent.set(a.component_id, []).get(a.component_id)!).push(a.alternative_id);
  }
  const allAltIds = [...new Set((altLinks ?? []).map((a) => a.alternative_id))];
  const { data: altLots } = allAltIds.length
    ? await supabase
        .from("inventory_lots")
        .select("component_id, qty_on_hand, project_id")
        .in("component_id", allAltIds)
        .neq("status", "consumed")
        .gt("qty_on_hand", 0)
    : { data: [] };
  const onHandByAlt = new Map<string, number>();
  for (const l of altLots ?? []) {
    if (l.project_id && l.project_id !== id) continue; // reserved to a different project — not free
    onHandByAlt.set(l.component_id, (onHandByAlt.get(l.component_id) ?? 0) + Number(l.qty_on_hand ?? 0));
  }
  shortfallRows = shortfallRows.map((r) => {
    if (r.shortfall <= 0) return r;
    const alternatives = (altIdsByComponent.get(r.component_id) ?? [])
      .map((altId) => ({ component_id: altId, label: componentLabel.get(altId) ?? "—", on_hand: onHandByAlt.get(altId) ?? 0 }))
      .filter((a) => a.on_hand > 0)
      .sort((a, b) => b.on_hand - a.on_hand);
    return alternatives.length > 0 ? { ...r, alternatives } : r;
  });

  const paramsByProduct: Record<string, VariantParam[]> = {};
  for (const p of vparams ?? []) {
    (paramsByProduct[p.product_id] ??= []).push({
      name: p.name,
      input_type: p.input_type,
      options: (p.options as (string | number)[] | null) ?? null,
      min_value: p.min_value,
      max_value: p.max_value,
      uom: p.uom,
    });
  }

  const liRows = (lineItems ?? []).map((li) => ({
    id: li.id,
    product_label: productLabel.get(li.product_id) ?? "—",
    variant_text: variantText(li.variant_selections),
    quantity: li.quantity,
  }));

  // myJwOrders already fetched in wave 1 — derive the ids wave 2 needs.
  const myJwOrderIds = (myJwOrders ?? []).map((o) => o.id);
  const openJwOrderIds = new Set((myJwOrders ?? []).filter((o) => o.status === "sent" || o.status === "partial").map((o) => o.id));

  // Wave 2 (parallel, needs wave 1's bom.id / myJwOrderIds) — these two
  // queries don't depend on each other, only on wave 1's results.
  const bomPeopleIds = [bom?.approved_by, bom?.submitted_by].filter((v): v is string => !!v);
  const [{ data: rawBomLines }, { data: myJwLines }, { data: bomPeople }] = await Promise.all([
    bom
      ? supabase.from("bom_lines").select("id, component_id, required_qty, source, note, mpn_id").eq("bom_id", bom.id).order("source")
      : Promise.resolve({ data: null }),
    myJwOrderIds.length
      ? supabase.from("job_work_lines").select("jw_order_id, component_id, qty_sent, qty_returned").in("jw_order_id", myJwOrderIds)
      : Promise.resolve({ data: [] }),
    bomPeopleIds.length
      ? supabase.from("profiles").select("id, full_name").in("id", bomPeopleIds)
      : Promise.resolve({ data: [] }),
  ]);
  const personName = new Map((bomPeople ?? []).map((u) => [u.id, u.full_name ?? "—"]));

  // A5: the MPN a BOM line names (set by an Excel import).
  const bomMpnIds = [...new Set((rawBomLines ?? []).map((l) => l.mpn_id).filter(Boolean))] as string[];
  const { data: bomMpns } = bomMpnIds.length
    ? await supabase.from("component_mpns").select("id, mpn").in("id", bomMpnIds)
    : { data: [] };
  const bomMpnName = new Map((bomMpns ?? []).map((m) => [m.id, m.mpn]));

  let bomLines: { id: string; component_id: string | null; component_label: string; required_qty: number; source: string; note: string | null; mpn_label?: string | null }[] = [];
  const plannedByComponent = new Map<string, number>();
  if (bom && rawBomLines) {
    bomLines = rawBomLines.map((l) => ({
      id: l.id,
      component_id: l.component_id,
      component_label: l.component_id ? componentLabel.get(l.component_id) ?? "—" : "—",
      required_qty: l.required_qty,
      source: l.source,
      note: l.note,
      mpn_label: l.mpn_id ? bomMpnName.get(l.mpn_id) ?? null : null,
    }));
    for (const l of rawBomLines) {
      if (!l.component_id) continue;
      plannedByComponent.set(l.component_id, (plannedByComponent.get(l.component_id) ?? 0) + Number(l.required_qty ?? 0));
    }
  }

  const sentOutstanding = new Map<string, number>();
  for (const l of myJwLines ?? []) {
    if (!l.component_id || !openJwOrderIds.has(l.jw_order_id)) continue;
    const out = Number(l.qty_sent ?? 0) - Number(l.qty_returned ?? 0);
    sentOutstanding.set(l.component_id, (sentOutstanding.get(l.component_id) ?? 0) + out);
  }

  // Materials issued: actual consumption (from wave 1's v_project_consumption) vs the
  // planned BOM — surfaces anything scanned/issued that isn't even in the plan.
  const issuedByComponent = new Map<string, number>();
  for (const c of consumption ?? []) {
    if (!c.component_id) continue;
    issuedByComponent.set(c.component_id, Number(c.consumed_qty ?? 0));
  }
  const dispatchedByComponent = new Map<string, number>();
  for (const d of dispatchedByComp ?? []) {
    if (d.component_id) dispatchedByComponent.set(d.component_id, Number(d.dispatched_qty ?? 0));
  }
  const issuedComponentIds = new Set([...plannedByComponent.keys(), ...issuedByComponent.keys()]);
  const issuedRows = [...issuedComponentIds]
    .map((cid) => ({
      component_id: cid,
      component_label: componentLabel.get(cid) ?? "—",
      planned: plannedByComponent.get(cid) ?? 0,
      issued: issuedByComponent.get(cid) ?? 0,
      dispatched: dispatchedByComponent.get(cid) ?? 0,
      in_plan: plannedByComponent.has(cid),
    }))
    .sort((a, b) => (a.in_plan === b.in_plan ? a.component_label.localeCompare(b.component_label) : a.in_plan ? 1 : -1));

  const plannedComponentIds = [...plannedByComponent.keys()];

  // Wave 3 (parallel, needs wave 2's plannedComponentIds). Job-work component
  // ids — needed before Stock status below, so JW components (which have
  // their own dedicated, stage-aware panel) can be excluded from that table
  // instead of showing a misleading "Available"/"Blocked" badge for stock
  // that's still raw and can't actually be consumed — and stock-status lots.
  const [{ data: jwComps }, { data: statusLots }] = await Promise.all([
    plannedComponentIds.length
      ? supabase.from("components").select("id, jw_vendor_id").in("id", plannedComponentIds).eq("is_job_work", true)
      : Promise.resolve({ data: [] }),
    plannedComponentIds.length
      ? supabase
          .from("inventory_lots")
          .select("id, component_id, qty_on_hand, status, project_id, jw_stage")
          .in("component_id", plannedComponentIds)
          .neq("status", "consumed")
          .gt("qty_on_hand", 0)
      : Promise.resolve({ data: [] }),
  ]);
  const jwComponentIds = new Set((jwComps ?? []).map((c) => c.id));

  const otherProjectIds = [...new Set((statusLots ?? [])
    .filter((l) => l.project_id && l.project_id !== id)
    .map((l) => l.project_id as string))];
  // Wave 4 (needs wave 3's otherProjectIds). otherCustomers is no longer its
  // own query — reuses wave 1's full customer list.
  const { data: otherProjects } = otherProjectIds.length
    ? await supabase.from("projects").select("id, project_no, customer_id").in("id", otherProjectIds)
    : { data: [] };
  const otherCustName = new Map((customersAll ?? []).map((c) => [c.id, c.name]));
  const otherProjectNo = new Map((otherProjects ?? []).map((p) => [
    p.id,
    projectLabel({ project_no: p.project_no, customer_name: p.customer_id ? otherCustName.get(p.customer_id) ?? null : null }),
  ]));

  // A2: this project's usable stock (its own reservation + open stock) split by
  // MPN, so the stock check shows which manufacturer's parts are on hand.
  const usableStatusLots = (statusLots ?? []).filter((l) =>
    (l.status === "issued" && l.project_id === id) || (l.status === "open" && (l.project_id === null || l.project_id === id)));
  const statusLotMpns = await readAllIn(usableStatusLots.map((l) => l.id), (chunk, f, t) =>
    supabase.from("inventory_lot_mpns").select("lot_id, qty, component_mpns(mpn)").in("lot_id", chunk).gt("qty", 0).order("id").range(f, t));
  const statusLotComp = new Map(usableStatusLots.map((l) => [l.id, l.component_id]));
  const statusLotQty = new Map(usableStatusLots.map((l) => [l.id, Number(l.qty_on_hand ?? 0)]));
  const mpnSplit = new Map<string, Map<string, number>>();
  const mpnCovered = new Map<string, number>();
  for (const r of statusLotMpns ?? []) {
    const c = statusLotComp.get(r.lot_id);
    if (!c) continue;
    const m = r.component_mpns as unknown as { mpn: string } | { mpn: string }[] | null;
    const label = (Array.isArray(m) ? m[0]?.mpn : m?.mpn) ?? "—";
    const q = Math.min(Number(r.qty ?? 0), statusLotQty.get(r.lot_id) ?? 0);
    const byMpn = mpnSplit.get(c) ?? mpnSplit.set(c, new Map()).get(c)!;
    byMpn.set(label, (byMpn.get(label) ?? 0) + q);
    mpnCovered.set(c, (mpnCovered.get(c) ?? 0) + q);
  }

  const compByIdForStatus = new Map((components ?? []).map((c) => [c.id, c]));
  const stockStatusRows: StockStatusRow[] = plannedComponentIds
    .filter((cid) => !jwComponentIds.has(cid))
    .map((cid) => {
      const required = plannedByComponent.get(cid) ?? 0;
      const lots = (statusLots ?? []).filter((l) => l.component_id === cid);
      const blockedMine = lots
        .filter((l) => l.status === "issued" && l.project_id === id)
        .reduce((s, l) => s + Number(l.qty_on_hand ?? 0), 0);
      const openAvailable = lots
        .filter((l) => l.status === "open" && (l.project_id === null || l.project_id === id))
        .reduce((s, l) => s + Number(l.qty_on_hand ?? 0), 0);
      const elsewhereMap = new Map<string, number>();
      for (const l of lots) {
        if (l.status === "issued" && l.project_id && l.project_id !== id) {
          const label = otherProjectNo.get(l.project_id) ?? "—";
          elsewhereMap.set(label, (elsewhereMap.get(label) ?? 0) + Number(l.qty_on_hand ?? 0));
        }
      }
      const elsewhere = [...elsewhereMap.entries()].map(([project_no, qty]) => ({ project_no, qty }));

      // Material already consumed on this project has left stock — its lots read
      // zero on hand — but it was used for exactly this demand, so it counts as
      // covered rather than missing. Without this the panel called a fully-built
      // project "Out of stock" on every line: 10 of them on 45005117511 alone,
      // each consumed to the exact required quantity.
      //
      // project_shortfall() already nets consumption off demand this way
      // (migration 0031, written against the same complaint), so the panel is
      // brought in line with the shortfall table directly below it rather than
      // inventing a second rule.
      const consumedMine = issuedByComponent.get(cid) ?? 0;
      const outstanding = Math.max(required - consumedMine, 0);

      let status: StockStatusRow["status"];
      if (outstanding <= 0) status = "in_wip";
      else if (blockedMine >= outstanding) status = "blocked";
      else if (blockedMine + openAvailable >= outstanding) status = "available";
      else if (elsewhere.length > 0) status = "issued_elsewhere";
      else status = "out_of_stock";

      return {
        component_id: cid,
        component_label: componentLabel.get(cid) ?? "—",
        consumable: !!(compByIdForStatus.get(cid) as { is_consumable?: boolean } | undefined)?.is_consumable,
        required,
        consumed_mine: consumedMine,
        blocked_mine: blockedMine,
        open_available: openAvailable,
        elsewhere,
        status,
        mpns: (() => {
          const split = [...(mpnSplit.get(cid) ?? new Map<string, number>()).entries()].map(([mpn, qty]) => ({ mpn, qty }));
          const unspecified = blockedMine + openAvailable - (mpnCovered.get(cid) ?? 0);
          if (unspecified > 1e-6 && split.length > 0) split.push({ mpn: "MPN: unspecified", qty: unspecified });
          return split.sort((a, b) => b.qty - a.qty);
        })(),
      };
    })
    .sort((a, b) => a.component_label.localeCompare(b.component_label));

  // True when every planned component is job-work (Stock status ends up empty
  // not because there's no BOM, but because they all belong in Job work below).
  const allJobWork = plannedComponentIds.length > 0 && stockStatusRows.length === 0 && jwComponentIds.size === plannedComponentIds.length;

  // Job-work vendor breakdown — myJwOrders/myJwLines/sentOutstanding were
  // already computed above (wave 1 / wave 2).
  const jwVendorIds = [...new Set((jwComps ?? []).map((c) => c.jw_vendor_id).filter(Boolean))] as string[];
  const jwOrderVendorIds = [...new Set((myJwOrders ?? []).map((o) => o.vendor_id).filter(Boolean))] as string[];
  const jwVendorIdSet = new Set([...jwVendorIds, ...jwOrderVendorIds]);
  const jwVendors = vendorsAll.filter((v) => jwVendorIdSet.has(v.id));
  const jwVendorName = new Map((jwVendors ?? []).map((v) => [v.id, v.name]));

  const jwStockRows: JwStockRow[] = [...jwComponentIds]
    .map((cid) => {
      const required = plannedByComponent.get(cid) ?? 0;
      const lots = (statusLots ?? []).filter((l) => l.component_id === cid && (!l.project_id || l.project_id === id));
      const rawAvailable = lots.filter((l) => l.jw_stage === "raw").reduce((s, l) => s + Number(l.qty_on_hand ?? 0), 0);
      const completedAvailable = lots.filter((l) => l.jw_stage === "completed").reduce((s, l) => s + Number(l.qty_on_hand ?? 0), 0);
      const sent = sentOutstanding.get(cid) ?? 0;

      let status: JwStockRow["status"];
      if (completedAvailable >= required) status = "ready";
      else if (sent > 0) status = "awaiting_return";
      else if (rawAvailable > 0) status = "needs_job_work";
      else status = "no_stock";

      return {
        component_id: cid,
        component_label: componentLabel.get(cid) ?? "—",
        required,
        raw_available: rawAvailable,
        sent_outstanding: sent,
        completed_available: completedAvailable,
        status,
      };
    })
    .sort((a, b) => a.component_label.localeCompare(b.component_label));

  const jwOrderRows: JwOrderRow[] = (myJwOrders ?? []).map((o) => ({
    id: o.id,
    jw_no: o.jw_no,
    vendor_name: o.vendor_id ? jwVendorName.get(o.vendor_id) ?? null : null,
    status: o.status,
    sent_date: o.sent_date,
    expected_date: o.expected_date,
  }));

  // Components whose covering stock right now is raw or in-transit-to-vendor,
  // not completed — labeled "Name (raw)" in the BOM and shortfall panels.
  const rawOnlyComponentIds = new Set(
    jwStockRows
      .filter((r) => r.completed_available <= 0 && (r.raw_available > 0 || r.sent_outstanding > 0))
      .map((r) => r.component_id)
  );
  const withRaw = (cid: string | null, label: string) => (cid && rawOnlyComponentIds.has(cid) ? `${label} (raw)` : label);
  bomLines = bomLines.map((l) => ({ ...l, component_label: withRaw(l.component_id, l.component_label) }));
  // Blocked-for-this-project qty from the stock status rows, so the shortfall
  // table can say when a "Covered" line is covered by stock already blocked.
  const blockedMineByComponent = new Map(stockStatusRows.map((s) => [s.component_id, s.blocked_mine]));
  shortfallRows = shortfallRows.map((r) => ({
    ...r,
    component_label: withRaw(r.component_id, r.component_label),
    blocked_mine: blockedMineByComponent.get(r.component_id) ?? 0,
  }));

  // ---- Raise PO for selected shortfall: each short component's default supplier
  // (Master Data), the vendors linked to it, their Master Data price, and the last
  // approved PO rate per vendor. Rates only for roles that may see prices.
  const canPrice = canSeeFinancials(profile?.role);
  const compById = new Map((components ?? []).map((c) => [c.id, c]));
  // Consumables are never ordered per project — taken from consumables stock via requisition.
  const consumableIds = (components ?? []).filter((c) => (c as { is_consumable?: boolean }).is_consumable).map((c) => c.id);
  const shortfallSupply = canWrite
    ? await loadShortfallSupply(
        supabase,
        new Map(
          shortfallRows
            .filter((r) => r.shortfall > 0)
            .map((r) => [r.component_id, (compById.get(r.component_id) as { raw_supplier_id?: string | null } | undefined)?.raw_supplier_id ?? null]),
        ),
        canPrice,
      )
    : {};
  const poVendors = vendors.map((v) => ({ id: v.id, name: v.name }));

  // ---- Dispatch to client: open units, line items left to log, and past dispatches ----
  const finance = canSeeFinancials(profile?.role);
  // Missing-BOM warning for the summary box (the BOM tab shows the same, with the controls).
  // Webber projects run off in-stock requisitions, so a BOM is optional
  // ('legacy') and only a project an Admin set to 'required' gets the warning.
  const bomNotice = project.bom_not_needed
    ? null
    : project.bom_policy === "required" && !bom?.first_approved_at
      ? "This project needs an approved BOM before any PO can be raised, stock blocked or consumed for it."
      : null;
  const fgLabel = (fg: { custom_name: string | null; product_id: string | null }) =>
    fg.custom_name ?? (fg.product_id ? productLabel.get(fg.product_id) : null) ?? "—";
  const openFinishedGoods = (projectFgs ?? [])
    .filter((fg) => !fg.dispatch_id)
    .map((fg) => ({ id: fg.id, serial_no: fg.serial_no, label: fgLabel(fg), status: fg.status }));
  const loggedByLineItem = new Map<string, number>();
  for (const fg of projectFgs ?? []) {
    if (fg.project_line_item_id) loggedByLineItem.set(fg.project_line_item_id, (loggedByLineItem.get(fg.project_line_item_id) ?? 0) + 1);
  }
  const fgLineItems = liRows.map((li) => ({
    id: li.id,
    label: `${li.product_label}${li.variant_text ? ` (${li.variant_text})` : ""}`,
    remaining: Math.max(li.quantity - (loggedByLineItem.get(li.id) ?? 0), 0),
  }));
  const dispatchIds = (dispatchRecs ?? []).map((d) => d.id);
  const { data: dispatchLines } = dispatchIds.length
    ? await supabase.from("dispatch_lines").select("dispatch_id, component_id, lot_id, qty").in("dispatch_id", dispatchIds)
    : { data: [] };
  const dispatchLotIds = [...new Set((dispatchLines ?? []).map((l) => l.lot_id))];
  const { data: dispatchRates } = finance && dispatchLotIds.length
    ? await supabase.from("v_lot_rates").select("lot_id, rate").in("lot_id", dispatchLotIds)
    : { data: [] };
  const rateByLot = new Map((dispatchRates ?? []).map((r) => [r.lot_id, Number(r.rate ?? 0)]));
  const dispatchRows: DispatchRow[] = (dispatchRecs ?? [])
    .map((d) => {
      const byComp = new Map<string, { qty: number; value: number }>();
      for (const l of (dispatchLines ?? []).filter((x) => x.dispatch_id === d.id)) {
        const cur = byComp.get(l.component_id) ?? { qty: 0, value: 0 };
        cur.qty += Number(l.qty);
        cur.value += Number(l.qty) * (rateByLot.get(l.lot_id) ?? 0);
        byComp.set(l.component_id, cur);
      }
      const lines = [...byComp]
        .map(([cid, v]) => ({ component_label: componentLabel.get(cid) ?? "—", qty: v.qty, value: finance ? v.value : null }))
        .sort((a, b) => a.component_label.localeCompare(b.component_label));
      return {
        id: d.id,
        dispatch_no: d.dispatch_no,
        dispatch_date: d.dispatch_date,
        challan_no: d.challan_no,
        vehicle_no: d.vehicle_no,
        status: d.status as "dispatched" | "cancelled",
        cancel_reason: d.cancel_reason,
        units: (projectFgs ?? []).filter((fg) => fg.dispatch_id === d.id).map((fg) => ({ id: fg.id, serial_no: fg.serial_no, label: fgLabel(fg) })),
        lines,
        total_value: finance ? lines.reduce((sum, l) => sum + (l.value ?? 0), 0) : null,
      };
    })
    .sort((a, b) => (a.status === b.status ? 0 : a.status === "dispatched" ? -1 : 1));

  return (
    <div>
      <Link
        href={project.is_internal ? "/internal-consumption" : "/projects"}
        className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"
      >
        <ArrowLeft className="size-4" /> {project.is_internal ? "All internal consumption" : "All projects"}
      </Link>
      <PageHeader
        title={project.project_no}
        description={
          project.is_internal
            ? [project.department, project.consumption_reason].filter(Boolean).join(" — ") || "Internal consumption"
            : customer?.name ?? undefined
        }
        action={
          <div className="flex items-center gap-3">
            <Link href={`/projects/${id}/reports`} className={buttonVariants({ variant: "outline", size: "sm" })}>
              <FileSpreadsheet className="size-4" /> Reports
            </Link>
            {project.is_internal && <Badge variant="secondary">Internal</Badge>}
            <Badge variant="secondary">{project.status}</Badge>
          </div>
        }
      />

      <PhaseBanner
        projectId={id}
        status={project.status}
        lineItemCount={liRows.length}
        bom={bom ?? null}
        hasShortfall={shortfallRows.some((r) => r.shortfall > 0)}
        canWrite={canWrite}
      />

      <Card className="mb-8">
        <CardContent className="space-y-4 p-5 text-sm">
          {bomNotice && (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">
              <AlertTriangle className="size-4 shrink-0" />
              <span>{bomNotice}</span>
              <Link href="#bom" className="ml-auto font-medium text-primary hover:underline">Go to BOM →</Link>
            </div>
          )}
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <Info label="Order date" value={formatDate(project.order_date)} />
            <Info label="Delivery date" value={formatDate(project.delivery_date)} />
            <Info label="Customer PO" value={project.customer_po_number || "—"} />
            {finance && <Info label="Budgeted Company Cost" value={formatINR(project.customer_po_value)} />}
          </div>
          {finance && costing && (
            <div className="grid grid-cols-2 gap-4 border-t border-border pt-4 sm:grid-cols-3 lg:grid-cols-5">
              <Info label="Ordered" value={formatINR(costing.ordered_value)} />
              <Info label="Received" value={formatINR(costing.received_value)} />
              <Info label="WIP" value={formatINR(costing.wip_value)} />
              <Info label="Dispatched" value={formatINR(costing.dispatched_value)} />
              <Info label="Not yet in WIP" value={formatINR(Math.max(Number(costing.received_value ?? 0) - Number(costing.consumed_value ?? 0), 0))} />
            </div>
          )}
        </CardContent>
      </Card>

      <HashTabs
        tabs={[
          {
            id: "line-items",
            label: "Line items",
            content: (
              <LineItemEditor
                projectId={id}
                products={products ?? []}
                paramsByProduct={paramsByProduct}
                lineItems={liRows}
                canWrite={canWrite}
                addAction={addLineItem}
                removeAction={removeLineItem}
              />
            ),
          },
          {
            id: "bom",
            label: "Bill of Materials",
            content: (
              <BomPanel
                projectId={id}
                bom={bom ? {
                  id: bom.id,
                  status: bom.status,
                  approved_at: bom.approved_at,
                  approved_by_name: bom.approved_by ? personName.get(bom.approved_by) ?? null : null,
                  submitted_at: bom.submitted_at,
                  submitted_by_name: bom.submitted_by ? personName.get(bom.submitted_by) ?? null : null,
                  review_note: bom.review_note,
                } : null}
                lines={bomLines}
                components={components ?? []}
                canWrite={canWrite}
                canApprove={canApproveBom(profile)}
                bomPolicy={project.bom_policy as "required" | "legacy"}
                bomNotNeeded={project.bom_not_needed}
                everApproved={!!bom?.first_approved_at}
                canSetPolicy={canManageUsers(profile)}
                setNotNeededAction={setBomNotNeeded}
                generateAction={generateBom}
                startCustomAction={startCustomBom}
                approveAction={approveBom}
                unapproveAction={unapproveBom}
                submitAction={submitBom}
                withdrawAction={withdrawBom}
                sendBackAction={sendBackBom}
                addManualAction={addManualBomLine}
                removeLineAction={removeBomLine}
                importAction={importBomLines}
              />
            ),
          },
          // Internal consumption projects have no customer and no blocking.
          ...(!project.is_internal
            ? [{
                id: "stock-status",
                label: "Stock status & blocking",
                content: (
                  <StockStatusPanel
                    projectId={id}
                    bomId={bom?.id ?? null}
                    bomApproved={bom?.status === "approved"}
                    rows={stockStatusRows}
                    allJobWork={allJobWork}
                    canWrite={canWrite}
                    blockAction={blockStockForBom}
                  />
                ),
              }]
            : []),
          {
            id: "shortfall",
            label: "Stock check & shortfall",
            content: (
              <ShortfallPanel
                projectId={id}
                bomId={bom?.id ?? null}
                rows={shortfallRows}
                canProcure={canWrite}
                supply={shortfallSupply}
                vendors={poVendors}
                showRates={canPrice}
                consumableIds={consumableIds}
                replaceAction={replaceShortfallWithAlternative}
                raiseRequisitionAction={raiseRequisitionInStock}
              />
            ),
          },
          {
            id: "issued",
            label: "Materials issued",
            content: (
              <IssuedPanel
                projectId={id}
                rows={issuedRows}
                canDispatch={canWrite}
                openFinishedGoods={openFinishedGoods}
                lineItems={fgLineItems}
                dispatchAction={dispatchToClient}
              />
            ),
          },
          {
            id: "dispatched",
            label: "Dispatched",
            content: (
              <DispatchedPanel
                projectId={id}
                dispatches={dispatchRows}
                canCancel={canManageUsers(profile)}
                cancelAction={cancelDispatch}
              />
            ),
          },
          ...(!project.is_internal
            ? [{
                id: "site-purchase",
                label: "Site purchase",
                content: (
                  <SitePurchaseForm
                    projectId={id}
                    bomApproved={bom?.status === "approved"}
                    components={components ?? []}
                    vendors={vendors ?? []}
                    showUnitCost={canSeeFinancials(profile?.role)}
                    action={logSitePurchase}
                  />
                ),
              }]
            : []),
          ...(canWrite
            ? [{
                id: "finished-goods",
                label: "Finished goods",
                content: (
                  <FinishedGoodsForm
                    projectId={id}
                    bomApproved={bom?.status === "approved"}
                    hasConsumption={Number(costing?.consumed_value ?? 0) > 0}
                    lineItems={liRows}
                    products={(products ?? []).map((p) => ({ id: p.id, label: `${p.sku_code} — ${p.model_name}` }))}
                    action={logFinishedGoods}
                  />
                ),
              }]
            : []),
        ]}
      />
    </div>
  );
}

function Info({ label, value }: { label: string; value: string | null }) {
  return (
    <div>
      <p className="text-xs uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-0.5 font-medium">{value || "—"}</p>
    </div>
  );
}
