import { describe, expect, it } from "vitest";
import { groupPurchaseRows } from "@/client/queries/purchaseGroups";
import type { PurchaseRow } from "@/client/queries/purchases";
import type { PayStatus } from "@/domain/v2/payments";

let n = 0;
function row(o: {
  variety?: string;
  rate?: string;
  date?: string;
  netG?: string;
  total?: string;
  due?: bigint;
  status?: PayStatus;
  overdue?: boolean;
  void?: boolean;
}): PurchaseRow {
  n += 1;
  return {
    doc: {
      _id: `p${n}`,
      status: o.void ? "void" : "active",
      varietyId: o.variety ?? "minikit",
      ratePaisePerQtl: o.rate ?? "210000",
      transactionDate: o.date ?? "2026-11-20",
      weight: { netG: o.netG ?? "100000" },
      totalPaise: o.total ?? "210000",
    },
    state: {
      duePaise: o.due ?? 0n,
      paidPaise: 0n,
      status: o.status ?? "PAID",
      overdue: o.overdue ?? false,
      overdueDays: 0,
    },
  } as unknown as PurchaseRow;
}

describe("groupPurchaseRows", () => {
  it("merges same variety + same rate and sums weight, amount and due", () => {
    const g = groupPurchaseRows([
      row({ date: "2026-11-25", netG: "150000", total: "315000", due: 15000n, status: "PARTIAL" }),
      row({ date: "2026-11-21", netG: "100000", total: "210000", due: 210000n, status: "UNPAID" }),
      row({ date: "2026-11-23", netG: "50000", total: "105000" }),
    ]);
    expect(g).toHaveLength(1);
    expect(g[0]!.rows).toHaveLength(3);
    expect(g[0]!.netG).toBe(300000n);
    expect(g[0]!.totalPaise).toBe(630000n);
    expect(g[0]!.duePaise).toBe(225000n);
    expect(g[0]!.status).toBe("PARTIAL");
    expect([g[0]!.fromDate, g[0]!.toDate]).toEqual(["2026-11-21", "2026-11-25"]);
  });

  it("keeps a different rate or a different variety apart, in newest-first order", () => {
    const g = groupPurchaseRows([
      row({ rate: "220000" }),
      row({ rate: "210000" }),
      row({ variety: "swarna", rate: "210000" }),
      row({ rate: "220000" }),
    ]);
    expect(g.map((x) => x.rows.length)).toEqual([2, 1, 1]);
    expect(g[0]!.rows.map((r) => r.doc.ratePaisePerQtl)).toEqual(["220000", "220000"]);
  });

  it("never merges a void purchase and ignores overpayment in the due", () => {
    const g = groupPurchaseRows([
      row({ void: true, due: 210000n, status: "UNPAID" }),
      row({ due: -5000n }),
      row({ void: true }),
    ]);
    expect(g).toHaveLength(3);
    expect(g.every((x) => x.duePaise === 0n)).toBe(true);
  });

  it("status: overdue wins, all paid = PAID, nothing paid = UNPAID", () => {
    const st = (...rows: PurchaseRow[]) => groupPurchaseRows(rows)[0]!.status;
    expect(st(row({}), row({ due: 1n, status: "PARTIAL", overdue: true }))).toBe("OVERDUE");
    expect(st(row({}), row({}))).toBe("PAID");
    expect(st(row({ due: 1n, status: "UNPAID" }), row({ due: 1n, status: "UNPAID" }))).toBe(
      "UNPAID",
    );
    expect(st(row({}), row({ due: 1n, status: "UNPAID" }))).toBe("PARTIAL");
  });
});
