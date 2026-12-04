/**
 * Profit analysis engine (DECISIONS D62), pure:
 *  - the worked example: 50 qtl @ ₹2,400 + 50 qtl @ ₹2,600 → average ₹2,500; sell 40 qtl @ ₹2,800
 *    → COGS ₹1,00,000, profit ₹12,000; ₹1,500 transport linked to the sale → ₹10,500
 *  - Σ per-sale gross profit = total sales − total COGS
 *  - opening stock value + purchases cost − COGS = closing stock value, exactly
 *  - linked purchase costs, mill dispatch / return / settlement, rice from a conversion
 *  - negative stock → provisional; backdated / reversed entries recompute; order never matters
 *  - net profit = trading − general expenses; vehicle profit apart, then added
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Doc } from "@/domain/v2/schemas";
import {
  dealProfit,
  dealsInRange,
  periodProfit,
  profitBook,
  profitBy,
  profitTrend,
  serialisePeriod,
  stockMovement,
  stockValueAt,
} from "@/domain/v2/profit";
import { QTL, RS, doc, manual, opening, purchase, sale } from "../helpers/v2";

const d = (md: string) => `2026-${md}`;

const expense = (date: string, rs: bigint, extra: Record<string, unknown> = {}) =>
  doc("EXPENSE", date, {
    title: "cost",
    categoryCode: "TRANSPORT",
    amountPaise: (rs * RS).toString(),
    expenseDate: date,
    ...extra,
  } as never);

function example() {
  const p1 = purchase(d("10-01"), "F1", "V1", 50n * QTL, 2400n * RS);
  const p2 = purchase(d("10-02"), "F2", "V1", 50n * QTL, 2600n * RS);
  const s = sale(d("10-05"), "C1", "V1", 40n * QTL, 2800n * RS);
  return { p1, p2, s };
}

describe("the worked example", () => {
  it("average ₹2,500; sell 40 qtl @ ₹2,800 → COGS ₹1,00,000, profit ₹12,000", () => {
    const { p1, p2, s } = example();
    const book = profitBook([p1, p2, s]);
    const r = dealProfit(book, s._id)!;
    expect(r.qtyG).toBe(40n * QTL);
    expect(r.salePaise).toBe(1_12_000n * RS);
    expect(r.costRatePerQtl).toBe(2_500n * RS);
    expect(r.saleRatePerQtl).toBe(2_800n * RS);
    expect(r.cogsPaise).toBe(1_00_000n * RS);
    expect(r.grossPaise).toBe(12_000n * RS);
    expect(r.directPaise).toBe(0n);
    expect(r.profitPaise).toBe(12_000n * RS);
    expect(r.profitPerQtl).toBe(300n * RS);
    expect(r.marginBps).toBe(1071n); // 12,000 / 1,12,000 = 10.71 %
    expect(r.deal.provisional).toBeUndefined();
  });

  it("₹1,500 transport linked to the sale → ₹10,500; not a general expense", () => {
    const { p1, p2, s } = example();
    const tr = expense(d("10-06"), 1_500n, { linkedDealId: s._id });
    const book = profitBook([p1, p2, s, tr]);
    const r = dealProfit(book, s._id)!;
    expect(r.grossPaise).toBe(12_000n * RS);
    expect(r.directPaise).toBe(1_500n * RS);
    expect(r.profitPaise).toBe(10_500n * RS);
    const p = periodProfit(book, d("10-01"), d("10-31"));
    expect(p.generalExpensePaise).toBe(0n);
    expect(p.tradingPaise).toBe(10_500n * RS);
    expect(p.netPaise).toBe(10_500n * RS);
  });
});

describe("identities", () => {
  it("Σ per-sale gross = sales − COGS; opening + purchases − COGS = closing, exactly", () => {
    const op = opening(d("09-30"), [
      {
        kind: "STOCK",
        product: "PADDY",
        varietyId: "V1",
        location: "WAREHOUSE",
        qtyG: (10n * QTL).toString(),
        amountPaise: (23_333n * RS + 33n).toString(),
      },
    ]);
    const { p1, p2, s } = example();
    const s2 = sale(d("10-07"), "C2", "V1", 33n * QTL + 333n, 2_777n * RS);
    const s3 = sale(d("10-09"), "C1", "V1", 7n * QTL + 7n, 2_901n * RS);
    const book = profitBook([op, p1, p2, s, s2, s3]);
    const deals = dealsInRange(book);
    const p = periodProfit(book);
    expect(deals.reduce((x, r) => x + r.grossPaise, 0n)).toBe(p.salesPaise - p.cogsPaise);
    const mv = stockMovement(book, d("10-01"), d("10-31"));
    expect(mv.opening).toBe(23_333n * RS + 33n);
    expect(mv.opening + mv.PURCHASE - p.cogsPaise).toBe(mv.closing);
    expect(mv.closing).toBe(stockValueAt(book));
    // The positions hold exactly that value.
    const held = [...book.positions.values()].filter((x) => x.key.location !== "MILL");
    expect(held.reduce((x, y) => x + y.valuePaise, 0n)).toBe(mv.closing);
  });

  it("property: value conserved and Σ deals = period, for any purchases and sales", () => {
    const step = fc.record({
      buy: fc.boolean(),
      qtl: fc.integer({ min: 1, max: 80 }),
      grams: fc.integer({ min: 0, max: 99_999 }),
      rate: fc.integer({ min: 1_500, max: 3_500 }),
      day: fc.integer({ min: 1, max: 28 }),
    });
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 25 }), (steps) => {
        const docs: Doc[] = steps.map((x, i) => {
          const date = `2026-08-${String(x.day).padStart(2, "0")}`;
          const g = BigInt(x.qtl) * QTL + BigInt(x.grams);
          const rate = BigInt(x.rate) * RS;
          return x.buy
            ? purchase(date, "F1", "V1", g, rate, { _id: `p${i}` })
            : sale(date, "C1", "V1", g, rate, { _id: `s${i}` });
        });
        const book = profitBook(docs);
        const p = periodProfit(book);
        const deals = dealsInRange(book);
        expect(deals.reduce((s, r) => s + r.grossPaise, 0n)).toBe(p.salesPaise - p.cogsPaise);
        const mv = stockMovement(book, "2026-08-01", "2026-08-31");
        expect(mv.opening + mv.PURCHASE - p.cogsPaise).toBe(mv.closing);
        const held = [...book.positions.values()].reduce((s, x) => s + x.valuePaise, 0n);
        expect(held).toBe(mv.closing);
        // Same answer whatever order the documents come in.
        expect(serialisePeriod(periodProfit(profitBook([...docs].reverse())))).toEqual(
          serialisePeriod(p),
        );
      }),
      { numRuns: 60 },
    );
  });
});

describe("costs and mills", () => {
  it("a purchase's linked cost is part of its cost basis (capitalised, not an expense)", () => {
    const p = purchase(d("10-01"), "F1", "V1", 10n * QTL, 2_000n * RS);
    const unload = expense(d("10-03"), 1_000n, { categoryCode: "LABOUR", linkedDealId: p._id });
    const s = sale(d("10-05"), "C1", "V1", 5n * QTL, 2_500n * RS);
    const book = profitBook([p, unload, s]);
    const r = dealProfit(book, s._id)!;
    expect(r.costRatePerQtl).toBe(2_100n * RS);
    expect(r.cogsPaise).toBe(10_500n * RS);
    expect(r.profitPaise).toBe(2_000n * RS);
    expect(book.capitalised.get(p._id)).toBe(1_000n * RS);
    const pp = periodProfit(book);
    expect(pp.generalExpensePaise).toBe(0n);
    const mv = stockMovement(book, d("10-01"), d("10-31"));
    expect(mv.PURCHASE + mv.CAPITALISED - pp.cogsPaise).toBe(mv.closing);
    expect(mv.closing).toBe(10_500n * RS);
  });

  it("mill dispatch: the mill pays; a paddy return reverses its cost and credit; a cut reduces it", () => {
    const p = purchase(d("10-01"), "F1", "V1", 20n * QTL, 2_400n * RS);
    const di = doc("MILL_DISPATCH", d("10-02"), {
      millPartyId: "M1",
      dispatchDate: d("10-02"),
      varietyId: "V1",
      weight: manual(10n * QTL),
      ratePaisePerQtl: (2_600n * RS).toString(),
      totalValuePaise: "0",
    });
    const ret = doc("MILL_RETURN", d("10-03"), {
      dispatchId: di._id,
      millPartyId: "M1",
      returnDate: d("10-03"),
      product: "PADDY",
      varietyId: "V1",
      weight: manual(2n * QTL),
      ratePaisePerQtl: di.ratePaisePerQtl,
      dedupeKey: "",
    });
    const st = doc("MILL_SETTLEMENT", d("10-10"), {
      dispatchId: di._id,
      millPartyId: "M1",
      varietyId: "V1",
      dispatchRatePaisePerQtl: di.ratePaisePerQtl,
      transactionDate: d("10-10"),
      acceptedG: (8n * QTL).toString(),
      finalRatePaisePerQtl: di.ratePaisePerQtl,
      deductionPaise: (400n * RS).toString(),
      shortfallG: "0",
      billedPaise: "0",
      finalValuePaise: "0",
      adjustmentPaise: "0",
    });
    const book = profitBook([p, di, ret, st]);
    const r = dealProfit(book, di._id)!;
    expect(r.deal).toMatchObject({ type: "MILL_DISPATCH", partyId: "M1" });
    expect(r.qtyG).toBe(8n * QTL);
    // 26,000 − 5,200 (return credit) − 400 (cut)
    expect(r.salePaise).toBe(20_400n * RS);
    // 24,000 − 4,800 back to the warehouse
    expect(r.cogsPaise).toBe(19_200n * RS);
    expect(r.profitPaise).toBe(1_200n * RS);
    // The returned paddy is ours again, at the cost it left with.
    expect(stockValueAt(book)).toBe(28_800n * RS);
    // By date: the cut lands on the settlement day.
    expect(periodProfit(book, d("10-10"), d("10-10")).salesPaise).toBe(-400n * RS);
  });

  it("rice from a conversion costs the consumed paddy + milling charges", () => {
    const p = purchase(d("10-01"), "F1", "V1", 10n * QTL, 2_000n * RS);
    // A milling job: the mill pays nothing for the paddy (rate 0).
    const di = doc("MILL_DISPATCH", d("10-02"), {
      millPartyId: "M1",
      dispatchDate: d("10-02"),
      varietyId: "V1",
      weight: manual(10n * QTL),
      ratePaisePerQtl: "0",
      totalValuePaise: "0",
    });
    const rice = doc("MILL_RETURN", d("10-05"), {
      dispatchId: di._id,
      millPartyId: "M1",
      returnDate: d("10-05"),
      product: "RICE",
      varietyId: "R1",
      weight: manual(6n * QTL),
      dedupeKey: "",
    });
    const bran = doc("MILL_RETURN", d("10-05"), {
      dispatchId: di._id,
      millPartyId: "M1",
      returnDate: d("10-05"),
      product: "OTHER",
      otherProductName: "BRAN",
      weight: manual(2n * QTL),
      dedupeKey: "",
    });
    const conv = doc("CONVERSION", d("10-05"), {
      dispatchId: di._id,
      millPartyId: "M1",
      varietyId: "V1",
      conversionDate: d("10-05"),
      paddyConsumedG: (10n * QTL).toString(),
      outputs: [
        { returnId: rice._id, product: "RICE", varietyId: "R1", qtyG: (6n * QTL).toString() },
        { returnId: bran._id, product: "OTHER", name: "BRAN", qtyG: (2n * QTL).toString() },
      ],
      lossG: (2n * QTL).toString(),
    });
    const charge = expense(d("10-06"), 1_000n, {
      categoryCode: "MILL_CHARGES",
      partyId: "M1",
      linkedDealId: conv._id,
    });
    const sell = sale(d("10-08"), "C1", "R1", 3n * QTL, 4_000n * RS, {}, { product: "RICE" });
    const book = profitBook([p, di, rice, bran, conv, charge, sell]);
    // The dispatch's cost moved to the rice: it neither earns nor loses.
    expect(dealProfit(book, di._id)).toMatchObject({ salePaise: 0n, cogsPaise: 0n, qtyG: 0n });
    // Rice 6 qtl + bran 2 qtl carry 20,000 + 1,000, by weight: rice 15,750.
    const r = dealProfit(book, sell._id)!;
    expect(r.cogsPaise).toBe(7_875n * RS);
    expect(r.profitPaise).toBe(4_125n * RS);
    expect(r.deal.provisional).toBeUndefined();
    const pp = periodProfit(book);
    expect(pp.generalExpensePaise).toBe(0n);
    const mv = stockMovement(book, d("10-01"), d("10-31"));
    expect(mv.PURCHASE + mv.CAPITALISED - pp.cogsPaise).toBe(mv.closing);
    expect(mv.closing).toBe(21_000n * RS - 7_875n * RS);
  });
});

describe("provisional, backdating and reversal", () => {
  it("a sale beyond the stock is costed at the average and marked provisional", () => {
    const p = purchase(d("10-01"), "F1", "V1", 5n * QTL, 2_000n * RS);
    const s = sale(d("10-02"), "C1", "V1", 10n * QTL, 2_500n * RS);
    const book = profitBook([p, s]);
    const r = dealProfit(book, s._id)!;
    expect(r.deal.provisional).toBe("NEGATIVE_STOCK");
    expect(r.cogsPaise).toBe(20_000n * RS);
    expect(periodProfit(book).provisionalDeals).toBe(1);
    // A purchase backdated before the sale makes it exact.
    const back = purchase(d("10-01"), "F2", "V1", 5n * QTL, 2_200n * RS);
    const fixed = dealProfit(profitBook([p, back, s]), s._id)!;
    expect(fixed.deal.provisional).toBeUndefined();
    expect(fixed.cogsPaise).toBe(21_000n * RS);
  });

  it("rice that has no cost yet is provisional", () => {
    const di = doc("MILL_DISPATCH", d("10-02"), {
      millPartyId: "M1",
      dispatchDate: d("10-02"),
      varietyId: "V1",
      weight: manual(QTL),
      ratePaisePerQtl: "0",
      totalValuePaise: "0",
    });
    const rice = doc("MILL_RETURN", d("10-03"), {
      dispatchId: di._id,
      millPartyId: "M1",
      returnDate: d("10-03"),
      product: "RICE",
      varietyId: "R1",
      weight: manual(QTL),
      dedupeKey: "",
    });
    const s = sale(d("10-04"), "C1", "R1", QTL, 4_000n * RS, {}, { product: "RICE" });
    expect(dealProfit(profitBook([di, rice, s]), s._id)!.deal.provisional).toBe("NO_COST");
  });

  it("an edit or reversal recomputes every later sale deterministically", () => {
    const { p1, p2, s } = example();
    const later = sale(d("10-20"), "C2", "V1", 10n * QTL, 3_000n * RS);
    const before = dealProfit(profitBook([p1, p2, s, later]), later._id)!;
    expect(before.cogsPaise).toBe(25_000n * RS);
    // Reverse the first sale: the later one still costs the average (2,500).
    const voided = { ...s, status: "void" as const };
    const book = profitBook([p1, p2, voided, later]);
    expect(dealProfit(book, s._id)).toBeUndefined();
    expect(dealProfit(book, later._id)!.cogsPaise).toBe(25_000n * RS);
    // A dearer purchase backdated before the later sale raises its cost.
    const p3 = purchase(d("10-10"), "F3", "V1", 40n * QTL, 2_800n * RS);
    expect(dealProfit(profitBook([p1, p2, s, p3, later]), later._id)!.cogsPaise).toBe(26_200n * RS);
  });
});

describe("the period", () => {
  it("net = trading − general expenses; vehicle profit apart, then added", () => {
    const { p1, p2, s } = example();
    const office = expense(d("10-06"), 2_000n, { categoryCode: "OFFICE" });
    const veh = expense(d("10-06"), 500n, { categoryCode: "DIESEL", vehicleId: "VH1" });
    const trip = doc("TRIP", d("10-07"), {
      transactionDate: d("10-07"),
      customerPartyId: "C9",
      vehicleId: "VH1",
      loadingLocation: "A",
      destination: "B",
      rateMode: "FIXED",
      ratePaise: (5_000n * RS).toString(),
      totalIncomePaise: (5_000n * RS).toString(),
      costs: [{ id: "c1", kind: "DIESEL", amountPaise: (1_200n * RS).toString() }],
    });
    const adj = doc("STOCK_ADJUST", d("10-08"), {
      transactionDate: d("10-08"),
      lines: [
        {
          product: "PADDY",
          varietyId: "V1",
          location: "WAREHOUSE",
          qtyG: (-QTL).toString(),
          reason: "DRYING",
        },
      ],
    });
    const book = profitBook([p1, p2, s, office, veh, trip, adj]);
    const p = periodProfit(book, d("10-01"), d("10-31"));
    expect(p.grossPaise).toBe(12_000n * RS);
    expect(p.stockAdjPaise).toBe(-2_500n * RS);
    expect(p.tradingPaise).toBe(9_500n * RS);
    expect(p.generalExpensePaise).toBe(2_000n * RS);
    expect(p.netPaise).toBe(7_500n * RS);
    expect(p.vehicle).toEqual({
      incomePaise: 5_000n * RS,
      costPaise: 1_200n * RS,
      expensePaise: 500n * RS,
      netPaise: 3_300n * RS,
    });
    expect(p.totalPaise).toBe(10_800n * RS);
    // Today only: just the sale.
    expect(periodProfit(book, d("10-05"), d("10-05")).netPaise).toBe(12_000n * RS);
    // Trend by day adds up to the range.
    const trend = profitTrend(book, "day", d("10-01"), d("10-31"));
    expect(trend.reduce((x, t) => x + t.totalPaise, 0n)).toBe(p.totalPaise);
  });

  it("by party and by product add up to the deals", () => {
    const { p1, p2, s } = example();
    const s2 = sale(d("10-06"), "C2", "V1", 10n * QTL, 2_400n * RS);
    const book = profitBook([p1, p2, s, s2]);
    const parties = profitBy(book, "party");
    expect(parties.map((g) => [g.key, g.profitPaise])).toEqual([
      ["C1", 12_000n * RS],
      ["C2", -1_000n * RS],
    ]);
    const products = profitBy(book, "product");
    expect(products).toHaveLength(1);
    expect(products[0]!.profitPaise).toBe(11_000n * RS);
    // Top first, least last.
    expect(dealsInRange(book).map((r) => r.deal.id)).toEqual([s._id, s2._id]);
  });
});
