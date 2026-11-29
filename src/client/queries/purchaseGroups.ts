/**
 * Grouped view of one farmer's purchases in a chosen period: purchases of the SAME variety at
 * the SAME rate (paise per quintal) are shown as one row with summed weight / amount / due.
 * Display only, never stored. A void purchase is never merged (its money must not be added).
 */
import type { PayFilter } from "@/domain/v2/payments";
import type { PurchaseRow } from "./purchases";

export interface PurchaseGroup {
  key: string;
  /** In the input order (newest first from `purchaseRows`). */
  rows: PurchaseRow[];
  netG: bigint;
  totalPaise: bigint;
  /** Σ of what is still due on each purchase (an overpaid one adds nothing). */
  duePaise: bigint;
  status: PayFilter;
  fromDate: string;
  toDate: string;
}

export function groupKeyOf(r: PurchaseRow): string {
  return r.doc.status === "void"
    ? `void:${r.doc._id}`
    : `${r.doc.varietyId}|${r.doc.ratePaisePerQtl}`;
}

function statusOf(rows: readonly PurchaseRow[]): PayFilter {
  if (rows.some((r) => r.state.overdue)) return "OVERDUE";
  if (rows.every((r) => r.state.status === "PAID")) return "PAID";
  if (rows.some((r) => r.state.status !== "UNPAID")) return "PARTIAL";
  return "UNPAID";
}

/** Groups keep the order of their newest purchase. */
export function groupPurchaseRows(rows: readonly PurchaseRow[]): PurchaseGroup[] {
  const byKey = new Map<string, PurchaseRow[]>();
  for (const r of rows) {
    const k = groupKeyOf(r);
    const list = byKey.get(k);
    if (list) list.push(r);
    else byKey.set(k, [r]);
  }
  const out: PurchaseGroup[] = [];
  for (const [key, list] of byKey) {
    let netG = 0n;
    let totalPaise = 0n;
    let duePaise = 0n;
    let fromDate = list[0]!.doc.transactionDate;
    let toDate = fromDate;
    for (const r of list) {
      netG += BigInt(r.doc.weight.netG);
      totalPaise += BigInt(r.doc.totalPaise);
      if (r.doc.status === "active" && r.state.duePaise > 0n) duePaise += r.state.duePaise;
      const d = r.doc.transactionDate;
      if (d < fromDate) fromDate = d;
      if (d > toDate) toDate = d;
    }
    out.push({
      key,
      rows: list,
      netG,
      totalPaise,
      duePaise,
      status: statusOf(list),
      fromDate,
      toDate,
    });
  }
  return out;
}
