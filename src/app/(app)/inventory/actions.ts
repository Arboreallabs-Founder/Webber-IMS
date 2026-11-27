"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getProfile } from "@/lib/auth";

export type ActionResult = { ok?: true; error?: string; released?: number };
export type ResolvedLot = {
  id: string;
  lot_code: string;
  component_id: string | null;
  component_label: string;
  qty_on_hand: number;
  location: string | null;
  status: string;
  project_no: string | null;
  /** In this lot (itself + its slices): reserved for the scanning project. */
  reserved_qty: number;
  /** In this lot (itself + its slices): free stock anyone can take. */
  open_qty: number;
  /** reserved_qty + open_qty — what can be consumed here for this project. */
  available_qty: number;
  /** A2: of available_qty, how much is each MPN (a box can hold several). */
  mpns: { id: string; mpn: string; available: number }[];
};

const OPERATE = ["admin", "team_lead", "team_member", "inventory_admin"]; // consume / stock-take
const MANAGE = ["admin", "team_lead", "inventory_admin"]; // transfer (lot update)

async function operator() {
  const p = await getProfile();
  return p && OPERATE.includes(p.role) ? p : null;
}

/**
 * Resolve a scanned/typed lot_code to lot details. The sticker lot and its
 * reserved slices are read together, so the scan screen can show what is
 * reserved for `projectId` in this lot plus its open stock — the same set
 * `consume_from_lot` draws from.
 */
export async function resolveLot(lotCode: string, projectId: string | null = null): Promise<{ lot?: ResolvedLot; error?: string }> {
  const code = lotCode.trim();
  if (!code) return { error: "Enter or scan a lot code." };
  const supabase = await createClient();
  const { data: scanned } = await supabase
    .from("inventory_lots")
    .select("id, lot_code, source_lot_id")
    .eq("lot_code", code)
    .maybeSingle();
  if (!scanned) return { error: `No lot found for "${code}".` };

  const rootId = scanned.source_lot_id ?? scanned.id;
  const { data: family } = await supabase
    .from("inventory_lots")
    .select("id, lot_code, component_id, qty_on_hand, location, status, project_id, jw_stage, source_lot_id")
    .or(`id.eq.${rootId},source_lot_id.eq.${rootId}`);
  const lot = (family ?? []).find((l) => l.id === rootId);
  if (!lot) return { error: `No lot found for "${code}".` };

  let reserved = 0;
  let open = 0;
  const usable: { id: string; qty: number }[] = [];
  for (const l of family ?? []) {
    const qty = Number(l.qty_on_hand ?? 0);
    if (qty <= 0 || l.jw_stage === "raw") continue;
    if (projectId && l.project_id === projectId && (l.status === "issued" || l.status === "open")) { reserved += qty; usable.push({ id: l.id, qty }); }
    else if (!l.project_id && l.status === "open") { open += qty; usable.push({ id: l.id, qty }); }
  }

  const [{ data: comp }, { data: proj }, { data: mpnRows }] = await Promise.all([
    lot.component_id ? supabase.from("components").select("component_no, name").eq("id", lot.component_id).maybeSingle() : Promise.resolve({ data: null }),
    lot.project_id ? supabase.from("projects").select("project_no").eq("id", lot.project_id).maybeSingle() : Promise.resolve({ data: null }),
    usable.length
      ? supabase.from("inventory_lot_mpns").select("lot_id, mpn_id, qty, component_mpns(mpn)").in("lot_id", usable.map((u) => u.id)).gt("qty", 0)
      : Promise.resolve({ data: [] }),
  ]);
  // Same rule as consume_from_lot: a lot gives at most what it holds of an MPN.
  const qtyOf = new Map(usable.map((u) => [u.id, u.qty]));
  const byMpn = new Map<string, { id: string; mpn: string; available: number }>();
  for (const r of mpnRows ?? []) {
    const m = r.component_mpns as unknown as { mpn: string } | { mpn: string }[] | null;
    const e = byMpn.get(r.mpn_id) ?? { id: r.mpn_id, mpn: (Array.isArray(m) ? m[0]?.mpn : m?.mpn) ?? "—", available: 0 };
    e.available += Math.min(Number(r.qty ?? 0), qtyOf.get(r.lot_id) ?? 0);
    byMpn.set(r.mpn_id, e);
  }

  return {
    lot: {
      id: lot.id,
      lot_code: lot.lot_code,
      component_id: lot.component_id,
      component_label: comp ? `${comp.component_no} — ${comp.name}` : "—",
      qty_on_hand: Number(lot.qty_on_hand ?? 0),
      location: lot.location,
      status: lot.status,
      project_no: proj?.project_no ?? null,
      reserved_qty: reserved,
      open_qty: open,
      available_qty: reserved + open,
      mpns: [...byMpn.values()].filter((m) => m.available > 0).sort((a, b) => b.available - a.available),
    },
  };
}

async function lotInfo(supabase: Awaited<ReturnType<typeof createClient>>, lotId: string) {
  const { data } = await supabase.from("inventory_lots").select("component_id, qty_on_hand").eq("id", lotId).maybeSingle();
  return data;
}

/**
 * Scan-to-consume against a lot's sticker. `consume_from_lot` takes from the
 * project's reservation in that lot first, then its open stock, and then
 * releases whatever the project no longer needs. Stock consumption (no
 * project) is admin-only and needs a reason — enforced there too.
 */
export async function consumeLot(fd: FormData): Promise<ActionResult> {
  const p = await getProfile();
  const requisition_id = String(fd.get("requisition_id") ?? "") || null;
  // Inventory Floor consumes only against a requisition, never free-standing.
  const allowed = p && (OPERATE.includes(p.role) || (p.role === "floor" && requisition_id));
  if (!allowed) return { error: "Not authorized." };
  const lot_id = String(fd.get("lot_id"));
  const qty = Number(fd.get("qty") ?? 0) || 0;
  const project_id = String(fd.get("project_id") ?? "") || null;
  const note = String(fd.get("note") ?? "").trim() || null;
  // A2: which MPN is being taken from a mixed box (blank = newest first, as before).
  const mpn_id = String(fd.get("mpn_id") ?? "") || null;
  if (qty <= 0) return { error: "Enter a quantity to consume." };

  const supabase = await createClient();
  const { data, error } = await supabase.rpc("consume_from_lot", {
    p_lot_id: lot_id,
    // null = stock consumption; the generated type can't express a nullable arg
    p_project_id: project_id as string,
    p_qty: qty,
    ...(requisition_id ? { p_requisition_id: requisition_id } : {}),
    ...(note ? { p_note: note } : {}),
    ...(mpn_id ? { p_mpn_id: mpn_id } : {}),
  });
  if (error) return { error: error.message };
  const res = data as { ok?: boolean; error?: string; released?: number } | null;
  if (res?.error) return { error: res.error };

  revalidatePath(`/inventory/lots/${lot_id}`);
  if (requisition_id) revalidatePath(`/requisitions/${requisition_id}`);
  if (project_id) revalidatePath(`/projects/${project_id}`);
  return { ok: true, released: Number(res?.released ?? 0) };
}

/** Stock-take: set the actual on-hand → writes an `adjustment` movement for the difference. */
export async function adjustLot(fd: FormData): Promise<ActionResult> {
  const p = await operator();
  if (!p) return { error: "Not authorized." };
  const lot_id = String(fd.get("lot_id"));
  const actual = Number(fd.get("actual_qty") ?? NaN);
  if (Number.isNaN(actual) || actual < 0) return { error: "Enter the actual counted quantity." };

  const supabase = await createClient();
  const lot = await lotInfo(supabase, lot_id);
  if (!lot) return { error: "Lot not found." };
  const delta = actual - Number(lot.qty_on_hand ?? 0);
  if (delta === 0) return { ok: true };

  const { error } = await supabase.from("stock_movements").insert({
    lot_id,
    component_id: lot.component_id,
    movement_type: "adjustment",
    qty: delta,
    reference_type: "stock-take",
    performed_by: p.id,
    created_by: p.id,
  });
  if (error) return { error: error.message };
  revalidatePath(`/inventory/lots/${lot_id}`);
  return { ok: true };
}

/**
 * Unissue a lot (admin/team_lead): return all of its reservation, or `qty` of
 * it, to open stock. A slice's stock goes back into the lot it sits in.
 */
export async function unissueLot(fd: FormData): Promise<ActionResult> {
  const p = await getProfile();
  if (!p || !MANAGE.includes(p.role)) return { error: "Only Admin / Team Lead / Inventory Admin can unissue a lot." };
  const lot_id = String(fd.get("lot_id"));
  const component_id = String(fd.get("component_id") ?? "");
  const rawQty = String(fd.get("qty") ?? "").trim();
  const qty = rawQty ? Number(rawQty) : null;
  if (qty !== null && !(qty > 0)) return { error: "Enter a quantity greater than 0." };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("release_blocked_lot", {
    p_lot_id: lot_id,
    ...(qty !== null ? { p_qty: qty } : {}),
  });
  if (error) return { error: error.message };
  const res = data as { ok?: boolean; error?: string } | null;
  if (res?.error) return { error: res.error };
  revalidatePath(`/inventory/${component_id}`);
  revalidatePath(`/inventory/lots/${lot_id}`);
  return { ok: true };
}

/**
 * Reverse a specific consumption (`issue`) movement — admin-only. Writes a
 * compensating `return` movement (never mutates the original ledger row);
 * `recompute_lot_on_hand()` picks it up and restores qty_on_hand.
 *
 * A reversal puts the lot back exactly as it was held before the consumption:
 *
 *   - consumed out of **free stock**  -> returns to free stock ('open')
 *   - consumed while **frozen to a project** -> returns to frozen, same project
 *
 * The lot's own `project_id` is what distinguishes the two, and it is reliable:
 * consuming writes a ledger row and never touches the lot's tag, so the tag
 * still says how the lot was held. This function used to *clear* that tag,
 * which destroyed the only record of it — and, because the recompute trigger
 * only flips 'consumed' -> 'open' (it preserves 'issued' on a lot that still
 * has stock), a partly-consumed frozen lot was left marked frozen with no
 * project on it. Nothing could then use that stock, and consuming it failed
 * with a misleading "issued to another project".
 */
export async function reverseConsumption(fd: FormData): Promise<ActionResult> {
  const p = await getProfile();
  if (!p || p.role !== "admin") return { error: "Only Admin can reverse a consumption." };
  const movement_id = String(fd.get("movement_id") ?? "");
  const reason = String(fd.get("reason") ?? "").trim();
  if (!movement_id) return { error: "Movement not found." };
  if (!reason) return { error: "Enter a reason for reversing this consumption." };

  const supabase = await createClient();
  const { data: move } = await supabase
    .from("stock_movements")
    .select("id, lot_id, component_id, qty, movement_type, reference_type, project_id")
    .eq("id", movement_id)
    .maybeSingle();
  if (!move) return { error: "Movement not found." };
  if (move.movement_type !== "issue") return { error: "Only a consumption (issue) movement can be reversed." };
  if (move.reference_type === "job_work") {
    return { error: "Job-work dispatches are reversed from the Job Work order's revision flow, not here." };
  }
  if (!move.lot_id) return { error: "This movement has no lot to reverse into." };

  // Read the tag *before* writing the reversal — this is what decides whether
  // the stock goes back to free or back to frozen.
  const { data: lotBefore } = await supabase
    .from("inventory_lots")
    .select("id, project_id")
    .eq("id", move.lot_id)
    .maybeSingle();
  if (!lotBefore) return { error: "Lot not found." };

  const { data: existingReversal } = await supabase
    .from("stock_movements")
    .select("id")
    .eq("reference_type", "consumption_reversal")
    .eq("reference_id", movement_id)
    .maybeSingle();
  if (existingReversal) return { error: "This consumption has already been reversed." };

  const { error: insErr } = await supabase.from("stock_movements").insert({
    lot_id: move.lot_id,
    component_id: move.component_id,
    movement_type: "return",
    qty: Math.abs(Number(move.qty)),
    project_id: move.project_id,
    reference_type: "consumption_reversal",
    reference_id: movement_id,
    note: reason,
    performed_by: p.id,
    created_by: p.id,
  });
  if (insErr) return { error: insErr.message };

  // The lot keeps its project tag either way — it is the record of how the
  // stock was held. Only the status needs restoring, and only for a frozen lot:
  // the trigger has just flipped it to 'open' if the lot had been emptied, so
  // put it back to 'issued'. Guarded on qty_on_hand > 0 because reversing one
  // of several consumptions can leave the lot still empty, and an empty lot
  // must stay 'consumed'. A lot with no tag was free stock and the trigger has
  // already landed it correctly.
  if (lotBefore.project_id) {
    const { error: statusErr } = await supabase
      .from("inventory_lots")
      .update({ status: "issued" })
      .eq("id", move.lot_id)
      .gt("qty_on_hand", 0);
    if (statusErr) return { error: `Stock returned, but re-freezing the lot failed: ${statusErr.message}` };
  }

  revalidatePath(`/inventory/lots/${move.lot_id}`);
  if (move.component_id) revalidatePath(`/inventory/${move.component_id}`);
  if (move.project_id) revalidatePath(`/projects/${move.project_id}`);
  return { ok: true };
}

/** Transfer a lot to a new location (admin/team_lead — updates the lot). */
export async function transferLot(fd: FormData): Promise<ActionResult> {
  const p = await getProfile();
  if (!p || !MANAGE.includes(p.role)) return { error: "Only Admin / Team Lead / Inventory Admin can transfer." };
  const lot_id = String(fd.get("lot_id"));
  const location = String(fd.get("location") ?? "").trim() || null;
  const supabase = await createClient();
  const { error } = await supabase.from("inventory_lots").update({ location }).eq("id", lot_id);
  if (error) return { error: error.message };
  await supabase.from("stock_movements").insert({
    lot_id,
    component_id: (await lotInfo(supabase, lot_id))?.component_id,
    movement_type: "transfer",
    qty: 0,
    reference_type: "transfer",
    performed_by: p.id,
    created_by: p.id,
  });
  revalidatePath(`/inventory/lots/${lot_id}`);
  return { ok: true };
}
