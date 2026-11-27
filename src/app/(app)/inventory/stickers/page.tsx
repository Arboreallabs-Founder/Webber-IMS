import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { createClient } from "@/lib/supabase/server";
import { QrCode } from "@/components/qr-code";
import { PrintButton } from "@/components/print-button";
import { movementMpnLabels } from "@/lib/server/movement-mpns";
import { formatNumber, formatDate, cn } from "@/lib/utils";

type Layout = "label" | "a4";

/**
 * Two kinds of sticker:
 *  - ?lots=…      the lot sticker: component name + number + QR — never a
 *                 quantity (locked spec).
 *  - ?movement=…  a transaction label (A7): what one movement moved — e.g.
 *                 1,000 cut from a 5,000 reel — with its quantity, MPN and
 *                 description, plus the lot's QR so it still scans to the lot.
 * Either prints one per 50×50 mm label (label printer) or as a sheet of
 * labels on A4 (&layout=a4), through the browser's print dialog.
 */
export default async function StickersPage({
  searchParams,
}: {
  searchParams: Promise<{ lots?: string; movement?: string; layout?: string }>;
}) {
  const { lots, movement, layout: layoutParam } = await searchParams;
  const layout: Layout = layoutParam === "a4" ? "a4" : "label";
  const ids = (lots ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const supabase = await createClient();

  // ---- transaction label ----
  const { data: move } = movement
    ? await supabase.from("stock_movements").select("id, lot_id, component_id, qty, movement_type, performed_at").eq("id", movement).maybeSingle()
    : { data: null };

  const lotIds = move?.lot_id ? [move.lot_id] : ids;
  const { data: lotRows } = lotIds.length
    ? await supabase.from("inventory_lots").select("id, lot_code, component_id").in("id", lotIds)
    : { data: [] };
  const compIds = [...new Set([...(lotRows ?? []).map((l) => l.component_id), move?.component_id].filter(Boolean))] as string[];
  const { data: components } = compIds.length
    ? await supabase.from("components").select("id, component_no, name").in("id", compIds)
    : { data: [] };
  const comp = new Map((components ?? []).map((c) => [c.id, c]));
  const moveMpn = move ? (await movementMpnLabels(supabase, [move.id])).get(move.id) ?? null : null;

  type Sticker = { key: string; name: string; code: string; qr: string; qty?: string; mpn?: string | null; date?: string };
  const stickers: Sticker[] = move
    ? (() => {
        const lot = (lotRows ?? [])[0];
        const c = move.component_id ? comp.get(move.component_id) : null;
        return lot
          ? [{
              key: move.id,
              name: c?.name ?? "—",
              code: c?.component_no ?? "",
              qr: lot.lot_code,
              qty: formatNumber(Math.abs(Number(move.qty ?? 0))),
              mpn: moveMpn,
              date: formatDate(move.performed_at),
            }]
          : [];
      })()
    : (lotRows ?? []).map((l) => {
        const c = l.component_id ? comp.get(l.component_id) : null;
        return { key: l.id, name: c?.name ?? "—", code: c?.component_no ?? "", qr: l.lot_code };
      });

  const query = (next: Layout) => {
    const p = new URLSearchParams();
    if (movement) p.set("movement", movement);
    else if (lots) p.set("lots", lots);
    if (next === "a4") p.set("layout", "a4");
    return `/inventory/stickers?${p.toString()}`;
  };

  return (
    <div>
      {layout === "label" ? (
        // One label = one physical sticker on a 50x50mm label printer: each
        // gets its own print page sized to match, no page margin.
        <style>{"@page { size: 50mm 50mm; margin: 0; }"}</style>
      ) : (
        <style>{"@page { size: A4; margin: 10mm; }"}</style>
      )}

      <div className="mb-4 flex flex-wrap items-center gap-3 print:hidden">
        <Link href="/inventory/lots" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="size-4" /> Inventory
        </Link>
        <div className="flex gap-1 rounded-md border border-border p-0.5 text-xs">
          <Link href={query("label")} className={cn("rounded px-2 py-1", layout === "label" ? "bg-muted font-medium" : "text-muted-foreground")}>Label printer</Link>
          <Link href={query("a4")} className={cn("rounded px-2 py-1", layout === "a4" ? "bg-muted font-medium" : "text-muted-foreground")}>A4 sheet</Link>
        </div>
        <span className="ml-auto text-sm text-muted-foreground">
          {move ? "Transaction label" : `${stickers.length} sticker(s)`}
        </span>
        <PrintButton label={move ? "Print label" : "Print stickers"} />
      </div>

      {stickers.length === 0 ? (
        <p className="text-sm text-muted-foreground">{movement ? "Transaction not found." : "No lots selected."}</p>
      ) : (
        <div
          className={cn(
            "grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4",
            layout === "label" ? "print:block" : "print:grid print:grid-cols-3 print:gap-[4mm]",
          )}
        >
          {stickers.map((s) => (
            <div
              key={s.key}
              className={cn(
                "flex flex-col items-center justify-center gap-1 rounded-lg border border-black/70 bg-white p-3 text-center",
                layout === "label"
                  ? "print:h-[50mm] print:w-[50mm] print:gap-[1mm] print:break-after-page print:rounded-none print:border-0 print:p-[2mm] print:last:break-after-auto"
                  : "print:h-[60mm] print:break-inside-avoid print:rounded-none print:p-[2mm]",
              )}
            >
              <p className="line-clamp-2 text-xs font-bold leading-tight">{s.name}</p>
              <p className="text-[11px] font-medium text-muted-foreground">{s.code}</p>
              {s.qty !== undefined && (
                <>
                  <p className="text-sm font-bold leading-tight">Qty {s.qty}</p>
                  {s.mpn && <p className="line-clamp-2 text-[10px] font-medium leading-tight">MPN {s.mpn}</p>}
                </>
              )}
              <QrCode
                value={s.qr}
                size={300}
                className={cn("h-[120px] w-[120px]", s.qty !== undefined ? "print:h-[20mm] print:w-[20mm]" : "print:h-[28mm] print:w-[28mm]")}
              />
              <p className="font-mono text-[10px] tracking-tight text-muted-foreground">{s.qr}{s.date ? ` · ${s.date}` : ""}</p>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
