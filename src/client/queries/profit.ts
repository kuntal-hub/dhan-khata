/**
 * Profit analysis reads for one Gola (DECISIONS D62): the pure engine (`domain/v2/profit`) over
 * the Gola's documents on this device, so it works offline and changes the moment a document
 * does. All-Gola views live in `queries/consolidated/profit.ts`.
 */
import {
  PROFIT_DOC_TYPES,
  dealProfit,
  dealsInRange,
  periodProfit,
  profitBook,
  profitBy,
  profitTrend,
  stockMovement,
  type DealProfit,
  type GroupProfit,
  type PeriodProfit,
  type ProfitBook,
} from "@/domain/v2/profit";
import { addDays, diffDays, todayIST } from "@/domain/dates";
import { businessDate, type Doc } from "@/domain/schemas";
import { db } from "../db/dexie";

export async function profitDocs(godownId: string): Promise<Doc[]> {
  const lists = await Promise.all(
    PROFIT_DOC_TYPES.map((t) =>
      db().vouchers.where("[godownId+type]").equals([godownId, t]).toArray(),
    ),
  );
  return lists.flat().filter((d) => d.godownId === godownId);
}

/** Last book per Gola, kept while its documents are unchanged (several cards read it at once). */
const cache = new Map<string, { sig: string; book: ProfitBook }>();

function signature(docs: readonly Doc[]): string {
  let revs = 0;
  let last = "";
  for (const d of docs) {
    revs += d.rev; // float-ok: revision counter, not money
    if (d.updatedAt > last) last = d.updatedAt;
  }
  return `${docs.length}|${revs}|${last}`;
}

export async function golaProfitBook(godownId: string, docs?: Doc[]): Promise<ProfitBook> {
  const all = docs ?? (await profitDocs(godownId));
  const sig = signature(all);
  const hit = cache.get(godownId);
  if (hit && hit.sig === sig && !docs) return hit.book;
  const book = profitBook(all);
  if (!docs) cache.set(godownId, { sig, book });
  return book;
}

/** One sale's / dispatch's profit over its whole life (view pages). */
export async function saleProfit(
  godownId: string,
  dealId: string,
): Promise<DealProfit | undefined> {
  return dealProfit(await golaProfitBook(godownId), dealId);
}

/**
 * Live preview for the sale form: the book with `draft` in place of the sale being edited
 * (`exceptId`), so the cost is the average at the draft's date and place.
 */
export async function previewSaleProfit(
  godownId: string,
  draft: Doc,
  exceptId?: string,
): Promise<DealProfit | undefined> {
  const docs = (await profitDocs(godownId)).filter(
    (d) => d._id !== draft._id && d._id !== exceptId,
  );
  return dealProfit(profitBook([...docs, draft]), draft._id);
}

export interface ProfitView {
  period: PeriodProfit;
  deals: DealProfit[];
  byParty: GroupProfit[];
  byProduct: GroupProfit[];
  trend: Array<{ period: string; tradingPaise: bigint; netPaise: bigint; totalPaise: bigint }>;
  stock: ReturnType<typeof stockMovement>;
}

/** Everything the Profit tab shows for a range. */
export async function profitView(godownId: string, from: string, to: string): Promise<ProfitView> {
  const book = await golaProfitBook(godownId);
  const by = diffDays(from, to) <= 62 ? "day" : "month";
  return {
    period: periodProfit(book, from, to),
    deals: dealsInRange(book, from, to),
    byParty: profitBy(book, "party", from, to),
    byProduct: profitBy(book, "product", from, to),
    trend: profitTrend(book, by, from, to),
    stock: stockMovement(book, from, to),
  };
}

export interface LinkableDeal {
  id: string;
  type: "PURCHASE" | "SALE" | "MILL_DISPATCH" | "CONVERSION";
  number: string;
  date: string;
  partyName: string;
}

/**
 * Deals an expense can be linked to (D62): the Gola's active purchases, sales, mill dispatches
 * and conversions of the last `days` days, newest first, plus `keepId` (the current link) always.
 */
export async function linkableDeals(
  godownId: string,
  keepId?: string,
  days = 90,
): Promise<LinkableDeal[]> {
  const since = addDays(todayIST(), -days);
  const types = ["PURCHASE", "SALE", "MILL_DISPATCH", "CONVERSION"] as const;
  const lists = await Promise.all(
    types.map((t) => db().vouchers.where("[godownId+type]").equals([godownId, t]).toArray()),
  );
  const docs = lists
    .flat()
    // The current link always shows (even if that deal was reversed since: the user can unlink).
    .filter((d) => d._id === keepId || (d.status === "active" && businessDate(d) >= since));
  const partyIds = docs.map((d) =>
    d.type === "MILL_DISPATCH" || d.type === "CONVERSION"
      ? d.millPartyId
      : "partyId" in d
        ? d.partyId
        : "",
  );
  const parties = await db().parties.bulkGet([...new Set(partyIds.filter(Boolean))] as string[]);
  const name = new Map(parties.filter((p) => !!p).map((p) => [p!._id, p!.name] as const));
  return docs
    .map((d, i) => ({
      id: d._id,
      type: d.type as LinkableDeal["type"],
      number: d.number,
      date: businessDate(d),
      partyName: name.get(partyIds[i] ?? "") ?? "",
    }))
    .sort((a, b) =>
      a.date !== b.date ? (a.date < b.date ? 1 : -1) : a.number < b.number ? 1 : -1,
    );
}

/** Period profit of a range (summary cards, reports). */
export async function golaProfit(godownId: string, from?: string, to?: string) {
  return periodProfit(await golaProfitBook(godownId), from, to);
}
