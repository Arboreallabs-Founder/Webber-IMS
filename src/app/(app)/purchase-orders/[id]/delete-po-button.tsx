"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { startNavProgress } from "@/components/navigation-progress";
import { Trash2, Check, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Dialog } from "@/components/ui/dialog";
import { removePO, decidePoDelete } from "../actions";

const CONFIRM_WORD = "DELETE";

/**
 * A8: delete (Admin / Founder) or request deletion (Team Lead). Deleting is
 * soft — the PO and its revisions are hidden and cancelled, and kept for the
 * audit trail with who deleted them and why.
 */
export function DeletePoButton({
  poId, poNo, isRevisioned, mode,
}: { poId: string; poNo: string; isRevisioned: boolean; mode: "delete" | "request" }) {
  const router = useRouter();
  const [open, setOpen] = React.useState(false);
  const [confirmText, setConfirmText] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [pending, setPending] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  function close() {
    setOpen(false);
    setConfirmText("");
    setReason("");
    setError(null);
  }

  async function onDelete() {
    setPending(true);
    setError(null);
    const fd = new FormData();
    fd.set("id", poId);
    fd.set("reason", reason);
    const res = await removePO(fd);
    setPending(false);
    if (res?.error) {
      setError(res.error);
      return;
    }
    if (res?.requested) {
      close();
      router.refresh();
      return;
    }
    startNavProgress();
    router.push("/purchase-orders");
  }

  const chain = isRevisioned ? `${poNo} and every other version in its revision history` : poNo;
  return (
    <>
      <Button variant="destructive" onClick={() => setOpen(true)}>
        <Trash2 className="size-4" /> {mode === "request" ? "Request deletion" : "Delete PO"}
      </Button>
      <Dialog
        open={open}
        onClose={close}
        title={mode === "request" ? "Request PO deletion" : "Delete purchase order"}
        description={
          mode === "request"
            ? `An Admin / Founder approves deleting ${chain}. Not possible once goods are received against it.`
            : `This removes ${chain} from every list and report. It is kept, with your reason, for the audit trail (Deleted POs). Not possible once goods are received against it.`
        }
      >
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label>Reason</Label>
            <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. Raised twice by mistake" />
          </div>
          {mode === "delete" && (
            <div className="space-y-1.5">
              <Label>
                Type <span className="font-mono font-semibold">{CONFIRM_WORD}</span> to confirm
              </Label>
              <Input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} autoComplete="off" />
            </div>
          )}
          {error && <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" variant="outline" onClick={close}>Cancel</Button>
            <Button
              type="button"
              variant="destructive"
              loading={pending}
              disabled={!reason.trim() || (mode === "delete" && confirmText !== CONFIRM_WORD)}
              onClick={onDelete}
            >
              {mode === "request" ? "Send request" : "Delete"}
            </Button>
          </div>
        </div>
      </Dialog>
    </>
  );
}

/** A8: the pending request, with Approve / Reject for an Admin / Founder. */
export function PoDeleteRequestBanner({
  poId, requestedBy, reason, canDecide,
}: { poId: string; requestedBy: string | null; reason: string | null; canDecide: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = React.useState<"approve" | "reject" | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  async function decide(decision: "approve" | "reject") {
    setBusy(decision);
    setError(null);
    const fd = new FormData();
    fd.set("id", poId);
    fd.set("decision", decision);
    const res = await decidePoDelete(fd);
    setBusy(null);
    if (res?.error) { setError(res.error); return; }
    startNavProgress();
    if (decision === "approve") router.push("/purchase-orders");
    else router.refresh();
  }

  return (
    <div className="mb-4 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
      <p>
        <span className="font-medium">Deletion requested</span>
        {requestedBy ? ` by ${requestedBy}` : ""}{reason ? `: ${reason}` : "."}
        {!canDecide && " Waiting for an Admin / Founder."}
      </p>
      {canDecide && (
        <div className="mt-2 flex gap-2">
          <Button size="sm" variant="destructive" loading={busy === "approve"} onClick={() => decide("approve")}>
            <Check className="size-3.5" /> Approve &amp; delete
          </Button>
          <Button size="sm" variant="outline" loading={busy === "reject"} onClick={() => decide("reject")}>
            <X className="size-3.5" /> Reject
          </Button>
        </div>
      )}
      {error && <p className="mt-2 text-xs text-red-700">{error}</p>}
    </div>
  );
}
