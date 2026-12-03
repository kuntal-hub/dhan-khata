/**
 * A party's advance (DECISIONS D59), one Gola at a time: what was given, what purchases took and
 * what is still outstanding, plus what a purchase may take on its date. Derived, never stored.
 */
import { advanceOf, availableAdvance, isAdvanceDoc, type AdvanceInfo } from "@/domain/v2/advance";
import type { Doc } from "@/domain/schemas";
import { db } from "../db/dexie";

async function partyAdvanceDocs(godownId: string, partyId: string): Promise<Doc[]> {
  return (
    await db().vouchers.where("[godownId+partyId]").equals([godownId, partyId]).toArray()
  ).filter(isAdvanceDoc);
}

/** Advance given, deducted and outstanding for one party (today). */
export async function partyAdvance(godownId: string, partyId: string): Promise<AdvanceInfo> {
  return advanceOf(partyId, await partyAdvanceDocs(godownId, partyId));
}

/**
 * What a purchase of `partyId` dated `date` may take from the advance (`exceptId`: the purchase
 * being edited, whose own deduction is given back first).
 */
export async function advanceForPurchase(
  godownId: string,
  partyId: string,
  date: string,
  exceptId?: string,
): Promise<bigint> {
  return availableAdvance(partyId, await partyAdvanceDocs(godownId, partyId), date, exceptId);
}
