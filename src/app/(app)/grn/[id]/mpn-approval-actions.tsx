"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Check, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog } from "@/components/ui/dialog";
import { decideGrnMpn } from "../actions";

/**
 * Approve / reject the MPN on a GRN line that's waiting for it (A1, 0119).
 * Approving inwards the line (once the GRN is signed); rejecting needs a
 * reason and removes the line — nothing was inwarded.
 */
export function MpnApprovalActions({ grnId, lineId, summary }: { grnId: string; lineId: string; summary: string }) {
  const router = useRouter();
  const [busy, setBusy] = React.useState<"approve" | "reject" | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const [rejecting, setRejecting] = React.useState(false);
  const [reason, setReason] = React.useState("");

  async function decide(decision: "approve" | "reject") {
    setBusy(decision);
    setError(null);
    const fd = new FormData();
    fd.set("grn_id", grnId);
    fd.set("line_id", lineId);
    fd.set("decision", decision);
    fd.set("reason", reason);
    const res = await decideGrnMpn(fd);
    setBusy(null);
    if (res?.error) { setError(res.error); return; }
    setRejecting(false);
    router.refresh();
  }

  return (
    <div className="flex flex-col items-start gap-1">
      <div className="flex gap-1">
        <Button size="sm" variant="secondary" loading={busy === "approve"} onClick={() => decide("approve")}>
          <Check className="size-3.5" /> Approve MPN
        </Button>
        <Button size="sm" variant="outline" className="text-destructive" onClick={() => { setError(null); setRejecting(true); }}>
          <X className="size-3.5" /> Reject
        </Button>
      </div>
      {error && !rejecting && <span className="text-xs text-red-700">{error}</span>}
      <Dialog
        open={rejecting}
        onClose={() => setRejecting(false)}
        title="Reject MPN"
        description={`${summary} — the line is removed and nothing is inwarded. The receiver is told why.`}
      >
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label>Reason</Label>
            <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Not an approved manufacturer for this part" />
          </div>
          {error && <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setRejecting(false)}>Cancel</Button>
            <Button type="button" variant="destructive" loading={busy === "reject"} disabled={!reason.trim()} onClick={() => decide("reject")}>
              Reject and remove line
            </Button>
          </div>
        </div>
      </Dialog>
    </div>
  );
}
