import "server-only";
import type { createClient } from "@/lib/supabase/server";

type Supa = Awaited<ReturnType<typeof createClient>>;

/**
 * A6: null when a receipt line may go in; otherwise why it can't. An MPN is
 * required at inward unless the part is a consumable or the user has the
 * "Inward without MPN" permission. The database enforces the same rule on
 * GRN lines (0122); this gives the friendly message first, and covers the
 * inspection (IRN) path, which is checked when the report is submitted.
 */
export async function mpnRequiredError(supabase: Supa, userId: string, componentId: string, hasMpn: boolean): Promise<string | null> {
  if (hasMpn) return null;
  const [{ data: comp }, { data: me }] = await Promise.all([
    supabase.from("components").select("is_consumable").eq("id", componentId).maybeSingle(),
    supabase.from("profiles").select("can_inward_without_mpn").eq("id", userId).maybeSingle(),
  ]);
  if (comp?.is_consumable || me?.can_inward_without_mpn) return null;
  return 'Pick the MPN received. Inwarding without an MPN needs the "Inward without MPN" permission (Admin → Users).';
}
