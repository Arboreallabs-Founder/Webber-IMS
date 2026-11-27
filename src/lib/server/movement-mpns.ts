import type { createClient } from "@/lib/supabase/server";

type Supa = Awaited<ReturnType<typeof createClient>>;

/**
 * Which MPN(s) each stock movement moved (stock_movement_mpns, 0116/0120),
 * as a display label per movement id: "MPN-A" when one MPN covers it,
 * "MPN-A × 3, MPN-B × 2" when it was split. Movements with no MPN logged
 * (stock received without one, or older transfers) are absent.
 */
export async function movementMpnLabels(supabase: Supa, movementIds: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const ids = [...new Set(movementIds)];
  const rows: { movement_id: string; qty: number; mpn: string }[] = [];
  // Chunked: an .in() list goes in the URL.
  for (let i = 0; i < ids.length; i += 150) {
    const { data } = await supabase
      .from("stock_movement_mpns")
      .select("movement_id, qty, component_mpns(mpn)")
      .in("movement_id", ids.slice(i, i + 150));
    for (const r of data ?? []) {
      const m = r.component_mpns as unknown as { mpn: string } | { mpn: string }[] | null;
      rows.push({ movement_id: r.movement_id, qty: Number(r.qty ?? 0), mpn: (Array.isArray(m) ? m[0]?.mpn : m?.mpn) ?? "—" });
    }
  }
  const byMove = new Map<string, { mpn: string; qty: number }[]>();
  for (const r of rows) (byMove.get(r.movement_id) ?? byMove.set(r.movement_id, []).get(r.movement_id)!).push(r);
  for (const [id, parts] of byMove) {
    const shown = parts.filter((p) => p.qty > 0).sort((a, b) => b.qty - a.qty);
    if (shown.length === 0) continue;
    out.set(id, shown.length === 1 ? shown[0].mpn : shown.map((p) => `${p.mpn} × ${trim(p.qty)}`).join(", "));
  }
  return out;
}

const trim = (n: number) => String(Math.round(n * 1000) / 1000);
