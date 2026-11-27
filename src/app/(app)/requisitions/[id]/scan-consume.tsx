"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { MinusCircle, ScanLine } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent } from "@/components/ui/card";
import { QrScanner } from "@/components/qr-scanner";
import { resolveLot, consumeLot, type ResolvedLot } from "../../inventory/actions";

/**
 * Scan a lot's QR (or type its code) and consume it straight into this
 * requisition's project. For stock requisitions (no project) this is
 * admin-only and a reason is required — see `consumeLot`.
 */
export function ScanConsume({
  requisitionId,
  projectId,
  projectNo,
  requireReason,
  requiredByComponent,
  requiredMpnsByComponent = {},
}: {
  requisitionId: string;
  projectId: string | null;
  projectNo: string | null;
  requireReason: boolean;
  requiredByComponent: Record<string, number>;
  /** A2: when every line for a part names an MPN, the scan must take one of these. */
  requiredMpnsByComponent?: Record<string, string[]>;
}) {
  const router = useRouter();
  const [lot, setLot] = React.useState<ResolvedLot | null>(null);
  const [qty, setQty] = React.useState(0);
  // Locked to what's still outstanding when the part is on the requisition;
  // typed in (up to what's available in the box) when it isn't.
  const [qtyLocked, setQtyLocked] = React.useState(true);
  const [qtyNote, setQtyNote] = React.useState<string | null>(null);
  const [reason, setReason] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const [pending, setPending] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [mpnId, setMpnId] = React.useState("");

  // A2: the MPNs this box can give for this project, narrowed to what the
  // requisition asks for when its lines name an MPN.
  const requiredMpns = lot?.component_id ? requiredMpnsByComponent[lot.component_id] : undefined;
  const mpnChoices = (lot?.mpns ?? []).filter((m) => !requiredMpns || requiredMpns.includes(m.id));
  const chosenMpn = mpnChoices.find((m) => m.id === mpnId);
  // A pick is needed when the box mixes MPNs, or the requisition names one.
  const mpnNeeded = !!lot && ((lot.mpns ?? []).length > 1 || !!requiredMpns);
  const cap = chosenMpn ? Math.min(chosenMpn.available, lot?.available_qty ?? 0) : lot?.available_qty ?? 0;

  function pickMpn(id: string) {
    setMpnId(id);
    if (lot) applyQty(lot, id);
  }

  async function handleDetect(code: string) {
    setPending(true);
    setError(null);
    setNotice(null);
    setLot(null);
    const res = await resolveLot(code, projectId);
    setPending(false);
    if (res.error) { setError(res.error); return; }
    const resolved = res.lot ?? null;
    setLot(resolved);
    setReason("");
    setMpnId("");

    if (!resolved) { setQtyLocked(true); setQty(0); setQtyNote(null); return; }

    const req = resolved.component_id ? requiredMpnsByComponent[resolved.component_id] : undefined;
    const choices = resolved.mpns.filter((m) => !req || req.includes(m.id));
    if (req && choices.length === 0) {
      setQtyLocked(true);
      setQty(0);
      setQtyNote("This box doesn't hold the MPN this requisition asks for — scan another box.");
      return;
    }
    // One possible MPN: take it without asking.
    const only = choices.length === 1 ? choices[0].id : "";
    setMpnId(only);
    applyQty(resolved, only);
  }

  /** Quantity rules for a scanned box — against one MPN's stock once it's picked. */
  function applyQty(resolved: ResolvedLot, mpn: string) {
    setQtyLocked(true);
    // available_qty is what this project may take from the box: its own
    // reservation inside it plus the box's open stock. Stock reserved for
    // another project is already left out by resolveLot.
    const m = mpn ? resolved.mpns.find((x) => x.id === mpn) : undefined;
    const available = m ? Math.min(m.available, resolved.available_qty) : resolved.available_qty;
    const onRequisition = !!resolved.component_id && resolved.component_id in requiredByComponent;
    const required = onRequisition ? requiredByComponent[resolved.component_id!] : 0;

    if (available <= 0) {
      setQty(0);
      setQtyNote(
        resolved.project_no && resolved.project_no !== projectNo
          ? `Reserved for project ${resolved.project_no} — can't consume here.`
          : "Nothing available in this box.",
      );
    } else if (!onRequisition) {
      setQty(0);
      setQtyLocked(false);
      setQtyNote(`Not on this requisition — enter the qty to consume (up to ${available} available in this box).`);
    } else if (required <= 0) {
      setQty(0);
      setQtyNote("Nothing outstanding for this component on this requisition.");
    } else {
      setQty(Math.min(required, available));
      setQtyNote(
        available < required
          ? `Only ${available} available in this box — ${required} still needed overall.`
          : null,
      );
    }
  }

  async function handleConsume() {
    if (!lot || qty <= 0) return;
    setBusy(true);
    setError(null);
    const fd = new FormData();
    fd.set("lot_id", lot.id);
    fd.set("qty", String(qty));
    fd.set("requisition_id", requisitionId);
    if (projectId) fd.set("project_id", projectId);
    if (reason.trim()) fd.set("note", reason.trim());
    if (mpnId) fd.set("mpn_id", mpnId);
    const res = await consumeLot(fd);
    setBusy(false);
    if (res?.error) { setError(res.error); return; }
    setNotice(
      res?.released
        ? `Consumed ${qty}. ${res.released} reserved for this project was no longer needed and went back to open inventory.`
        : `Consumed ${qty}.`,
    );
    setLot(null);
    setQty(0);
    setQtyNote(null);
    setReason("");
    setMpnId("");
    router.refresh();
  }

  return (
    <Card>
      <CardContent className="space-y-4 p-5">
        <p className="flex items-center gap-1.5 text-sm font-medium">
          <ScanLine className="size-4 text-muted-foreground" />
          Scan to consume {projectId ? `— project ${projectNo}` : "from stock"}
        </p>

        <QrScanner onDetect={handleDetect} pending={pending} />

        {error && <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
        {notice && <p className="rounded-md bg-green-50 px-3 py-2 text-sm text-green-800">{notice}</p>}

        {lot && (
          <div className="space-y-3 rounded-lg border border-border p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div>
                <p className="font-semibold">{lot.component_label}</p>
                <p className="font-mono text-xs text-muted-foreground">{lot.lot_code}</p>
                {lot.available_qty <= 0 && lot.project_no && lot.project_no !== projectNo && (
                  <p className="mt-1 text-xs text-amber-600">Reserved for project {lot.project_no}</p>
                )}
              </div>
              <div className="text-right">
                <p className="text-xs uppercase tracking-wide text-muted-foreground">Available</p>
                <p className="text-xl font-semibold">{lot.available_qty}</p>
                {lot.reserved_qty > 0 && (
                  <p className="text-xs text-muted-foreground">
                    {lot.reserved_qty} reserved for this project + {lot.open_qty} open
                  </p>
                )}
              </div>
            </div>
            {mpnNeeded && mpnChoices.length > 0 && (
              <div className="space-y-1.5">
                <Label className="block text-xs">MPN being taken{requiredMpns ? " (as the requisition asks)" : " — this box holds more than one"}</Label>
                <div className="flex flex-wrap gap-2">
                  {mpnChoices.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => pickMpn(m.id)}
                      className={`rounded-md border px-2.5 py-1.5 text-sm ${mpnId === m.id ? "border-primary bg-primary/10 font-medium" : "border-border"}`}
                    >
                      {m.mpn} <span className="text-xs text-muted-foreground">· {m.available} here</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-end">
              <div className="w-full sm:w-28">
                <Label className="mb-1 block text-xs">Qty to consume</Label>
                {qtyLocked ? (
                  <Input type="number" value={qty} readOnly disabled className="bg-muted" />
                ) : (
                  <Input
                    type="number"
                    step="any"
                    min="0"
                    max={cap}
                    value={qty || ""}
                    onChange={(e) => setQty(Math.min(Math.max(Number(e.target.value) || 0, 0), cap))}
                    autoFocus
                  />
                )}
              </div>
              {requireReason && (
                <div className="w-full sm:min-w-[200px] sm:flex-1">
                  <Label className="mb-1 block text-xs">Reason</Label>
                  <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="R&D, sample showing…" />
                </div>
              )}
              <Button className="w-full sm:w-auto" loading={busy} disabled={qty <= 0 || (mpnNeeded && mpnChoices.length > 0 && !mpnId)} onClick={handleConsume}>
                <MinusCircle className="size-4" /> Consume
              </Button>
            </div>
            {qtyNote && <p className="text-xs text-amber-600">{qtyNote}</p>}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
