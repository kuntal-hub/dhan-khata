/**
 * A party's advance (DECISIONS D59), one Gola at a time: what was given, what purchases took and
 * what is still outstanding, plus what a purchase may take on its date. Derived, never stored.
 */
import {
  advanceOf,
  availableAdvance,
  isAdvanceDoc,
  proposedAdjustment,
  type AdvanceInfo,
} from "@/domain/v2/advance";
import { advanceAdjustedOf, billsOf, paidFor } from "@/domain/v2/payments";
import type { Doc, Payment, Purchase } from "@/domain/schemas";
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

/**
 * A later settlement on a saved purchase (D61): the party's advance free on `date` (what the
 * purchase already took stays taken) and the most this settlement may be: min(that, what is
 * still due on the farmer's bill after cash and earlier settlements).
 */
export async function settlementRoom(
  purchase: Purchase,
  date: string,
): Promise<{ availablePaise: bigint; maxPaise: bigint }> {
  const docs = await partyAdvanceDocs(purchase.godownId, purchase.partyId);
  const availablePaise = availableAdvance(purchase.partyId, docs, date);
  const bill = billsOf({ ...purchase, status: "active" })[0];
  if (!bill || purchase.status !== "active" || purchase.interGola)
    return { availablePaise, maxPaise: 0n };
  const pays = (await db().vouchers.where("source.id").equals(purchase._id).toArray()).filter(
    (p): p is Payment => p.type === "PAYMENT" && p.status === "active",
  );
  return {
    availablePaise,
    maxPaise: proposedAdjustment(
      availablePaise,
      bill.totalPaise,
      paidFor(bill, pays),
      advanceAdjustedOf(purchase),
    ),
  };
}
