/**
 * "অগ্রিম থেকে সমন্বয় করুন" on a saved purchase (DECISIONS D61): settle part of the farmer's bill
 * from the party's outstanding advance, any day after the purchase, as often as the user likes.
 *
 * NON-CASH: it posts nothing (the advance payment and the purchase already meet in the party's
 * one ledger account), so the cashbook, the party balance, stock and profit never change. It is a
 * dated entry in the purchase's `advanceSettlements`, written as an edit of the purchase (new
 * revision, outbox, audit): the server re-checks the advance at sync, and two devices that change
 * the same purchase meet in the conflict queue. Removing an entry gives that advance back;
 * reversing the purchase gives all of it back.
 */
import { v7 as uuidv7 } from "uuid";
import type { AdvanceSettlement, Doc, Purchase } from "@/domain/v2/schemas";
import { db, writeTables } from "../db/dexie";
import { settlementRoom } from "../queries/advance";
import { RepoError, writeContext, type WriteCtx } from "./context";
import { editInTx, loadForChange, type DocDraft } from "./docs";
import { emitLocalWrite } from "./notify";

export interface SettleInput {
  /** The settlement's business date (on or after the purchase, not in the future). */
  date: string;
  amountPaise: bigint;
  note?: string;
}

async function loadPurchase(ctx: WriteCtx, id: string): Promise<Purchase> {
  const existing = await loadForChange(ctx, id, "voucher.edit");
  if (existing.type !== "PURCHASE") throw new RepoError("SOURCE_MISMATCH", id);
  if (existing.interGola) throw new RepoError("VALIDATION_FAILED", "interGola");
  return existing;
}

/**
 * The most a new settlement on `purchase` dated `date` may be: min(the party's advance free on
 * that day, what is still due on the farmer's bill). The sheet proposes it; the user may lower it.
 */
export async function maxSettlement(purchase: Purchase, date: string): Promise<bigint> {
  return (await settlementRoom(purchase, date)).maxPaise;
}

function draftWith(p: Purchase, settlements: readonly AdvanceSettlement[]): DocDraft {
  const { advanceSettlements: _old, ...rest } = p;
  return {
    ...rest,
    ...(settlements.length ? { advanceSettlements: [...settlements] } : {}),
  } as unknown as DocDraft;
}

/** Settle `amountPaise` of a saved purchase from its party's advance (D61). */
export async function settleFromAdvance(
  godownId: string,
  purchaseId: string,
  input: SettleInput,
): Promise<Doc> {
  if (input.amountPaise <= 0n) throw new RepoError("VALIDATION_FAILED", "amount");
  const d = db();
  const out = await d.transaction("rw", writeTables(d), async () => {
    const ctx = await writeContext(godownId);
    const p = await loadPurchase(ctx, purchaseId);
    if (input.date < p.transactionDate)
      throw new RepoError("PAYMENT_BEFORE_DEAL", p.transactionDate);
    const max = await maxSettlement(p, input.date);
    if (input.amountPaise > max) throw new RepoError("ADVANCE_EXCEEDED", max.toString());
    const note = input.note?.trim();
    const entry: AdvanceSettlement = {
      id: uuidv7(),
      date: input.date,
      amountPaise: input.amountPaise.toString(),
      ...(note ? { note } : {}),
      at: ctx.nowIso,
    };
    return editInTx(ctx, p, draftWith(p, [...(p.advanceSettlements ?? []), entry]));
  });
  emitLocalWrite();
  return out;
}

/** Undo one later settlement: its advance is free again and the purchase owes it again. */
export async function removeAdvanceSettlement(
  godownId: string,
  purchaseId: string,
  settlementId: string,
): Promise<Doc> {
  const d = db();
  const out = await d.transaction("rw", writeTables(d), async () => {
    const ctx = await writeContext(godownId);
    const p = await loadPurchase(ctx, purchaseId);
    const left = (p.advanceSettlements ?? []).filter((s) => s.id !== settlementId);
    if (left.length === (p.advanceSettlements ?? []).length)
      throw new RepoError("NOT_FOUND", settlementId);
    return editInTx(ctx, p, draftWith(p, left));
  });
  emitLocalWrite();
  return out;
}
