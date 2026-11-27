import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft, Printer } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { getProfile, canSeeFinancials } from "@/lib/auth";
import { canDownloadReports } from "@/lib/roles";
import { movementMpnLabels } from "@/lib/server/movement-mpns";
import { DownloadExcelButton } from "@/components/download-excel-button";
import { getCustomers } from "@/lib/masters-data";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { buttonVariants } from "@/components/ui/button";
import { QrCode } from "@/components/qr-code";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { MobileRowCard } from "@/components/ui/mobile-row-card";
import { formatNumber, formatDate, formatINR, projectLabel } from "@/lib/utils";
import { LotActions } from "./lot-actions";
import { ReverseConsumptionButton } from "./reverse-consumption-button";

const MOVE_LABEL: Record<string, string> = {
  receipt: "Receipt", issue: "Issue", adjustment: "Adjustment", transfer: "Transfer", return: "Return",
};

const REF_LABEL: Record<string, string> = {
  requisition_block: "reserved", auto_release: "auto-released", unissue: "unissued",
};

const RELEASE_REFS = new Set(["auto_release", "unissue"]);

/** An empty slice whose last movement was a release was handed back, not used up. */
function statusLabel(status: string, qty: number, isSlice: boolean, lastRef: string | null | undefined) {
  if (isSlice && qty <= 0 && lastRef && RELEASE_REFS.has(lastRef)) return "Returned to open inventory";
  return status;
}

export default async function LotDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const profile = await getProfile();
  const finance = canSeeFinancials(profile?.role);
  const canManage = profile?.role === "admin" || profile?.role === "team_lead" || profile?.role === "inventory_admin";
  const isAdmin = profile?.role === "admin";
  const supabase = await createClient();

  const { data: lot } = await supabase.from("inventory_lots").select("*").eq("id", id).single();
  if (!lot) notFound();

  const [{ data: comp }, { data: vendor }, { data: project }, { data: moves }, { data: projects }, { data: parentLot }, customers, { data: mpnRows }, { data: sourceLot }, { data: slices }, { data: lotRate }] =
    await Promise.all([
      lot.component_id ? supabase.from("components").select("component_no, name").eq("id", lot.component_id).maybeSingle() : Promise.resolve({ data: null }),
      lot.vendor_id ? supabase.from("vendors").select("name").eq("id", lot.vendor_id).maybeSingle() : Promise.resolve({ data: null }),
      lot.project_id ? supabase.from("projects").select("project_no, customer_id").eq("id", lot.project_id).maybeSingle() : Promise.resolve({ data: null }),
      supabase.from("stock_movements").select("*").eq("lot_id", id).order("performed_at", { ascending: false }),
      supabase.from("projects").select("id, project_no, customer_id").order("project_no"),
      lot.parent_lot_id ? supabase.from("inventory_lots").select("id, lot_code").eq("id", lot.parent_lot_id).maybeSingle() : Promise.resolve({ data: null }),
      getCustomers(),
      // A box can genuinely hold more than one MPN mixed together. The
      // breakdown is what this lot still holds (0116): consuming takes MPNs
      // off it and a reserved slice carries its own share.
      supabase.from("inventory_lot_mpns").select("qty, component_mpns(mpn)").eq("lot_id", id).gt("qty", 0).order("qty", { ascending: false }),
      lot.source_lot_id ? supabase.from("inventory_lots").select("id, lot_code").eq("id", lot.source_lot_id).maybeSingle() : Promise.resolve({ data: null }),
      supabase.from("inventory_lots").select("id, lot_code, qty_on_hand, status, project_id, created_at").eq("source_lot_id", id).order("created_at"),
      finance ? supabase.from("v_lot_rates").select("rate").eq("lot_id", id).maybeSingle() : Promise.resolve({ data: null }),
    ]);
  const isBox = !!lot.container_no;
  const isSlice = !!lot.source_lot_id;

  const sliceIds = (slices ?? []).map((s) => s.id);
  const { data: sliceMoves } = sliceIds.length
    ? await supabase.from("stock_movements").select("lot_id, reference_type, performed_at").in("lot_id", sliceIds).order("performed_at", { ascending: false })
    : { data: [] };
  const lastRefBySlice = new Map<string, string | null>();
  for (const m of sliceMoves ?? []) if (m.lot_id && !lastRefBySlice.has(m.lot_id)) lastRefBySlice.set(m.lot_id, m.reference_type);

  const mpnLabel = (r: { component_mpns: unknown }) => {
    const mpnRow = r.component_mpns as { mpn: string } | { mpn: string }[] | null;
    return (Array.isArray(mpnRow) ? mpnRow[0]?.mpn : mpnRow?.mpn) ?? "—";
  };
  const mpnBreakdown = (mpnRows ?? []).map((r) => ({ label: mpnLabel(r), qty: Number(r.qty ?? 0) }));
  // A6: stock received without an MPN (or a stock-take gain on a mixed box)
  // is shown as such rather than silently left out.
  const unspecifiedQty = Math.max(Number(lot.qty_on_hand ?? 0) - mpnBreakdown.reduce((s, m) => s + m.qty, 0), 0);
  if (unspecifiedQty > 1e-6) mpnBreakdown.push({ label: "MPN: unspecified", qty: unspecifiedQty });

  // A box: the MPNs reserved for projects inside it, summed over its slices.
  const liveSliceIds = (slices ?? []).filter((s) => Number(s.qty_on_hand ?? 0) > 0).map((s) => s.id);
  const { data: reservedMpnRows } = liveSliceIds.length
    ? await supabase.from("inventory_lot_mpns").select("qty, component_mpns(mpn)").in("lot_id", liveSliceIds).gt("qty", 0)
    : { data: [] };
  const reservedByMpn = new Map<string, number>();
  for (const r of reservedMpnRows ?? []) reservedByMpn.set(mpnLabel(r), (reservedByMpn.get(mpnLabel(r)) ?? 0) + Number(r.qty ?? 0));
  const reservedMpnBreakdown = [...reservedByMpn].map(([label, qty]) => ({ label, qty })).sort((a, b) => b.qty - a.qty);

  // Every MPN this component has ever been registered under, plus how much of
  // each is in stock across ALL of its lots (not just this one, open and
  // reserved alike) — so opening any single lot shows the full picture for
  // its WPC.
  const [{ data: allMpnsForComponent }, { data: allMpnQtyRows }] = lot.component_id
    ? await Promise.all([
        supabase.from("component_mpns").select("id, mpn").eq("component_id", lot.component_id).order("mpn"),
        supabase
          .from("inventory_lot_mpns")
          .select("mpn_id, qty, inventory_lots!inner(component_id)")
          .eq("inventory_lots.component_id", lot.component_id),
      ])
    : [{ data: [] }, { data: [] }];
  const receivedByMpn = new Map<string, number>();
  for (const r of allMpnQtyRows ?? []) {
    receivedByMpn.set(r.mpn_id, (receivedByMpn.get(r.mpn_id) ?? 0) + Number(r.qty ?? 0));
  }
  const allMpnsBreakdown = (allMpnsForComponent ?? [])
    .map((m) => ({ id: m.id, label: m.mpn, qty: receivedByMpn.get(m.id) ?? 0 }))
    .sort((a, b) => b.qty - a.qty || a.label.localeCompare(b.label));

  const issueMoveIds = (moves ?? []).filter((m) => m.movement_type === "issue").map((m) => m.id);
  const { data: reversals } = isAdmin && issueMoveIds.length
    ? await supabase.from("stock_movements").select("reference_id").eq("reference_type", "consumption_reversal").in("reference_id", issueMoveIds)
    : { data: [] };
  const reversedIds = new Set((reversals ?? []).map((r) => r.reference_id));
  // A3: the MPN(s) each ledger entry moved.
  const moveMpn = await movementMpnLabels(supabase, (moves ?? []).map((m) => m.id));
  const canExport = canDownloadReports(profile?.role);
  const ledgerExport = (moves ?? []).map((m) => [
    formatDate(m.performed_at),
    MOVE_LABEL[m.movement_type] ?? m.movement_type,
    Number(m.qty),
    moveMpn.get(m.id) ?? "",
    m.project_id ? projNoText(m.project_id) : "",
    m.reference_type ? (REF_LABEL[m.reference_type] ?? m.reference_type) : "",
  ]);
  function projNoText(pid: string) {
    const p = (projects ?? []).find((x) => x.id === pid);
    return p ? p.project_no : "";
  }

  const custName = new Map(customers.map((c) => [c.id, c.name]));
  const projectsWithCustomer = (projects ?? []).map((p) => ({ ...p, customer_name: p.customer_id ? custName.get(p.customer_id) ?? null : null }));
  const projNo = new Map(projectsWithCustomer.map((p) => [p.id, projectLabel(p)]));
  const projectDisplay = project ? projectLabel({ project_no: project.project_no, customer_name: project.customer_id ? custName.get(project.customer_id) ?? null : null }) : undefined;

  return (
    <div>
      <Link href={lot.component_id ? `/inventory/${lot.component_id}` : "/inventory"} className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> {comp ? `${comp.component_no} lots` : "Inventory"}
      </Link>
      <PageHeader
        title={comp ? `${comp.component_no} — ${comp.name}` : "Lot"}
        description={lot.lot_code}
        action={
          isSlice ? undefined : (
            <Link href={`/inventory/stickers?lots=${lot.id}`} className={buttonVariants({ variant: "outline" })}>
              Print sticker
            </Link>
          )
        }
      />

      <div className="mb-6 grid grid-cols-1 gap-6 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardContent className="grid grid-cols-2 gap-4 p-5 text-sm sm:grid-cols-3">
            <Info label="On hand" value={formatNumber(lot.qty_on_hand)} />
            <Info label="Initial" value={formatNumber(lot.qty_initial)} />
            <Info label="Status" value={statusLabel(lot.status, Number(lot.qty_on_hand ?? 0), isSlice, moves?.[0]?.reference_type)} />
            {lot.jw_stage && <Info label="Job-work stage" value={lot.jw_stage === "raw" ? "Raw (needs job work)" : "Completed"} />}
            {isBox && <Info label="Box" value={lot.container_no} />}
            <Info label="Location" value={lot.location} />
            <Info label="Vendor" value={vendor?.name} />
            <Info label="Project" value={projectDisplay} />
            {finance && <Info label="Unit cost" value={formatINR(lotRate?.rate ?? null)} />}
            <Info label="Received" value={formatDate(lot.created_at)} />
          </CardContent>
        </Card>
        {/*
          The QR still encodes the bare lot code — the scanner hands whatever it
          reads straight to exact-match lookups (traceability, and consuming
          against a requisition), so the payload must not become a URL. Only the
          card around it links anywhere. The "View traceability" line is there
          because a QR image gives no hint that it is pressable.
        */}
        {isSlice ? (
          <Card>
            <CardContent className="flex flex-col justify-center gap-2 p-5 text-sm">
              <p className="font-medium">No sticker of its own</p>
              <p className="text-muted-foreground">
                This stock is reserved{projectDisplay ? ` for ${projectDisplay}` : ""} inside lot{" "}
                {sourceLot ? (
                  <Link href={`/inventory/lots/${sourceLot.id}`} className="font-mono text-primary hover:underline">{sourceLot.lot_code}</Link>
                ) : "—"}
                . Scan that lot&apos;s sticker to consume it.
              </p>
            </CardContent>
          </Card>
        ) : (
        <Card>
          <Link
            href={`/traceability/${lot.lot_code}`}
            className="group flex flex-col items-center gap-2 p-5"
          >
            <QrCode value={lot.lot_code} size={140} />
            <p className="font-mono text-[11px] text-muted-foreground">{lot.lot_code}</p>
            <p className="text-sm font-medium text-primary group-hover:underline">
              View traceability →
            </p>
          </Link>
        </Card>
        )}
      </div>

      {(mpnBreakdown.length > 0 || reservedMpnBreakdown.length > 0 || allMpnsBreakdown.length > 0) && (
        <Card className="mb-6">
          <CardContent className="space-y-4 p-5">
            {mpnBreakdown.length > 0 && (
              <div>
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {isSlice ? "Reserved here" : reservedMpnBreakdown.length > 0 ? "Open in this box" : isBox ? "In this box" : "In this lot"}
                </p>
                <div className="flex flex-wrap gap-2">
                  {mpnBreakdown.map((m) => (
                    <Badge key={m.label} variant="secondary">{m.label} × {formatNumber(m.qty)}</Badge>
                  ))}
                </div>
              </div>
            )}
            {reservedMpnBreakdown.length > 0 && (
              <div>
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Reserved for projects inside this box</p>
                <div className="flex flex-wrap gap-2">
                  {reservedMpnBreakdown.map((m) => (
                    <Badge key={m.label} variant="outline">{m.label} × {formatNumber(m.qty)}</Badge>
                  ))}
                </div>
              </div>
            )}
            {allMpnsBreakdown.length > 0 && (
              <div>
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-muted-foreground">All MPNs for this component</p>
                <div className="flex flex-wrap gap-2">
                  {allMpnsBreakdown.map((m) => (
                    <Badge key={m.id} variant={m.qty > 0 ? "secondary" : "outline"}>
                      {m.label}{m.qty > 0 ? ` × ${formatNumber(m.qty)}` : " — none in stock"}
                    </Badge>
                  ))}
                </div>
                <p className="mt-2 text-xs text-muted-foreground">In stock across every lot of this component, not just this one — open and reserved alike.</p>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {parentLot && (
        <p className="mb-4 text-sm text-muted-foreground">
          Completed via job work from raw lot{" "}
          <Link href={`/inventory/lots/${parentLot.id}`} className="font-mono text-primary hover:underline">{parentLot.lot_code}</Link>.
        </p>
      )}

      {(slices ?? []).length > 0 && (
        <>
          <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted-foreground">Reserved inside this lot</h2>
          <Card className="mb-8"><CardContent className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Reserved part</TableHead>
                  <TableHead>Project</TableHead>
                  <TableHead>Qty</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(slices ?? []).map((sl) => (
                  <TableRow key={sl.id}>
                    <TableCell className="font-mono text-xs">
                      <Link href={`/inventory/lots/${sl.id}`} className="text-primary hover:underline">{sl.lot_code}</Link>
                    </TableCell>
                    <TableCell className="text-muted-foreground">{sl.project_id ? projNo.get(sl.project_id) ?? "—" : "—"}</TableCell>
                    <TableCell>{formatNumber(sl.qty_on_hand)}</TableCell>
                    <TableCell className="text-muted-foreground">
                      {statusLabel(sl.status, Number(sl.qty_on_hand ?? 0), true, lastRefBySlice.get(sl.id))}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent></Card>
        </>
      )}

      <h2 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted-foreground">Actions</h2>
      <Card className="mb-8"><CardContent className="p-5">
        <LotActions lotId={id} qtyOnHand={Number(lot.qty_on_hand ?? 0)} canManage={canManage} />
      </CardContent></Card>

      <div className="mb-3 flex items-center justify-between gap-2">
        <h2 className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Ledger (immutable)</h2>
        {canExport && (moves ?? []).length > 0 && (
          <DownloadExcelButton
            label="Export ledger"
            filename={`ledger-${lot.lot_code}.xlsx`}
            sheetName="Ledger"
            headers={["When", "Movement", "Qty", "MPN", "Project", "Ref"]}
            rows={ledgerExport}
            colWidths={[14, 12, 10, 28, 18, 16]}
          />
        )}
      </div>
      {(moves ?? []).length === 0 ? (
        <p className="py-6 text-center text-muted-foreground">No movements.</p>
      ) : (
        <>
          <div className="hidden sm:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>When</TableHead>
                  <TableHead>Movement</TableHead>
                  <TableHead>Qty</TableHead>
                  <TableHead>MPN</TableHead>
                  <TableHead>Project</TableHead>
                  <TableHead>Ref</TableHead>
                  <TableHead className="w-10" />
                  {isAdmin && <TableHead className="w-10" />}
                </TableRow>
              </TableHeader>
              <TableBody>
                {(moves ?? []).map((m) => {
                  const reversible = m.movement_type === "issue" && m.reference_type !== "job_work" && !reversedIds.has(m.id);
                  return (
                    <TableRow key={m.id}>
                      <TableCell className="text-muted-foreground">{formatDate(m.performed_at)}</TableCell>
                      <TableCell><Badge variant={m.movement_type === "issue" ? "warning" : "secondary"}>{MOVE_LABEL[m.movement_type] ?? m.movement_type}</Badge></TableCell>
                      <TableCell className={Number(m.qty) < 0 ? "text-red-600" : "text-green-700"}>{Number(m.qty) > 0 ? "+" : ""}{formatNumber(m.qty)}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">{moveMpn.get(m.id) ?? "—"}</TableCell>
                      <TableCell className="text-muted-foreground">{m.project_id ? projNo.get(m.project_id) ?? "—" : "—"}</TableCell>
                      <TableCell className="text-muted-foreground">
                        {m.reference_type === "requisition" && m.reference_id
                          ? <Link href={`/requisitions/${m.reference_id}`} className="text-primary hover:underline">requisition</Link>
                          : m.reference_type ? (REF_LABEL[m.reference_type] ?? m.reference_type) : "—"}
                      </TableCell>
                      <TableCell>
                        {/* A7: a sticker for just this transaction's quantity (e.g. 1,000 cut from a 5,000 reel). */}
                        <Link href={`/inventory/stickers?movement=${m.id}`} aria-label="Print label for this transaction" title="Print label for this transaction"
                          className={buttonVariants({ variant: "ghost", size: "icon" })}>
                          <Printer className="size-4" />
                        </Link>
                      </TableCell>
                      {isAdmin && <TableCell>{reversible && <ReverseConsumptionButton movementId={m.id} />}</TableCell>}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
          <div className="space-y-3 sm:hidden">
            {(moves ?? []).map((m) => {
              const reversible = m.movement_type === "issue" && m.reference_type !== "job_work" && !reversedIds.has(m.id);
              return (
                <MobileRowCard
                  key={m.id}
                  title={MOVE_LABEL[m.movement_type] ?? m.movement_type}
                  subtitle={formatDate(m.performed_at)}
                  badge={<Badge variant={m.movement_type === "issue" ? "warning" : "secondary"}>{m.reference_type ? (REF_LABEL[m.reference_type] ?? m.reference_type) : "—"}</Badge>}
                  fields={[
                    { label: "Qty", value: <span className={Number(m.qty) < 0 ? "text-red-600" : "text-green-700"}>{Number(m.qty) > 0 ? "+" : ""}{formatNumber(m.qty)}</span> },
                    ...(moveMpn.has(m.id) ? [{ label: "MPN", value: moveMpn.get(m.id)! }] : []),
                    { label: "Project", value: m.project_id ? projNo.get(m.project_id) ?? "—" : "—" },
                    { label: "Label", value: <Link href={`/inventory/stickers?movement=${m.id}`} className="text-primary hover:underline">Print label</Link> },
                    ...(isAdmin && reversible ? [{ label: "Action", value: <ReverseConsumptionButton movementId={m.id} /> }] : []),
                  ]}
                />
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}

function Info({ label, value }: { label: string; value: string | null | undefined }) {
  return (
    <div>
      <p className="text-xs uppercase tracking-wide text-muted-foreground">{label}</p>
      <p className="mt-0.5 font-medium">{value || "—"}</p>
    </div>
  );
}
