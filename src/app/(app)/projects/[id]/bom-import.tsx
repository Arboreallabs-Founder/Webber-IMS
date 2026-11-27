"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { Download, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { downloadSheet, readSheetRows } from "@/lib/xlsx-format";
import type { BomImportResult } from "./actions";

const HEADERS = ["Webber part code", "MPN", "Quantity", "Note"];

/** Header names accepted for each column (lower-cased, spaces/dots ignored). */
const COLUMN_ALIASES: Record<"part_code" | "mpn" | "qty" | "note", string[]> = {
  part_code: ["webberpartcode", "partcode", "wpc", "componentno", "webberpartno", "partno"],
  mpn: ["mpn", "manufacturerpartno", "manufacturerpartnumber", "mfrpartno"],
  qty: ["quantity", "qty", "requiredqty"],
  note: ["note", "notes", "description", "remarks"],
};
const norm = (s: string) => s.toLowerCase().replace(/[\s._-]/g, "");

/**
 * A5: "Download template" + "Import from Excel" on a draft project BOM.
 * The file is read in the browser; the server checks every row against the
 * masters. With any bad row nothing is saved — the rows are listed with
 * their row number and reason, and the user can fix the file or confirm
 * importing just the valid rows.
 */
export function BomImport({
  projectId,
  bomId,
  importAction,
  disabled,
}: {
  projectId: string;
  bomId: string;
  importAction: (fd: FormData) => Promise<BomImportResult>;
  disabled?: boolean;
}) {
  const router = useRouter();
  const fileRef = React.useRef<HTMLInputElement>(null);
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [check, setCheck] = React.useState<{ rows: string; fileName: string; rowErrors: { row: number; reason: string }[]; valid: number } | null>(null);

  async function send(rowsJson: string, skipInvalid: boolean, fileName: string) {
    const fd = new FormData();
    fd.set("project_id", projectId);
    fd.set("bom_id", bomId);
    fd.set("rows", rowsJson);
    if (skipInvalid) fd.set("skip_invalid", "1");
    setBusy(true);
    const res = await importAction(fd);
    setBusy(false);
    if (res?.error) { setError(res.error); return; }
    if ((res.imported ?? 0) === 0 && (res.rowErrors?.length ?? 0) > 0) {
      setCheck({ rows: rowsJson, fileName, rowErrors: res.rowErrors ?? [], valid: res.valid ?? 0 });
      return;
    }
    setCheck(null);
    setNotice(`Imported ${res.imported} line(s) from ${fileName}${res.rowErrors?.length ? ` — ${res.rowErrors.length} row(s) skipped` : ""}.`);
    router.refresh();
  }

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    setError(null);
    setNotice(null);
    setCheck(null);
    let aoa: string[][];
    try {
      aoa = await readSheetRows(file);
    } catch {
      setError("Couldn't read that file — use the template (.xlsx).");
      return;
    }
    if (aoa.length < 2) { setError("The sheet has no rows under the header."); return; }
    const header = aoa[0].map(norm);
    const col = (k: keyof typeof COLUMN_ALIASES) => header.findIndex((h) => COLUMN_ALIASES[k].includes(h));
    const [cPart, cMpn, cQty, cNote] = [col("part_code"), col("mpn"), col("qty"), col("note")];
    const missing = [cPart < 0 && "Webber part code", cMpn < 0 && "MPN", cQty < 0 && "Quantity"].filter(Boolean);
    if (missing.length) { setError(`Missing column(s): ${missing.join(", ")}. Download the template for the expected layout.`); return; }
    const rows = aoa.slice(1)
      .map((r, i) => ({ row: i + 2, part_code: r[cPart] ?? "", mpn: r[cMpn] ?? "", qty: r[cQty] ?? "", note: cNote >= 0 ? r[cNote] ?? "" : "" }))
      .filter((r) => r.part_code || r.mpn || r.qty);
    await send(JSON.stringify(rows), false, file.name);
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button" variant="outline" size="sm"
          onClick={() => downloadSheet({
            aoa: [HEADERS, ["WPC-0001", "ABC123-XYZ", 4, "optional"]],
            filename: "BOM-import-template.xlsx",
            sheetName: "BOM",
            colWidths: [20, 26, 10, 30],
          })}
        >
          <Download className="size-4" /> Download template
        </Button>
        <Button type="button" variant="outline" size="sm" loading={busy} disabled={disabled} onClick={() => fileRef.current?.click()}>
          <Upload className="size-4" /> Import from Excel
        </Button>
        <input ref={fileRef} type="file" accept=".xlsx,.xls,.csv" className="hidden" onChange={onFile} />
        <span className="text-xs text-muted-foreground">Columns: Webber part code, MPN (may be blank), Quantity, Note (optional).</span>
      </div>
      {error && <p className="rounded-md bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {notice && <p className="rounded-md bg-green-50 px-3 py-2 text-sm text-green-800">{notice}</p>}
      {check && (
        <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <p className="font-medium">
            Nothing imported — {check.rowErrors.length} row(s) in {check.fileName} can&apos;t be used:
          </p>
          <ul className="mt-1 max-h-48 list-disc space-y-0.5 overflow-y-auto pl-5 text-xs">
            {check.rowErrors.map((e) => <li key={e.row}>Row {e.row}: {e.reason}</li>)}
          </ul>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            {check.valid > 0 && (
              <Button size="sm" variant="secondary" loading={busy} onClick={() => send(check.rows, true, check.fileName)}>
                Import the {check.valid} valid row(s) only
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => setCheck(null)}>Fix the file instead</Button>
          </div>
        </div>
      )}
    </div>
  );
}
