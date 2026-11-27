"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import { getProfile } from "@/lib/auth";
import { formatNumber } from "@/lib/utils";
import { mpnRequiredError } from "@/lib/server/mpn-rules";

export type ActionResult = { ok?: true; error?: string; id?: string; status?: string };

const RECEIVE = ["admin", "team_lead", "team_member", "inventory_admin", "floor"]; // gate staff can receive

async function receiver() {
  const p = await getProfile();
  return p && RECEIVE.includes(p.role) ? p : null;
}

/** Sign-off chain (creator, then any configured approvers) — required before the GRN/MRIN can be printed. */
export async function signGrn(fd: FormData): Promise<ActionResult & { fully_signed?: boolean }> {
  const p = await getProfile();
  if (!p) return { error: "Not authorized." };
  const grn_id = String(fd.get("document_id") ?? "");
  const signature_id = String(fd.get("signature_id") ?? "");
  if (!grn_id || !signature_id) return { error: "Missing document or signature." };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("sign_grn", { p_grn_id: grn_id, p_signature_id: signature_id, p_actor: p.id });
  if (error) return { error: error.message };
  if (data?.error) return { error: data.error };
  revalidatePath(`/grn/${grn_id}`);
  return { ok: true, fully_signed: data?.fully_signed };
}

function grnDupeError(error: { message: string; code?: string }, challan_no: string | null, invoice_no: string | null): string {
  if (error.code === "23505") {
    if (error.message.includes("uq_grns_challan_per_vendor")) {
      return `Challan No. "${challan_no}" has already been used for a GRN from this vendor.`;
    }
    if (error.message.includes("uq_grns_invoice_per_vendor")) {
      return `Invoice No. "${invoice_no}" has already been used for a GRN from this vendor.`;
    }
  }
  return error.message;
}

export async function createGrn(fd: FormData): Promise<ActionResult> {
  const p = await receiver();
  if (!p) return { error: "Not authorized to receive goods." };
  const challan_no = String(fd.get("challan_no") ?? "").trim() || null;
  const invoice_no = String(fd.get("invoice_no") ?? "").trim() || null;
  if (!challan_no && !invoice_no) {
    return { error: "Enter a challan number or an invoice number — at least one is required." };
  }
  const vendor_id = String(fd.get("vendor_id") ?? "") || null;

  const supabase = await createClient();

  const { data: grnNo } = await supabase.rpc("next_grn_no");
  const { data, error } = await supabase
    .from("grns")
    .insert({
      grn_no: grnNo,
      vendor_id,
      challan_no,
      invoice_no,
      received_by: p.id,
      created_by: p.id,
    })
    .select("id")
    .single();
  if (error) return { error: grnDupeError(error, challan_no, invoice_no) };

  // Auto-sign the creator's slot right away — a GRN has no draft stage to
  // protect (unlike PO, which still requires an explicit Sign & Send), so
  // there's no reason to make them come back and click Sign separately.
  // Best-effort: if they have no saved signature yet, this
  // silently no-ops and the manual Sign button on the GRN page covers it.
  const { data: mySig } = await supabase
    .from("signatures")
    .select("id")
    .eq("user_id", p.id)
    .order("is_default", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (mySig) {
    await supabase.rpc("sign_grn", { p_grn_id: data.id, p_signature_id: mySig.id, p_actor: p.id });
  }

  if (!invoice_no) {
    await supabase.rpc("notify_grn_missing_invoice", { p_grn_id: data.id, p_user_id: p.id });
  }

  revalidatePath("/grn");
  return { ok: true, id: data.id };
}

export async function addGrnLine(fd: FormData): Promise<ActionResult> {
  const p = await receiver();
  if (!p) return { error: "Not authorized." };
  const grn_id = String(fd.get("grn_id"));
  const component_id = String(fd.get("component_id") ?? "");
  if (!component_id) return { error: "Pick a component." };
  const qty = Number(fd.get("qty_received") ?? 0) || 0;
  if (qty <= 0) return { error: "Enter a received quantity." };
  const unitCostRaw = String(fd.get("unit_cost") ?? "").trim();

  const po_line_id = String(fd.get("po_line_id") ?? "") || null;

  // A PO's price is what gets registered — a typed Unit cost can't coexist with a matched PO.
  if (po_line_id && unitCostRaw !== "") {
    return { error: "A Purchase Order is attached to this line — clear the Unit cost field so the PO's price is the one registered." };
  }

  const pieceCount  = Number(fd.get("piece_count")  ?? "") || null;
  const pieceLength = Number(fd.get("piece_length") ?? "") || null;
  const pieceWidth  = Number(fd.get("piece_width")  ?? "") || null;
  const pieceWeight = Number(fd.get("piece_weight") ?? "") || null;

  const target_lot_id = String(fd.get("target_lot_id") ?? "") || null;
  // An existing box already has a location — never let a top-up change it.
  const location = target_lot_id ? null : String(fd.get("location") ?? "").trim() || null;

  const supabase = await createClient();

  // MPN: either an existing one was picked, or a brand-new one was typed —
  // create it only now, as part of this same receipt, so typing a new MPN
  // and never actually adding the line never leaves it saved on its own.
  let mpn_id = String(fd.get("mpn_id") ?? "") || null;
  const newMpnText = String(fd.get("new_mpn_text") ?? "").trim();
  // A6: an MPN is required unless this user may inward without one (or the
  // part is a consumable). The database enforces the same rule (0122).
  const mpnError = await mpnRequiredError(supabase, p.id, component_id, !!mpn_id || !!newMpnText);
  if (mpnError) return { error: mpnError };
  if (newMpnText) {
    const { data: newMpn, error: mpnErr } = await supabase
      .from("component_mpns")
      .insert({ component_id, mpn: newMpnText, status: "pending", created_by: p.id })
      .select("id").single();
    if (mpnErr) {
      return { error: mpnErr.message.includes("component_mpns_mpn_key") ? "This MPN already exists on another component." : mpnErr.message };
    }
    mpn_id = newMpn.id;
  }

  // Block over-receipt: this line may not push the PO line's total received
  // quantity above what was ordered. Only applies when receiving against a PO
  // line — PO-less receipts have nothing to over-receive against. Summed off
  // grn_lines directly, not po_lines.qty_received — that rollup only counts
  // lines whose GRN is fully signed (see migration 0096), so it lags behind
  // while a receipt is still pending signature. Matching the DB trigger's own
  // check here means this friendly message and the trigger's hard stop agree.
  if (po_line_id) {
    const { data: poLine } = await supabase
      .from("po_lines")
      .select("qty_ordered")
      .eq("id", po_line_id)
      .maybeSingle();
    if (poLine) {
      const { data: existingLines } = await supabase
        .from("grn_lines")
        .select("qty_received")
        .eq("po_line_id", po_line_id);
      const ordered = Number(poLine.qty_ordered ?? 0);
      const received = (existingLines ?? []).reduce((s, l) => s + Number(l.qty_received ?? 0), 0);
      const remaining = ordered - received;
      if (qty > remaining + 1e-6) {
        return {
          error:
            `This PO line has ${formatNumber(remaining)} left to receive ` +
            `(ordered ${formatNumber(ordered)}, already received or pending ${formatNumber(received)}). ` +
            `You entered ${formatNumber(qty)}. Revise the PO quantity if the supplier sent more.`,
        };
      }
    }
  }

  // Trigger: flags untagged, and — once this GRN is fully signed — creates
  // inventory lot(s) per tracking_mode (or adds to target_lot_id box),
  // records the receipt movement, and rolls up PO qty. Until then the line
  // sits recorded but uncounted; piece dimensions travel on the row itself
  // (not patched onto a lot afterward) so they survive whichever happens.
  const { data: line, error } = await supabase.from("grn_lines").insert({
    grn_id,
    component_id,
    qty_received: qty,
    po_line_id,
    project_id: String(fd.get("project_id") ?? "") || null,
    unit_cost: unitCostRaw === "" ? null : Number(unitCostRaw),
    target_lot_id,
    mpn_id,
    location,
    piece_count: pieceCount,
    piece_length: pieceLength,
    piece_width: pieceWidth,
    piece_weight: pieceWeight,
    created_by: p.id,
  }).select("id, mpn_check").single();
  if (error) return { error: error.message };

  revalidatePath(`/grn/${grn_id}`);
  // A different MPN than the PO line names, or a new one, waits for approval
  // before it becomes stock (migration 0119).
  return { ok: true, status: line?.mpn_check === "pending" ? "mpn_pending" : undefined };
}

/** Approve or reject the MPN on a GRN line waiting for it (0119). Rejecting needs a reason and removes the line — nothing was inwarded. */
export async function decideGrnMpn(fd: FormData): Promise<ActionResult> {
  const p = await getProfile();
  if (!p) return { error: "Not authorized." };
  const line_id = String(fd.get("line_id") ?? "");
  const grn_id = String(fd.get("grn_id") ?? "");
  const approve = String(fd.get("decision") ?? "") === "approve";
  const reason = String(fd.get("reason") ?? "").trim();
  if (!line_id) return { error: "Missing line." };
  const supabase = await createClient();
  const { data, error } = await supabase.rpc("decide_grn_mpn", { p_line_id: line_id, p_approve: approve, p_reason: reason });
  if (error) return { error: error.message };
  const res = data as { ok?: boolean; error?: string } | null;
  if (res?.error) return { error: res.error };
  if (grn_id) revalidatePath(`/grn/${grn_id}`);
  revalidatePath("/reconciliation");
  return { ok: true };
}
