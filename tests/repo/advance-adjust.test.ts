/**
 * "Adjust advance" on a purchase (DECISIONS D59) through the real device write path:
 *  1  advance ₹5,000 to X → cash −5,000, X's advance 5,000
 *  2  purchase ₹12,000 with Yes → net payable 7,000, advance left 0, cash unchanged by the purchase
 *  3  pay X ₹7,000 → the purchase is fully paid, cash −7,000
 *  4  the same with No → purchase due 12,000, advance stays 5,000 (two Due & Advance rows)
 *  5  advance 5,000, purchase 3,000 with Yes → net payable 0 (paid), advance left 2,000
 *  6  reverse that purchase → advance back to 5,000
 *  7  over the whole flow the cashbook counts each rupee once
 * plus edits (toggle), the guards (over-use, chronology, reversing a used advance) and the views.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/client/db/dexie";
import { advanceForPurchase, partyAdvance } from "@/client/queries/advance";
import { golaOverview } from "@/client/queries/dashboard";
import { partyDues } from "@/client/queries/dues";
import { godownBalances } from "@/client/queries/ledger";
import { partyLedger, paymentsOf, stateOf } from "@/client/queries/purchases";
import {
  payAdvance,
  payBill,
  saveBillWithInitialPayment,
  upsertMaster,
  voidDoc,
  type PaymentPart,
} from "@/client/repo";
import { addDays } from "@/domain/dates";
import type { Doc, DocOf } from "@/domain/schemas";
import { cashbookDay, cashEffects } from "@/domain/v2/cashbook";
import { deriveAll } from "@/domain/v2/replay";
import { RS, TODAY, purchaseDraft, setupDevice, type LocalGodown } from "../helpers/local";

let A: LocalGodown;
const G = "GA";
const D1 = addDays(TODAY, -6);
const D2 = addDays(TODAY, -4);
const D3 = addDays(TODAY, -2);
/** 4.8 qtl × ₹2,500 = ₹12,000; 1.2 qtl × ₹2,500 = ₹3,000. */
const G12K = 480_000n;
const G3K = 120_000n;
const RATE = 2_500n * RS;

beforeEach(async () => {
  const gs = await setupDevice("repo-advance-adjust", { godowns: [{ id: G, code: "AA" }] });
  A = gs[G]!;
});

const cash = async () => (await godownBalances(G)).get("CASH") ?? 0n;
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
  adjustRs?: bigint,
  initial: PaymentPart | null = null,
): Promise<DocOf<"PURCHASE">> {
  const { bill } = await saveBillWithInitialPayment(
    G,
    {
      ...purchaseDraft(partyId, A.variety.SWARNA!, grams, RATE, date),
      ...(adjustRs ? { advanceAdjustment: { amountPaise: (adjustRs * RS).toString() } } : {}),
    },
    initial,
  );
  return bill as DocOf<"PURCHASE">;
}

async function state(id: string) {
  const doc = (await db().vouchers.get(id)) as DocOf<"PURCHASE">;
  const pays = (await paymentsOf(id)).filter((p) => p.status === "active");
  return stateOf(doc, pays)!;
}

async function storedEqualsReplay(): Promise<void> {
  const want = deriveAll((await db().vouchers.toArray()) as Doc[]);
  const lines = (await db().ledgerLines.toArray()).map((l) => l._id).sort();
  expect(lines).toEqual(want.lines.map((l) => l._id).sort());
}

describe("the required flow (D59)", () => {
  it("1–3, 7: advance, purchase with Yes, pay the net; cash counts every rupee once", async () => {
    const X = await farmer("Haru Mondal");
    const cash0 = await cash();

    // 1: advance ₹5,000 → cash −5,000, X's advance 5,000.
    await payAdvance(G, X, "OUT", part(5_000n, D1));
    expect(await cash()).toBe(cash0 - 5_000n * RS);
    expect(await partyAdvance(G, X)).toMatchObject({
      givenPaise: 5_000n * RS,
      adjustedPaise: 0n,
      remainingPaise: 5_000n * RS,
    });
    expect(await advanceForPurchase(G, X, D2)).toBe(5_000n * RS);

    // 2: purchase ₹12,000 with Yes → net payable 7,000, advance left 0, cash unchanged.
    const cashBefore = await cash();
    const p = await buy(X, G12K, D2, 5_000n);
    expect(p.totalPaise).toBe((12_000n * RS).toString());
    let st = await state(p._id);
    expect(st.advancePaise).toBe(5_000n * RS);
    expect(st.paidPaise).toBe(5_000n * RS);
    expect(st.duePaise).toBe(7_000n * RS);
    expect(st.status).toBe("PARTIAL");
    expect(await cash()).toBe(cashBefore);
    expect((await partyAdvance(G, X)).remainingPaise).toBe(0n);
    // The ledger balance is the same as without the deduction: −12,000 + 5,000.
    expect((await godownBalances(G)).get(`PARTY:${X}`)).toBe(-7_000n * RS);
    // Due & Advance: one দেনা row of 7,000; no advance row any more.
    let rows = (await partyDues(G)).filter((r) => r.party._id === X);
    expect(rows.map((r) => [r.category, r.balancePaise])).toEqual([["payable", -7_000n * RS]]);
    expect(rows[0]!.advance).toMatchObject({
      givenPaise: 5_000n * RS,
      adjustedPaise: 5_000n * RS,
      remainingPaise: 0n,
    });
    expect(rows[0]!.open.map((o) => o.state.duePaise)).toEqual([7_000n * RS]);

    // 3: pay ₹7,000 → fully paid, cash −7,000.
    await payBill(G, p, part(7_000n, D3));
    st = await state(p._id);
    expect(st.status).toBe("PAID");
    expect(st.duePaise).toBe(0n);
    expect(await cash()).toBe(cashBefore - 7_000n * RS);
    expect((await godownBalances(G)).get(`PARTY:${X}`) ?? 0n).toBe(0n);
    rows = (await partyDues(G)).filter((r) => r.party._id === X);
    expect(rows).toEqual([]);

    // 7: the cashbook has exactly the two payments (no adjustment line), each once.
    const docs = (await db().vouchers.toArray()) as Doc[];
    const effects = docs.flatMap(cashEffects).filter((e) => e.account === "CASH");
    expect(effects.map((e) => e.signedPaise).sort()).toEqual([-7_000n * RS, -5_000n * RS].sort());
    const total = [D1, D2, D3].map((d) => cashbookDay(docs, "CASH", d));
    expect(total.map((c) => c.paidPaise)).toEqual([5_000n * RS, 0n, 7_000n * RS]);
    expect(total.map((c) => c.receivedPaise)).toEqual([0n, 0n, 0n]);
    expect(total[2]!.expectedClosingPaise).toBe(cash0 - 12_000n * RS);
    await storedEqualsReplay();
  });

  it("4: with No nothing is netted: purchase due 12,000 and advance 5,000, shown apart", async () => {
    const X = await farmer("Gopal Bag");
    const cash0 = await cash();
    await payAdvance(G, X, "OUT", part(5_000n, D1));
    const p = await buy(X, G12K, D2);
    const st = await state(p._id);
    expect(st.advancePaise).toBe(0n);
    expect(st.duePaise).toBe(12_000n * RS);
    expect(st.status).toBe("UNPAID");
    expect((await partyAdvance(G, X)).remainingPaise).toBe(5_000n * RS);
    expect(await cash()).toBe(cash0 - 5_000n * RS);
    // Two rows (অগ্রিম 5,000 and দেনা 12,000) that still add up to the ledger balance.
    const rows = (await partyDues(G)).filter((r) => r.party._id === X);
    const byCat = new Map(rows.map((r) => [r.category, r] as const));
    expect(byCat.get("advance")!.balancePaise).toBe(5_000n * RS);
    expect(byCat.get("advance")!.advance!.remainingPaise).toBe(5_000n * RS);
    expect(byCat.get("payable")!.balancePaise).toBe(-12_000n * RS);
    expect(byCat.get("payable")!.separateAdvancePaise).toBe(5_000n * RS);
    expect(rows.reduce((s, r) => s + r.balancePaise, 0n)).toBe(
      (await godownBalances(G)).get(`PARTY:${X}`),
    );
    // Dashboard: what we owe farmers and their advances, apart.
    const o = await golaOverview(G, TODAY, TODAY);
    expect(o.farmerPayablePaise).toBe(12_000n * RS);
    expect(o.farmerAdvancePaise).toBe(5_000n * RS);
  });

  it("5–6: advance 5,000, purchase 3,000 with Yes → paid, 2,000 left; reversing gives it back", async () => {
    const X = await farmer("Nitai Saha");
    await payAdvance(G, X, "OUT", part(5_000n, D1));
    const p = await buy(X, G3K, D2, 3_000n);
    const st = await state(p._id);
    expect(st.duePaise).toBe(0n);
    expect(st.status).toBe("PAID");
    expect(st.bill.totalPaise - st.advancePaise).toBe(0n); // net payable
    expect((await partyAdvance(G, X)).remainingPaise).toBe(2_000n * RS);
    let rows = (await partyDues(G)).filter((r) => r.party._id === X);
    expect(rows.map((r) => [r.category, r.balancePaise])).toEqual([["advance", 2_000n * RS]]);

    // 6: reverse the purchase → advance back to 5,000.
    await voidDoc(G, p._id, "wrong entry", { withPayments: true });
    expect(await partyAdvance(G, X)).toMatchObject({
      adjustedPaise: 0n,
      remainingPaise: 5_000n * RS,
    });
    rows = (await partyDues(G)).filter((r) => r.party._id === X);
    expect(rows.map((r) => [r.category, r.balancePaise])).toEqual([["advance", 5_000n * RS]]);
    await storedEqualsReplay();
  });
});

describe("edits and guards (D59)", () => {
  it("edit: Yes → No → Yes recalculates; the party balance never moves", async () => {
    const X = await farmer("Sukumar Pal");
    await payAdvance(G, X, "OUT", part(5_000n, D1));
    const p = await buy(X, G12K, D2, 5_000n);
    const bal = (await godownBalances(G)).get(`PARTY:${X}`);

    // No: the purchase is due in full and the advance is free again.
    const { advanceAdjustment: _a, ...plain } = p;
    await saveBillWithInitialPayment(G, plain as never, null, { id: p._id });
    expect((await state(p._id)).duePaise).toBe(12_000n * RS);
    expect((await partyAdvance(G, X)).remainingPaise).toBe(5_000n * RS);
    expect((await godownBalances(G)).get(`PARTY:${X}`)).toBe(bal);

    // Yes again; what the form offers is what is free on that date, its own deduction given back.
    expect(await advanceForPurchase(G, X, D2, p._id)).toBe(5_000n * RS);
    await saveBillWithInitialPayment(
      G,
      { ...plain, advanceAdjustment: { amountPaise: (5_000n * RS).toString() } } as never,
      null,
      { id: p._id },
    );
    expect((await state(p._id)).duePaise).toBe(7_000n * RS);
    expect((await partyAdvance(G, X)).remainingPaise).toBe(0n);
    expect((await godownBalances(G)).get(`PARTY:${X}`)).toBe(bal);
    await storedEqualsReplay();
  });

  it("never more than the advance left, never before it was given, never twice", async () => {
    const X = await farmer("Bablu Ghosh");
    await payAdvance(G, X, "OUT", part(5_000n, D2));
    // More than was given.
    await expect(buy(X, G12K, D2, 6_000n)).rejects.toMatchObject({ code: "ADVANCE_EXCEEDED" });
    // A purchase dated before the advance can't take it.
    expect(await advanceForPurchase(G, X, D1)).toBe(0n);
    await expect(buy(X, G3K, D1, 1_000n)).rejects.toMatchObject({ code: "ADVANCE_EXCEEDED" });
    // Two purchases can't take the same rupees.
    await buy(X, G3K, D2, 3_000n);
    expect(await advanceForPurchase(G, X, D3)).toBe(2_000n * RS);
    await expect(buy(X, G3K, D3, 3_000n)).rejects.toMatchObject({ code: "ADVANCE_EXCEEDED" });
    await buy(X, G3K, D3, 2_000n);
    expect((await partyAdvance(G, X)).remainingPaise).toBe(0n);
  });

  it("an advance a purchase took can't be reversed under it (ADVANCE_USED)", async () => {
    const X = await farmer("Madhu Roy");
    const adv = await payAdvance(G, X, "OUT", part(5_000n, D1));
    const p = await buy(X, G3K, D2, 3_000n);
    await expect(voidDoc(G, adv._id, "mistake")).rejects.toMatchObject({ code: "ADVANCE_USED" });
    // Taking the deduction off first frees it.
    const { advanceAdjustment: _a, ...plain } = p;
    await saveBillWithInitialPayment(G, plain as never, null, { id: p._id });
    await voidDoc(G, adv._id, "mistake");
    expect((await partyAdvance(G, X)).givenPaise).toBe(0n);
  });

  it("the deduction can't be more than the bill, and the payment now not more than the net", async () => {
    const X = await farmer("Tapan Das");
    await payAdvance(G, X, "OUT", part(5_000n, D1));
    await expect(buy(X, G3K, D2, 4_000n)).rejects.toMatchObject({
      code: "ADVANCE_EXCEEDED",
    });
    await expect(buy(X, G12K, D2, 5_000n, part(8_000n, D2))).rejects.toMatchObject({
      code: "OVERPAYMENT",
    });
    const p = await buy(X, G12K, D2, 5_000n, part(7_000n, D2));
    expect((await state(p._id)).status).toBe("PAID");
  });

  it("money received back after the advance was used is a deposit, never refused", async () => {
    const X = await farmer("Kanai Dey");
    await payAdvance(G, X, "OUT", part(5_000n, D1));
    await buy(X, G12K, D2, 5_000n);
    await payAdvance(G, X, "IN", part(1_000n, D3));
    expect(await partyAdvance(G, X)).toMatchObject({
      returnedPaise: 1_000n * RS,
      remainingPaise: 0n,
    });
    // Received back BEFORE the purchase took it all: that purchase would be short.
    await expect(payAdvance(G, X, "IN", part(1_000n, D1))).rejects.toMatchObject({
      code: "ADVANCE_USED",
    });
  });

  it("editing in a deduction counts the cash already paid on the purchase", async () => {
    const X = await farmer("Shyamal Kar");
    await payAdvance(G, X, "OUT", part(5_000n, D1));
    const p = await buy(X, G12K, D2, undefined, part(10_000n, D2));
    const withAdv = (rs: bigint) =>
      ({ ...p, advanceAdjustment: { amountPaise: (rs * RS).toString() } }) as never;
    await expect(
      saveBillWithInitialPayment(G, withAdv(5_000n), null, { id: p._id }),
    ).rejects.toMatchObject({ code: "ADVANCE_EXCEEDED", detail: (2_000n * RS).toString() });
    await saveBillWithInitialPayment(G, withAdv(2_000n), null, { id: p._id });
    expect((await state(p._id)).status).toBe("PAID");
    expect((await partyAdvance(G, X)).remainingPaise).toBe(3_000n * RS);
  });

  it("the party statement shows the deduction as a non-cash line, balance unchanged", async () => {
    const X = await farmer("Ratan Sen");
    await payAdvance(G, X, "OUT", part(5_000n, D1));
    const p = await buy(X, G12K, D2, 5_000n);
    const l = await partyLedger(G, X);
    const memo = l.rows.filter((r) => r.advancePaise !== undefined);
    expect(memo).toHaveLength(1);
    expect(memo[0]).toMatchObject({
      advancePaise: 5_000n * RS,
      debitPaise: 0n,
      creditPaise: 0n,
      balancePaise: -7_000n * RS,
    });
    expect(memo[0]!.doc._id).toBe(p._id);
    expect(l.rows.reduce((s, r) => s + r.debitPaise - r.creditPaise, 0n)).toBe(l.closing);
    expect(l.closing).toBe(-7_000n * RS);
  });
});
