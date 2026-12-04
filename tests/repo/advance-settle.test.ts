/**
 * "অগ্রিম থেকে সমন্বয়" — settling a purchase from the party's advance (DECISIONS D59 + D61),
 * through the real device write path:
 *  1  advance ₹50,000 (cash −50,000), purchase ₹1,00,000, settle 50,000 on the form
 *     → due 50,000, advance left 0, cash unchanged by the settlement; pay 50,000 → fully paid
 *  2  partial: settle 20,000 of 50,000 → 30,000 left
 *  3  a settlement made later from the purchase page (several, each undoable)
 *  4  reversing the purchase gives all its advance back
 * plus the limits (never more than the advance left or the bill's due, never before the purchase
 * or the advance), edits keep later settlements, and every view (Due & Advance, statement).
 */
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/client/db/dexie";
import { partyAdvance, settlementRoom } from "@/client/queries/advance";
import { partyDues } from "@/client/queries/dues";
import { godownBalances } from "@/client/queries/ledger";
import { partyLedger, paymentsOf, stateOf } from "@/client/queries/purchases";
import {
  payAdvance,
  payBill,
  removeAdvanceSettlement,
  saveBillWithInitialPayment,
  settleFromAdvance,
  upsertMaster,
  voidDoc,
  type PaymentPart,
} from "@/client/repo";
import { addDays } from "@/domain/dates";
import type { Doc, DocOf } from "@/domain/schemas";
import { cashEffects } from "@/domain/v2/cashbook";
import { deriveAll } from "@/domain/v2/replay";
import { RS, TODAY, purchaseDraft, setupDevice, type LocalGodown } from "../helpers/local";

let A: LocalGodown;
const G = "GS";
const D1 = addDays(TODAY, -6);
const D2 = addDays(TODAY, -4);
const D3 = addDays(TODAY, -2);
const RATE = 2_500n * RS;
/** 40 qtl × ₹2,500 = ₹1,00,000; 4.8 qtl = ₹12,000. */
const G100K = 4_000_000n;
const G12K = 480_000n;

beforeEach(async () => {
  const gs = await setupDevice("repo-advance-settle", { godowns: [{ id: G, code: "AS" }] });
  A = gs[G]!;
});

const cash = async () => (await godownBalances(G)).get("CASH") ?? 0n;
const partyBal = async (id: string) => (await godownBalances(G)).get(`PARTY:${id}`) ?? 0n;
const part = (rs: bigint, date: string): PaymentPart => ({
  amountPaise: (rs * RS).toString(),
  paymentDate: date,
  mode: "CASH",
});

async function farmer(name: string): Promise<string> {
  return (await upsertMaster(G, "party", { name, roles: ["FARMER"] }))._id;
}

async function buy(
  partyId: string,
  grams: bigint,
  date: string,
  settleRs?: bigint,
  initial: PaymentPart | null = null,
): Promise<DocOf<"PURCHASE">> {
  const { bill } = await saveBillWithInitialPayment(
    G,
    {
      ...purchaseDraft(partyId, A.variety.SWARNA!, grams, RATE, date),
      ...(settleRs ? { advanceAdjustment: { amountPaise: (settleRs * RS).toString() } } : {}),
    },
    initial,
  );
  return bill as DocOf<"PURCHASE">;
}

const load = async (id: string) => (await db().vouchers.get(id)) as DocOf<"PURCHASE">;

async function state(id: string) {
  const pays = (await paymentsOf(id)).filter((p) => p.status === "active");
  return stateOf(await load(id), pays)!;
}

const settle = (id: string, rs: bigint, date: string, note?: string) =>
  settleFromAdvance(G, id, { date, amountPaise: rs * RS, ...(note ? { note } : {}) });

async function storedEqualsReplay(): Promise<void> {
  const want = deriveAll((await db().vouchers.toArray()) as Doc[]);
  const lines = (await db().ledgerLines.toArray()).map((l) => l._id).sort();
  expect(lines).toEqual(want.lines.map((l) => l._id).sort());
}

describe("the required flow (D61)", () => {
  it("1: advance 50,000, purchase 1,00,000, settle 50,000 → due 50,000; pay 50,000 → paid", async () => {
    const X = await farmer("Haripada Mondal");
    const cash0 = await cash();
    await payAdvance(G, X, "OUT", part(50_000n, D1));
    expect(await cash()).toBe(cash0 - 50_000n * RS);

    const before = await cash();
    const p = await buy(X, G100K, D2, 50_000n);
    let st = await state(p._id);
    expect(st.bill.totalPaise).toBe(1_00_000n * RS);
    expect(st.advancePaise).toBe(50_000n * RS);
    expect(st.duePaise).toBe(50_000n * RS);
    expect(st.status).toBe("PARTIAL");
    expect((await partyAdvance(G, X)).remainingPaise).toBe(0n);
    // Non-cash: the cashbook doesn't move; the party balance is advance − purchase.
    expect(await cash()).toBe(before);
    expect(await partyBal(X)).toBe(-50_000n * RS);

    await payBill(G, p, part(50_000n, D3));
    st = await state(p._id);
    expect(st.status).toBe("PAID");
    expect(st.duePaise).toBe(0n);
    expect(await cash()).toBe(before - 50_000n * RS);
    expect(await partyBal(X)).toBe(0n);
    // The cashbook holds exactly the advance and the payment, each once.
    const docs = (await db().vouchers.toArray()) as Doc[];
    const moves = docs.flatMap(cashEffects).filter((e) => e.account === "CASH");
    expect(moves.map((e) => e.signedPaise).sort()).toEqual([-50_000n * RS, -50_000n * RS]);
    await storedEqualsReplay();
  });

  it("2: partial — settle 20,000 of 50,000 → 30,000 left, due 80,000", async () => {
    const X = await farmer("Nitai Bag");
    await payAdvance(G, X, "OUT", part(50_000n, D1));
    const p = await buy(X, G100K, D2, 20_000n);
    expect((await state(p._id)).duePaise).toBe(80_000n * RS);
    expect(await partyAdvance(G, X)).toMatchObject({
      givenPaise: 50_000n * RS,
      adjustedPaise: 20_000n * RS,
      remainingPaise: 30_000n * RS,
    });
  });

  it("3: settled later from the purchase page, twice; each undo gives it back", async () => {
    const X = await farmer("Gopal Saha");
    await payAdvance(G, X, "OUT", part(50_000n, D1));
    const p = await buy(X, G100K, D2);
    const bal = await partyBal(X);
    const cash1 = await cash();
    expect((await state(p._id)).duePaise).toBe(1_00_000n * RS);

    expect(await settlementRoom(await load(p._id), D3)).toEqual({
      availablePaise: 50_000n * RS,
      maxPaise: 50_000n * RS,
    });
    await settle(p._id, 30_000n, D3, "after harvest");
    let doc = await load(p._id);
    expect(doc.rev).toBe(p.rev + 1);
    expect(doc.advanceSettlements).toHaveLength(1);
    expect(doc.advanceSettlements![0]).toMatchObject({
      date: D3,
      amountPaise: (30_000n * RS).toString(),
      note: "after harvest",
    });
    expect((await state(p._id)).duePaise).toBe(70_000n * RS);
    expect((await partyAdvance(G, X)).remainingPaise).toBe(20_000n * RS);
    // The rest of the advance, later the same day.
    await settle(p._id, 20_000n, D3);
    expect((await state(p._id)).duePaise).toBe(50_000n * RS);
    expect((await partyAdvance(G, X)).remainingPaise).toBe(0n);
    // Non-cash: neither the cash nor the party balance moved.
    expect(await cash()).toBe(cash1);
    expect(await partyBal(X)).toBe(bal);
    // Nothing left to settle.
    expect((await settlementRoom(await load(p._id), D3)).maxPaise).toBe(0n);
    await expect(settle(p._id, 1n, D3)).rejects.toMatchObject({ code: "ADVANCE_EXCEEDED" });

    // The statement: one non-cash memo per settlement, on its own day; balance unchanged.
    const l = await partyLedger(G, X);
    const memo = l.rows.filter((r) => r.advancePaise !== undefined);
    expect(memo.map((r) => [r.date, r.advancePaise, r.debitPaise, r.creditPaise])).toEqual([
      [D3, 30_000n * RS, 0n, 0n],
      [D3, 20_000n * RS, 0n, 0n],
    ]);
    expect(memo.every((r) => r.balancePaise === bal)).toBe(true);
    expect(l.closing).toBe(bal);

    // Undo the first: 30,000 is free again and the purchase owes it again.
    doc = await load(p._id);
    await removeAdvanceSettlement(G, p._id, doc.advanceSettlements![0]!.id);
    expect((await state(p._id)).duePaise).toBe(80_000n * RS);
    expect((await partyAdvance(G, X)).remainingPaise).toBe(30_000n * RS);
    expect((await load(p._id)).advanceSettlements).toHaveLength(1);
    // Each write went to the outbox with the purchase.
    const ops = (await db().outbox.toArray()).filter((o) => o.entityId === p._id);
    expect(ops.length).toBeGreaterThanOrEqual(4);
    await storedEqualsReplay();
  });

  it("4: reversing the purchase gives back the advance it took (form + later)", async () => {
    const X = await farmer("Madhu Pal");
    await payAdvance(G, X, "OUT", part(50_000n, D1));
    const p = await buy(X, G100K, D2, 10_000n);
    await settle(p._id, 15_000n, D3);
    expect((await partyAdvance(G, X)).remainingPaise).toBe(25_000n * RS);
    await voidDoc(G, p._id, "wrong entry", { withPayments: true });
    expect(await partyAdvance(G, X)).toMatchObject({
      adjustedPaise: 0n,
      remainingPaise: 50_000n * RS,
    });
    const rows = (await partyDues(G)).filter((r) => r.party._id === X);
    expect(rows.map((r) => [r.category, r.balancePaise])).toEqual([["advance", 50_000n * RS]]);
    await storedEqualsReplay();
  });
});

describe("limits and edits (D61)", () => {
  it("never more than the advance left, nor the bill's due after cash, nor before the purchase", async () => {
    const X = await farmer("Tapan Kar");
    await payAdvance(G, X, "OUT", part(5_000n, D1));
    // ₹12,000 with ₹10,000 paid in cash: only 2,000 is still due.
    const p = await buy(X, G12K, D2, undefined, part(10_000n, D2));
    expect((await settlementRoom(await load(p._id), D3)).maxPaise).toBe(2_000n * RS);
    await expect(settle(p._id, 3_000n, D3)).rejects.toMatchObject({
      code: "ADVANCE_EXCEEDED",
      detail: (2_000n * RS).toString(),
    });
    await expect(settle(p._id, 1_000n, D1)).rejects.toMatchObject({
      code: "PAYMENT_BEFORE_DEAL",
    });
    await settle(p._id, 2_000n, D3);
    expect((await state(p._id)).status).toBe("PAID");
    expect((await partyAdvance(G, X)).remainingPaise).toBe(3_000n * RS);
  });

  it("an advance given after the settlement date can't be used on that date", async () => {
    const X = await farmer("Bablu Ghosh");
    const p = await buy(X, G12K, D1);
    await payAdvance(G, X, "OUT", part(5_000n, D3));
    expect((await settlementRoom(await load(p._id), D2)).maxPaise).toBe(0n);
    await expect(settle(p._id, 1_000n, D2)).rejects.toMatchObject({ code: "ADVANCE_EXCEEDED" });
    await settle(p._id, 5_000n, D3);
    expect((await state(p._id)).duePaise).toBe(7_000n * RS);
  });

  it("two purchases can't take the same rupees", async () => {
    const X = await farmer("Kanai Dey");
    await payAdvance(G, X, "OUT", part(5_000n, D1));
    const a = await buy(X, G12K, D2);
    const b = await buy(X, G12K, D2);
    await settle(a._id, 4_000n, D3);
    expect((await settlementRoom(await load(b._id), D3)).maxPaise).toBe(1_000n * RS);
    await expect(settle(b._id, 2_000n, D3)).rejects.toMatchObject({ code: "ADVANCE_EXCEEDED" });
    // And the form of a new purchase sees only what is left.
    await expect(buy(X, G12K, D3, 2_000n)).rejects.toMatchObject({ code: "ADVANCE_EXCEEDED" });
  });

  it("an edit keeps later settlements; it can't make the bill smaller than what is settled", async () => {
    const X = await farmer("Shyamal Roy");
    await payAdvance(G, X, "OUT", part(10_000n, D1));
    const p = await buy(X, G12K, D2);
    await settle(p._id, 8_000n, D3);
    const saved = await load(p._id);
    // A full edit (e.g. a new rate) carries the settlements as they are.
    await saveBillWithInitialPayment(G, { ...saved, notes: "checked" } as never, null, {
      id: p._id,
    });
    expect((await load(p._id)).advanceSettlements).toEqual(saved.advanceSettlements);
    expect((await state(p._id)).duePaise).toBe(4_000n * RS);
    // ₹3,000 of paddy can't carry ₹8,000 settled.
    const smaller = {
      ...(await load(p._id)),
      ...purchaseDraft(X, A.variety.SWARNA!, 120_000n, RATE, D2),
    };
    await expect(
      saveBillWithInitialPayment(G, smaller as never, null, { id: p._id }),
    ).rejects.toMatchObject({ code: "ADVANCE_EXCEEDED" });
  });

  it("an advance a later settlement uses can't be reversed (ADVANCE_USED)", async () => {
    const X = await farmer("Ratan Sen");
    const adv = await payAdvance(G, X, "OUT", part(5_000n, D1));
    const p = await buy(X, G12K, D2);
    await settle(p._id, 3_000n, D3);
    await expect(voidDoc(G, adv._id, "mistake")).rejects.toMatchObject({ code: "ADVANCE_USED" });
    const s = (await load(p._id)).advanceSettlements![0]!;
    await removeAdvanceSettlement(G, p._id, s.id);
    await voidDoc(G, adv._id, "mistake");
    expect((await partyAdvance(G, X)).givenPaise).toBe(0n);
  });

  it("Due & Advance: given / settled / remaining per party and the reduced due", async () => {
    const X = await farmer("Sukumar Das");
    await payAdvance(G, X, "OUT", part(50_000n, D1));
    const p = await buy(X, G100K, D2, 20_000n);
    await settle(p._id, 10_000n, D3);
    const rows = (await partyDues(G)).filter((r) => r.party._id === X);
    const byCat = new Map(rows.map((r) => [r.category, r] as const));
    // Payable: 1,00,000 − 30,000 settled = 70,000; advance row: 20,000 left.
    expect(byCat.get("payable")!.open.map((o) => o.state.duePaise)).toEqual([70_000n * RS]);
    expect(byCat.get("advance")!.advance).toMatchObject({
      givenPaise: 50_000n * RS,
      adjustedPaise: 30_000n * RS,
      remainingPaise: 20_000n * RS,
    });
    // The rows still add up to the ledger balance.
    expect(rows.reduce((s, r) => s + r.balancePaise, 0n)).toBe(await partyBal(X));
  });
});
