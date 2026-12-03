/**
 * The shared advance rules (DECISIONS D59, `domain/v2/advance`): the same code decides on the
 * device and on the server, so these cases pin it down without either.
 */
import { describe, expect, it } from "vitest";
import {
  advanceBook,
  advanceOf,
  advanceOverused,
  advanceWriteError,
  availableAdvance,
  proposedAdjustment,
  separateAdvance,
  withWrite,
} from "@/domain/v2/advance";
import { billState, billsOf, netPayableOf } from "@/domain/v2/payments";
import type { Doc } from "@/domain/schemas";

const X = "party-x";
const advance = (id: string, rs: bigint, date: string, direction: "IN" | "OUT" = "OUT") =>
  ({
    _id: id,
    type: "PAYMENT",
    status: "active",
    partyId: X,
    direction,
    amountPaise: (rs * 100n).toString(),
    paymentDate: date,
    source: { type: "PARTY_ADVANCE", id: null },
  }) as unknown as Doc;
const purchase = (id: string, totalRs: bigint, date: string, adjustRs?: bigint) =>
  ({
    _id: id,
    type: "PURCHASE",
    status: "active",
    partyId: X,
    totalPaise: (totalRs * 100n).toString(),
    transactionDate: date,
    ...(adjustRs ? { advanceAdjustment: { amountPaise: (adjustRs * 100n).toString() } } : {}),
  }) as unknown as Doc;
const rs = (v: bigint) => v * 100n;

describe("advance book", () => {
  it("given − deducted, money received back never below zero", () => {
    const docs = [
      advance("a1", 5_000n, "2026-11-01"),
      purchase("p1", 12_000n, "2026-11-02", 3_000n),
      advance("a2", 4_000n, "2026-11-03", "IN"), // 2,000 repaid + 2,000 deposit
    ];
    expect(advanceOf(X, docs)).toEqual({
      givenPaise: rs(5_000n),
      returnedPaise: rs(4_000n),
      adjustedPaise: rs(3_000n),
      remainingPaise: 0n,
    });
    expect(advanceOverused(X, docs)).toBe(false);
    expect(advanceOf(X, docs, "2026-11-02").remainingPaise).toBe(rs(2_000n));
    expect(advanceBook(docs).get(X)).toEqual(advanceOf(X, docs));
  });

  it("void documents don't count", () => {
    const docs = [{ ...advance("a1", 5_000n, "2026-11-01"), status: "void" } as Doc];
    expect(advanceOf(X, docs).givenPaise).toBe(0n);
  });
});

describe("what a purchase may take", () => {
  const docs = [advance("a1", 5_000n, "2026-11-05"), purchase("p1", 3_000n, "2026-11-08", 3_000n)];
  it("only on or after the day it was given, and what later deductions leave", () => {
    expect(availableAdvance(X, docs, "2026-11-04")).toBe(0n);
    expect(availableAdvance(X, docs, "2026-11-05")).toBe(rs(2_000n));
    expect(availableAdvance(X, docs, "2026-11-09")).toBe(rs(2_000n));
    // Editing p1 itself: its own deduction is given back first.
    expect(availableAdvance(X, docs, "2026-11-08", "p1")).toBe(rs(5_000n));
  });

  it("money received back before a deduction leaves less for it", () => {
    const more = [...docs, advance("r1", 1_000n, "2026-11-06", "IN")];
    expect(availableAdvance(X, more, "2026-11-09")).toBe(rs(1_000n));
  });

  it("the proposal is min(free advance, still due), never below zero", () => {
    expect(proposedAdjustment(rs(5_000n), rs(12_000n))).toBe(rs(5_000n));
    expect(proposedAdjustment(rs(5_000n), rs(3_000n))).toBe(rs(3_000n));
    expect(proposedAdjustment(rs(5_000n), rs(3_000n), rs(3_000n))).toBe(0n);
    expect(proposedAdjustment(0n, rs(3_000n))).toBe(0n);
  });
});

describe("write guard", () => {
  const base = [advance("a1", 5_000n, "2026-11-01"), purchase("p1", 3_000n, "2026-11-02", 3_000n)];
  it("a second purchase can't take the same rupees", () => {
    const p2 = purchase("p2", 4_000n, "2026-11-03", 3_000n);
    const e = advanceWriteError(X, withWrite(base, p2), p2);
    expect(e?.code).toBe("ADVANCE_EXCEEDED");
    expect(e?.detail).toBe(rs(2_000n).toString());
    const ok = purchase("p2", 4_000n, "2026-11-03", 2_000n);
    expect(advanceWriteError(X, withWrite(base, ok), ok)).toBeNull();
  });

  it("the advance can't be reversed or moved after the purchase that took it", () => {
    const voided = { ...base[0]!, status: "void" } as Doc;
    expect(advanceWriteError(X, withWrite(base, voided), voided)?.code).toBe("ADVANCE_USED");
    const moved = advance("a1", 5_000n, "2026-11-03");
    expect(advanceWriteError(X, withWrite(base, moved), moved)?.code).toBe("ADVANCE_USED");
  });
});

describe("bill + Due & Advance", () => {
  it("the deduction counts as paid, never as a payment", () => {
    const p = purchase("p1", 12_000n, "2026-11-02", 5_000n);
    const [bill] = billsOf(p);
    expect(bill!.advancePaise).toBe(rs(5_000n));
    const st = billState(bill!, [], "2026-11-10");
    expect(st).toMatchObject({
      paidPaise: rs(5_000n),
      advancePaise: rs(5_000n),
      duePaise: rs(7_000n),
      status: "PARTIAL",
    });
    expect(netPayableOf(p as never)).toBe(rs(7_000n));
    const full = purchase("p2", 3_000n, "2026-11-02", 3_000n);
    expect(billState(billsOf(full)[0]!, [], "2026-11-10").status).toBe("PAID");
  });

  it("a farmer's outstanding advance is split from the rest of the balance", () => {
    const info = {
      givenPaise: 1n,
      returnedPaise: 0n,
      adjustedPaise: 0n,
      remainingPaise: rs(5_000n),
    };
    expect(separateAdvance(["FARMER"], rs(-7_000n), info)).toEqual({
      advancePaise: rs(5_000n),
      restPaise: rs(-12_000n),
    });
    expect(separateAdvance(["CUSTOMER"], rs(-7_000n), info)).toEqual({
      advancePaise: 0n,
      restPaise: rs(-7_000n),
    });
  });
});
