import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { getProfile, canSeeFinancials, canWriteMasters, canManageUsers } from "@/lib/auth";
import { poDeleteMode, canDecidePoDelete } from "@/lib/roles";
import { getVendors, getComponents, getCustomers } from "@/lib/masters-data";
import { getSigningState } from "@/lib/signatures";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { DocumentSignButton } from "@/components/document-sign-button";
import { PoEditor } from "./po-editor";
import { DeletePoButton, PoDeleteRequestBanner } from "./delete-po-button";
import { signPo, backfillPoSignature } from "../actions";
import { PrintPoButton } from "./print-po-button";
import { projectLabel } from "@/lib/utils";
import { readAll } from "@/lib/server/read-all";

/**
 * One PO, shared by Purchase Orders (/purchase-orders/[id]) and Consumables
 * (/consumables/[id]). Each route redirects a PO that belongs to the other, so
 * links from anywhere land in the right module. A Consumables PO only offers
 * consumable components from consumables vendors, always for stock.
 */
export async function PoDetail({ id, scope }: { id: string; scope: "normal" | "consumables" }) {
  const profile = await getProfile();
  const finance = canSeeFinancials(profile?.role);
  const supabase = await createClient();

  const [{ data: po }, { data: kind }] = await Promise.all([
    supabase.from("purchase_orders").select("*").eq("id", id).single(),
    supabase.from("v_po_kind").select("is_consumables").eq("po_id", id).maybeSingle(),
  ]);
  if (!po) notFound();
  const isConsumables = !!kind?.is_consumables;
  if (isConsumables !== (scope === "consumables")) redirect(`${isConsumables ? "/consumables" : "/purchase-orders"}/${id}`);
  const basePath = isConsumables ? "/consumables" : "/purchase-orders";

  // Editable while draft (in place) or sent/partial/completed (line edits
  // fork a revision, gated by the same price-approval mechanism) — only
  // cancelled/superseded is permanently read-only.
  const canWrite = canWriteMasters(profile?.role) && ["draft", "sent", "partial", "completed"].includes(po.status);
  // A8: Admin / Founder delete; a Team Lead requests (only while no request is open).
  const deleteMode = poDeleteMode(profile?.role, po);
  const canDelete = !!deleteMode && !(deleteMode === "request" && po.delete_requested_at);
  const { data: requester } = po.delete_requested_by
    ? await supabase.from("profiles").select("full_name").eq("id", po.delete_requested_by).maybeSingle()
    : { data: null };

  let currentRevisionId: string | null = null;
  if (po.superseded_by) {
    const rootId = po.root_po_id ?? po.id;
    const { data: lineage } = await supabase
      .from("purchase_orders")
      .select("id, superseded_by")
      .or(`id.eq.${rootId},root_po_id.eq.${rootId}`);
    currentRevisionId = (lineage ?? []).find((r) => r.superseded_by === null)?.id ?? null;
  }

  const [{ data: lines }, components, vendorsAll, { data: projects }, vcs, customers, lastRates, { data: mySignatures }, mpnRows] =
    await Promise.all([
      supabase.from("po_lines").select("*").eq("po_id", id).order("created_at"),
      getComponents(finance),
      getVendors(),
      supabase.from("projects").select("id, project_no, customer_id").order("project_no"),
      readAll((f, t) => supabase.from("vendor_components").select(finance ? "component_id, price, vendor_id" : "component_id, vendor_id").order("vendor_id").order("component_id").range(f, t).returns<{ component_id: string; vendor_id: string; price?: number | null }[]>()),
      getCustomers(),
      finance ? readAll((f, t) => supabase.from("v_last_component_rate").select("component_id, rate").order("component_id").range(f, t)) : Promise.resolve([] as { component_id: string | null; rate: number | null }[]),
      profile ? supabase.from("signatures").select("id, label, method, image_data_url, is_default").eq("user_id", profile.id).order("is_default", { ascending: false }) : Promise.resolve({ data: [] }),
      readAll((f, t) => supabase.from("component_mpns").select("id, component_id, mpn, status").order("id").range(f, t)),
    ]);
  // MPN per PO line (A1): a line may name one of its part code's approved MPNs.
  const mpnLabel = new Map(mpnRows.map((m) => [m.id, m.mpn]));
  const mpnsByComponent: Record<string, { id: string; mpn: string }[]> = {};
  for (const m of [...mpnRows].sort((a, b) => a.mpn.localeCompare(b.mpn))) {
    if (m.status === "active") (mpnsByComponent[m.component_id] ??= []).push({ id: m.id, mpn: m.mpn });
  }
  const signingState = await getSigningState("po", id, po.created_by, profile?.id ?? null);
  const inProgress = ["draft", "pending_signature"].includes(po.status);
  const isBackfill = !signingState.fullySigned && !inProgress;
  // Consumables POs: consumables vendors and consumable components only. Normal
  // POs: any vendor, never a consumable (the database refuses new ones too).
  const vendors = vendorsAll.filter((v) => v.is_active && (!isConsumables || v.is_consumables_vendor));
  const isConsumable = (c: { is_consumable?: boolean | null }) => !!c.is_consumable;
  const pickerComponents = (components ?? []).filter((c) => isConsumable(c) === isConsumables);
  const lastRateByComponent: Record<string, number> = {};
  for (const r of lastRates ?? []) {
    if (r.component_id && r.rate != null) lastRateByComponent[r.component_id] = Number(r.rate);
  }

  const compLabel = new Map((components ?? []).map((c) => [c.id, `${c.component_no} — ${c.name}`]));
  const vName = new Map((vendorsAll ?? []).map((v) => [v.id, v.name]));
  const custName = new Map((customers ?? []).map((c) => [c.id, c.name]));

  // vendor suggestions per component (who supplies it + price)
  const suggestions: Record<string, { vendor: string; price: number | null }[]> = {};
  for (const vc of vcs ?? []) {
    (suggestions[vc.component_id] ??= []).push({ vendor: vName.get(vc.vendor_id) ?? "—", price: finance ? vc.price ?? null : null });
  }

  // components tagged to this PO's vendor — narrows the "Add line" picker by default
  const vendorComponentIds = po.vendor_id
    ? [...new Set((vcs ?? []).filter((vc) => vc.vendor_id === po.vendor_id).map((vc) => vc.component_id))]
    : [];

  const lineRows = (lines ?? []).map((l) => ({
    id: l.id,
    component_id: l.component_id,
    component_label: l.component_id ? compLabel.get(l.component_id) ?? "—" : "—",
    mpn_id: l.mpn_id,
    mpn_label: l.mpn_id ? mpnLabel.get(l.mpn_id) ?? null : null,
    project_id: l.project_id,
    qty_ordered: l.qty_ordered,
    qty_received: l.qty_received,
    rate: finance ? l.rate : null,
    amount: finance ? l.amount : null,
    expected_date: l.expected_date,
    line_status: l.line_status,
    approval_status: l.approval_status,
    rejection_reason: l.rejection_reason,
  }));

  const pricesApproved = lineRows.every((l) => l.approval_status === "approved");
  // The print page enforces BOTH gates server-side; mirror them here so the
  // button never offers a print the destination would refuse. A full Admin
  // can print before it is fully signed (the copy is marked unsigned).
  const printable = pricesApproved && (signingState.fullySigned || canManageUsers(profile));

  // What the "not ready to print" dialog shows. Naming the people is the point
  // — a count of missing signatures doesn't tell anyone who to chase.
  const printApprovalBlock = pricesApproved
    ? null
    : {
        lines: lineRows.filter((l) => l.approval_status !== "approved").map((l) => l.component_label),
        // Slot 2's owner is the configured PO approver: both read
        // approval_rights at approver_order = 2, the same row canApprovePoLine
        // checks, so this is the same person rather than a coincidence.
        approverName: signingState.slots.find((s) => s.slot === 2)?.signerName ?? null,
      };
  const printSignatureSteps = signingState.slots.map((s) => ({
    slot: s.slot,
    signerName: s.signerName,
    role: s.slot === 1 ? "raised this PO" : `approver ${s.slot - 1}`,
    isSigned: s.isSigned,
  }));

  return (
    <div>
      <Link href={basePath} className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> {isConsumables ? "All consumables POs" : "All purchase orders"}
      </Link>
      <PageHeader
        title={po.po_no}
        description={po.vendor_id ? vName.get(po.vendor_id) ?? undefined : "no vendor yet"}
        action={
          <div className="flex items-center gap-3">
            <Badge variant="secondary">{po.status}</Badge>
            <PrintPoButton
              poId={id}
              ready={printable}
              approval={printApprovalBlock}
              steps={printSignatureSteps}
            />
            {signingState.canSignNow && isBackfill && (
              <DocumentSignButton
                documentId={id}
                signatures={mySignatures ?? []}
                signAction={backfillPoSignature}
                label="Sign (for the record)"
                description="This PO was already sent before digital signatures existed — add your signature for the record. It won't change its status."
              />
            )}
            {signingState.canSignNow && !isBackfill && (
              <DocumentSignButton
                documentId={id}
                signatures={mySignatures ?? []}
                signAction={signPo}
                label={signingState.nextSlot === 1 ? "Sign & Send" : "Sign"}
                description={
                  signingState.nextSlot === 1
                    ? "Signing as the creator sends this PO — unless further approvers are configured, in which case it waits for their signature too."
                    : "Your signature is required to send this PO."
                }
              />
            )}
            {canDelete && deleteMode && (
              <DeletePoButton poId={id} poNo={po.po_no} isRevisioned={po.revision_no > 0 || po.superseded_by !== null} mode={deleteMode} />
            )}
          </div>
        }
      />

      {!signingState.fullySigned && !signingState.canSignNow && !isBackfill && (
        <p className="mb-4 text-sm text-muted-foreground">
          Awaiting signature from {signingState.nextSignerName ?? "the next signer"} before this PO can be sent.
        </p>
      )}

      {po.delete_requested_at && (
        <PoDeleteRequestBanner
          poId={id}
          requestedBy={requester?.full_name ?? null}
          reason={po.delete_request_reason}
          canDecide={canDecidePoDelete(profile?.role)}
        />
      )}

      {po.superseded_by && (
        <div className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          This PO has been superseded by a newer revision.
          {currentRevisionId && (
            <>
              {" "}
              <Link href={`${basePath}/${currentRevisionId}`} className="font-medium underline">
                View current revision
              </Link>
            </>
          )}
        </div>
      )}

      <Card>
        <CardContent className="p-5">
          <PoEditor
            poId={id}
            header={{
              po_no: po.po_no,
              vendor_id: po.vendor_id,
              po_date: po.po_date,
              status: po.status,
              delivery_terms: po.delivery_terms,
              payment_terms: po.payment_terms,
              freight_terms: po.freight_terms,
              gst_percent: Number(po.gst_percent ?? 18),
              delivery_address: po.delivery_address,
              terms_conditions: po.terms_conditions,
            }}
            lines={lineRows}
            components={pickerComponents}
            mpnsByComponent={mpnsByComponent}
            vendors={vendors ?? []}
            projects={isConsumables ? [] : (projects ?? []).map((p) => ({ id: p.id, label: projectLabel({ project_no: p.project_no, customer_name: p.customer_id ? custName.get(p.customer_id) ?? null : null }) }))}
            stockOnly={isConsumables}
            suggestions={suggestions}
            lastRateByComponent={lastRateByComponent}
            vendorComponentIds={vendorComponentIds}
            vendorName={po.vendor_id ? vName.get(po.vendor_id) ?? null : null}
            canWrite={canWrite}
            canSeeFinancials={finance}
          />
        </CardContent>
      </Card>
    </div>
  );
}
