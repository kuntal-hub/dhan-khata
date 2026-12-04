/**
 * Profit analysis (DECISIONS D62): one pure, deterministic replay of a Gola's documents, shared
 * by the device and the server, that answers "how much did each sale earn" and "what did the
 * business earn in a period". Integer paise / grams only, the posting's rounding.
 *
 * Costing = weighted average per stock position (product, location, variety, …), exactly like
 * the ledger's posting (`post.ts`), with three additions the ledger does not make:
 *  - a PURCHASE's cost basis = its amount + the expenses linked to it (`Expense.linkedDealId`);
 *  - a CONVERSION moves the consumed paddy's cost (kept at the mill as a memo) out of its
 *    dispatch's cost of goods and into the rice / by-products, plus the milling charges linked to
 *    the conversion: rice cost = consumed paddy cost + milling charges;
 *  - a sale that takes more than the stock held is costed at the position's last known average
 *    and marked PROVISIONAL (so is a sale from stock that has no cost yet).
 * Mill returns of paddy reverse the cost of the returned quantity (as the posting does).
 *
 * A "deal" is a SALE or a MILL_DISPATCH (the mill pays for the paddy, D53). Everything is a dated
 * event, so a period's totals and a deal's lifetime figures come from the same numbers:
 *   per deal:  gross = sales − COGS;  profit = gross − direct expenses (linked to the deal)
 *   period:    trading profit = Σ deal profit + stock adjustments
 *              net profit     = trading profit − general expenses + cash difference
 *              total          = net profit + vehicle business profit (trips, shown apart)
 * Stock value is conserved: opening value + purchases cost (+ capitalised costs) + adjustments
 * − COGS = closing value, exactly (paddy at a mill is a memo: its cost is already in COGS).
 * Backdated, edited and reversed entries change the inputs; the replay gives the new answer.
 */
import { divRoundHalfUp, allocateProportional } from "../rounding";
import { normalizeKey, stockKeyId, transitScopeV2, type StockKeyV2 } from "./post";
import { docOrder } from "./replay";
import { EXPENSE_DEAL_TYPES, type Doc, type DocOf, type Product } from "./schemas";

/** One quintal in grams. */
const QTL_G = 100_000n;

/** The document types profit reads (payments, loads, contras… never change it). */
export const PROFIT_DOC_TYPES = [
  "PURCHASE",
  "SALE",
  "MILL_DISPATCH",
  "MILL_RETURN",
  "CONVERSION",
  "MILL_SETTLEMENT",
  "EXPENSE",
  "STOCK_ADJUST",
  "OPENING",
  "TRIP",
  "DAY_CLOSE",
] as const;

export type DealType = "SALE" | "MILL_DISPATCH";
export type ProvisionalReason = "NEGATIVE_STOCK" | "NO_COST";

export interface DealInfo {
  id: string;
  type: DealType;
  number: string;
  date: string;
  /** Customer, or the mill of a dispatch. */
  partyId: string;
  product: Product;
  varietyId: string;
  /** A sale still an ORDER has no income or cost yet (only linked expenses). */
  confirmed: boolean;
  provisional?: ProvisionalReason;
}

/**
 * What changed a deal's figures, on its own date:
 *  SALE   income (+) or a reduction (− a mill's return credit / settlement cut), with quantity
 *  COGS   cost of goods (+) or a reversal (− paddy returned, paddy turned into rice)
 *  DIRECT an expense linked to the deal
 */
export interface ProfitEvent {
  date: string;
  dealId: string;
  kind: "SALE" | "COGS" | "DIRECT";
  paise: bigint;
  qtyG: bigint;
  /** The document that caused it, and why (for "how it's calculated"). */
  refId: string;
  ref: "SALE" | "DISPATCH" | "RETURN" | "SETTLEMENT" | "CONVERSION" | "EXPENSE";
}

/** A dated profit-and-loss item outside the deals. Signed: + adds to profit, − takes from it. */
export interface PnlItem {
  date: string;
  kind: "GENERAL_EXPENSE" | "STOCK_ADJ" | "CASH_DIFF" | "VEH_INCOME" | "VEH_COST" | "VEH_EXPENSE";
  paise: bigint;
  refId: string;
  categoryCode?: string;
}

/** A dated change of the value of stock we hold (not paddy at a mill). */
export interface StockValueDelta {
  date: string;
  kind: "OPENING" | "PURCHASE" | "CAPITALISED" | "ADJUST" | "COGS";
  paise: bigint;
}

export interface CostPosition {
  key: StockKeyV2;
  qtyG: bigint;
  valuePaise: bigint;
}

export interface ProfitBook {
  deals: Map<string, DealInfo>;
  events: ProfitEvent[];
  items: PnlItem[];
  stock: StockValueDelta[];
  /** Expenses that became part of a cost (purchase / conversion), by the deal they joined. */
  capitalised: Map<string, bigint>;
  positions: Map<string, CostPosition>;
}

interface Pos {
  key: StockKeyV2;
  qtyG: bigint;
  valuePaise: bigint;
  /** Last positive (qty, value): the rate a sale beyond the stock is costed at. */
  lastQtyG: bigint;
  lastValuePaise: bigint;
}

const held = (k: StockKeyV2) => k.location !== "MILL";

/** Replay one Gola's documents (any order in; canonical order inside). Void documents count nothing. */
export function profitBook(docs: readonly Doc[]): ProfitBook {
  const active = docs.filter((d) => d.status === "active");
  const byId = new Map(active.map((d) => [d._id, d] as const));
  const positions = new Map<string, Pos>();
  const book: ProfitBook = {
    deals: new Map(),
    events: [],
    items: [],
    stock: [],
    capitalised: new Map(),
    positions: new Map(),
  };

  // Expenses linked to a deal, by deal (D62): a link to anything else counts as general.
  const linked = new Map<string, Array<DocOf<"EXPENSE">>>();
  const dealOf = (e: DocOf<"EXPENSE">): Doc | undefined => {
    const t = e.linkedDealId ? byId.get(e.linkedDealId) : undefined;
    return t && (EXPENSE_DEAL_TYPES as readonly string[]).includes(t.type) ? t : undefined;
  };
  for (const d of active) {
    if (d.type !== "EXPENSE") continue;
    const t = dealOf(d);
    if (t) linked.set(t._id, [...(linked.get(t._id) ?? []), d]);
  }
  const linkedTotal = (id: string) =>
    (linked.get(id) ?? []).reduce((s, e) => s + BigInt(e.amountPaise), 0n);

  const pos = (k: StockKeyV2): Pos => {
    const key = normalizeKey(k);
    const id = stockKeyId(key);
    let p = positions.get(id);
    if (!p) {
      p = { key, qtyG: 0n, valuePaise: 0n, lastQtyG: 0n, lastValuePaise: 0n };
      positions.set(id, p);
    }
    return p;
  };
  const remember = (p: Pos) => {
    if (p.qtyG > 0n && p.valuePaise > 0n) {
      p.lastQtyG = p.qtyG;
      p.lastValuePaise = p.valuePaise;
    }
  };
  const addIn = (k: StockKeyV2, qtyG: bigint, valuePaise: bigint) => {
    const p = pos(k);
    p.qtyG += qtyG;
    p.valuePaise += valuePaise;
    remember(p);
  };
  /** Take `qtyG` out at weighted average; beyond the stock, at the last known average. */
  const takeOut = (
    k: StockKeyV2,
    qtyG: bigint,
  ): { cost: bigint; provisional?: ProvisionalReason } => {
    const p = pos(k);
    let cost: bigint;
    let provisional: ProvisionalReason | undefined;
    if (p.qtyG > 0n && qtyG <= p.qtyG) {
      cost = qtyG === p.qtyG ? p.valuePaise : divRoundHalfUp(qtyG * p.valuePaise, p.qtyG);
      if (p.valuePaise <= 0n) provisional = "NO_COST";
    } else {
      provisional = "NEGATIVE_STOCK";
      const have = p.qtyG > 0n ? p.qtyG : 0n;
      const base = p.qtyG > 0n ? p.valuePaise : 0n;
      const [rq, rv] =
        p.qtyG > 0n && p.valuePaise > 0n ? [p.qtyG, p.valuePaise] : [p.lastQtyG, p.lastValuePaise];
      cost = base + (rq > 0n ? divRoundHalfUp((qtyG - have) * rv, rq) : 0n);
    }
    p.qtyG -= qtyG;
    p.valuePaise -= cost;
    return { cost, ...(provisional ? { provisional } : {}) };
  };
  /** Value of `qtyG` at a position's average (0 when it holds nothing). */
  const valueAt = (k: StockKeyV2, qtyG: bigint) => {
    const p = pos(k);
    return p.qtyG > 0n ? divRoundHalfUp(qtyG * p.valuePaise, p.qtyG) : 0n;
  };
  const stockDelta = (date: string, kind: StockValueDelta["kind"], paise: bigint) => {
    if (paise !== 0n) book.stock.push({ date, kind, paise });
  };
  const event = (e: ProfitEvent) => {
    if (e.paise !== 0n || e.qtyG !== 0n) book.events.push(e);
  };
  const flag = (dealId: string, reason?: ProvisionalReason) => {
    const deal = book.deals.get(dealId);
    if (deal && reason && !deal.provisional) deal.provisional = reason;
  };

  // Deals first (so an expense may be linked before its deal's date).
  for (const d of active) {
    if (d.type === "SALE")
      book.deals.set(d._id, {
        id: d._id,
        type: "SALE",
        number: d.number,
        date: d.transactionDate,
        partyId: d.partyId,
        product: d.product,
        varietyId: d.varietyId,
        confirmed: d.saleStatus === "CONFIRMED",
      });
    else if (d.type === "MILL_DISPATCH")
      book.deals.set(d._id, {
        id: d._id,
        type: "MILL_DISPATCH",
        number: d.number,
        date: d.dispatchDate,
        partyId: d.millPartyId,
        product: "PADDY",
        varietyId: d.varietyId,
        confirmed: true,
      });
  }

  for (const d of [...active].sort(docOrder)) {
    switch (d.type) {
      case "PURCHASE": {
        const k: StockKeyV2 = {
          product: "PADDY",
          location: d.storeAt,
          varietyId: d.varietyId,
          ...(d.storeAt === "TRANSIT" ? { groupId: transitScopeV2(d) } : {}),
        };
        const extra = linkedTotal(d._id);
        if (extra > 0n) book.capitalised.set(d._id, extra);
        addIn(k, BigInt(d.weight.netG), BigInt(d.totalPaise) + extra);
        stockDelta(d.transactionDate, "PURCHASE", BigInt(d.totalPaise));
        stockDelta(d.transactionDate, "CAPITALISED", extra);
        break;
      }

      case "SALE": {
        if (d.saleStatus !== "CONFIRMED") break;
        const qty = BigInt(d.weight.netG);
        event({
          date: d.transactionDate,
          dealId: d._id,
          kind: "SALE",
          paise: BigInt(d.totalPaise),
          qtyG: qty,
          refId: d._id,
          ref: "SALE",
        });
        // Paddy sold from a mill's stock (legacy) was costed when it was dispatched.
        if (d.source === "MILL") break;
        const k: StockKeyV2 = {
          product: d.product,
          location: d.product === "RICE" ? "WAREHOUSE" : d.source,
          varietyId: d.varietyId,
          ...(d.source === "TRANSIT" ? { groupId: transitScopeV2(d) } : {}),
        };
        const { cost, provisional } = takeOut(k, qty);
        flag(d._id, provisional);
        event({
          date: d.transactionDate,
          dealId: d._id,
          kind: "COGS",
          paise: cost,
          qtyG: 0n,
          refId: d._id,
          ref: "SALE",
        });
        stockDelta(d.transactionDate, "COGS", -cost);
        break;
      }

      case "MILL_DISPATCH": {
        const qty = BigInt(d.weight.netG);
        const { cost, provisional } = takeOut(
          { product: "PADDY", location: "WAREHOUSE", varietyId: d.varietyId },
          qty,
        );
        flag(d._id, provisional);
        addIn(
          {
            product: "PADDY",
            location: "MILL",
            varietyId: d.varietyId,
            millPartyId: d.millPartyId,
          },
          qty,
          cost,
        );
        event({
          date: d.dispatchDate,
          dealId: d._id,
          kind: "SALE",
          paise: BigInt(d.totalValuePaise),
          qtyG: qty,
          refId: d._id,
          ref: "DISPATCH",
        });
        event({
          date: d.dispatchDate,
          dealId: d._id,
          kind: "COGS",
          paise: cost,
          qtyG: 0n,
          refId: d._id,
          ref: "DISPATCH",
        });
        stockDelta(d.dispatchDate, "COGS", -cost);
        break;
      }

      case "MILL_RETURN": {
        const qty = BigInt(d.weight.netG);
        if (d.product === "PADDY") {
          const mill: StockKeyV2 = {
            product: "PADDY",
            location: "MILL",
            varietyId: d.varietyId,
            millPartyId: d.millPartyId,
          };
          // Back to the warehouse at the cost it left with: that cost leaves COGS again …
          const { cost } = takeOut(mill, qty);
          addIn({ product: "PADDY", location: "WAREHOUSE", varietyId: d.varietyId }, qty, cost);
          stockDelta(d.returnDate, "COGS", cost);
          if (book.deals.has(d.dispatchId)) {
            event({
              date: d.returnDate,
              dealId: d.dispatchId,
              kind: "COGS",
              paise: -cost,
              qtyG: 0n,
              refId: d._id,
              ref: "RETURN",
            });
            // … and the mill owes us less (its credit), for less paddy.
            event({
              date: d.returnDate,
              dealId: d.dispatchId,
              kind: "SALE",
              paise: -BigInt(d.totalValuePaise ?? "0"),
              qtyG: -qty,
              refId: d._id,
              ref: "RETURN",
            });
          }
        } else {
          // Rice / by-products: quantity now; their cost comes with the conversion.
          addIn(outputKey(d.product, d.varietyId, d.otherProductName), qty, 0n);
        }
        break;
      }

      case "CONVERSION": {
        const consumed = BigInt(d.paddyConsumedG);
        const { cost } = takeOut(
          {
            product: "PADDY",
            location: "MILL",
            varietyId: d.varietyId,
            millPartyId: d.millPartyId,
          },
          consumed,
        );
        const charges = linkedTotal(d._id);
        if (charges > 0n) book.capitalised.set(d._id, charges);
        if (book.deals.has(d.dispatchId)) {
          // The paddy became our rice: its cost is no longer the dispatch's cost of goods.
          event({
            date: d.conversionDate,
            dealId: d.dispatchId,
            kind: "COGS",
            paise: -cost,
            qtyG: 0n,
            refId: d._id,
            ref: "CONVERSION",
          });
          event({
            date: d.conversionDate,
            dealId: d.dispatchId,
            kind: "SALE",
            paise: 0n,
            qtyG: -consumed,
            refId: d._id,
            ref: "CONVERSION",
          });
        }
        // Rice cost = consumed paddy cost + milling charges, split over the outputs by their
        // entered values when every output has one, else by weight.
        const total = cost + charges;
        const outs = d.outputs.map((o) => {
          const r = byId.get(o.returnId);
          const varietyId = r && r.type === "MILL_RETURN" ? r.varietyId : o.varietyId;
          return { o, key: outputKey(o.product, varietyId, o.name) };
        });
        if (outs.length === 0) break;
        const byValue = outs.every(({ o }) => o.valuePaise && BigInt(o.valuePaise) > 0n);
        const parts = allocateProportional(
          total,
          outs.map(({ o }) => (byValue ? BigInt(o.valuePaise!) : BigInt(o.qtyG))),
        );
        outs.forEach(({ key }, i) => addIn(key, 0n, parts[i]!));
        stockDelta(d.conversionDate, "COGS", cost);
        stockDelta(d.conversionDate, "CAPITALISED", charges);
        break;
      }

      case "MILL_SETTLEMENT": {
        const k: StockKeyV2 = {
          product: "PADDY",
          location: "MILL",
          varietyId: d.varietyId,
          millPartyId: d.millPartyId,
        };
        // Accepted and short paddy leave the mill's stock: a memo, the cost is in COGS already.
        const accepted = BigInt(d.acceptedG);
        const shortfall = BigInt(d.shortfallG);
        if (accepted > 0n) takeOut(k, accepted);
        if (shortfall > 0n) takeOut(k, shortfall);
        if (book.deals.has(d.dispatchId))
          event({
            date: d.transactionDate,
            dealId: d.dispatchId,
            kind: "SALE",
            paise: -BigInt(d.adjustmentPaise),
            qtyG: 0n,
            refId: d._id,
            ref: "SETTLEMENT",
          });
        break;
      }

      case "EXPENSE": {
        const amount = BigInt(d.amountPaise);
        const deal = dealOf(d);
        if (deal && (deal.type === "PURCHASE" || deal.type === "CONVERSION")) break; // in a cost
        if (deal && book.deals.has(deal._id)) {
          event({
            date: d.expenseDate,
            dealId: deal._id,
            kind: "DIRECT",
            paise: amount,
            qtyG: 0n,
            refId: d._id,
            ref: "EXPENSE",
          });
          break;
        }
        book.items.push({
          date: d.expenseDate,
          kind: d.vehicleId ? "VEH_EXPENSE" : "GENERAL_EXPENSE",
          paise: -amount,
          refId: d._id,
          categoryCode: d.categoryCode,
        });
        break;
      }

      case "STOCK_ADJUST": {
        for (const l of d.lines) {
          const k: StockKeyV2 = {
            product: l.product,
            location: l.location,
            ...(l.varietyId ? { varietyId: l.varietyId } : {}),
            ...(l.otherProductName ? { otherProductName: l.otherProductName } : {}),
            ...(l.millPartyId ? { millPartyId: l.millPartyId } : {}),
          };
          const qty = BigInt(l.qtyG);
          let change: bigint;
          if (qty < 0n) change = -takeOut(k, -qty).cost;
          else {
            change = valueAt(k, qty);
            addIn(k, qty, change);
          }
          // Paddy at a mill is the mill's to pay for: its cost is in COGS already.
          if (!held(k)) continue;
          stockDelta(d.transactionDate, "ADJUST", change);
          if (change !== 0n)
            book.items.push({
              date: d.transactionDate,
              kind: "STOCK_ADJ",
              paise: change,
              refId: d._id,
            });
        }
        break;
      }

      case "OPENING": {
        for (const it of d.items) {
          if (it.kind !== "STOCK" || !it.product) continue;
          const k: StockKeyV2 = {
            product: it.product,
            location: it.location ?? "WAREHOUSE",
            ...(it.varietyId ? { varietyId: it.varietyId } : {}),
            ...(it.otherProductName ? { otherProductName: it.otherProductName } : {}),
            ...(it.millPartyId ? { millPartyId: it.millPartyId } : {}),
          };
          addIn(k, BigInt(it.qtyG ?? "0"), BigInt(it.amountPaise));
          if (held(k)) stockDelta(d.transactionDate, "OPENING", BigInt(it.amountPaise));
        }
        break;
      }

      case "TRIP": {
        book.items.push({
          date: d.transactionDate,
          kind: "VEH_INCOME",
          paise: BigInt(d.totalIncomePaise),
          refId: d._id,
        });
        const costs = d.costs.reduce((s, c) => s + BigInt(c.amountPaise), 0n);
        if (costs > 0n)
          book.items.push({
            date: d.transactionDate,
            kind: "VEH_COST",
            paise: -costs,
            refId: d._id,
          });
        break;
      }

      case "DAY_CLOSE": {
        const diff = BigInt(d.diffPaise);
        if (diff !== 0n)
          book.items.push({ date: d.date, kind: "CASH_DIFF", paise: diff, refId: d._id });
        break;
      }

      default:
        break;
    }
  }

  for (const [id, p] of positions)
    book.positions.set(id, { key: p.key, qtyG: p.qtyG, valuePaise: p.valuePaise });
  return book;
}

function outputKey(product: Product, varietyId?: string, name?: string): StockKeyV2 {
  return {
    product,
    location: "WAREHOUSE",
    ...(varietyId ? { varietyId } : {}),
    ...(product === "OTHER" && name ? { otherProductName: name } : {}),
  };
}

// ─── Reading the book ────────────────────────────────────────────────────────────────────────

const inRange = (date: string, from?: string, to?: string) =>
  (!from || date >= from) && (!to || date <= to);

/** paise × 10,000 / base, half-up (basis points); undefined when the base is not positive. */
export function marginBps(part: bigint, base: bigint): bigint | undefined {
  return base > 0n ? divRoundHalfUp(part * 10_000n, base) : undefined;
}

/** paise per quintal of `qtyG`; undefined for no quantity. */
export function perQuintal(paise: bigint, qtyG: bigint): bigint | undefined {
  return qtyG > 0n ? divRoundHalfUp(paise * QTL_G, qtyG) : undefined;
}

export interface DealProfit {
  deal: DealInfo;
  qtyG: bigint;
  salePaise: bigint;
  cogsPaise: bigint;
  directPaise: bigint;
  /** sale − COGS */
  grossPaise: bigint;
  /** gross − direct expenses */
  profitPaise: bigint;
  saleRatePerQtl?: bigint;
  costRatePerQtl?: bigint;
  profitPerQtl?: bigint;
  marginBps?: bigint;
  events: ProfitEvent[];
}

function summarise(deal: DealInfo, events: readonly ProfitEvent[]): DealProfit {
  let qtyG = 0n;
  let salePaise = 0n;
  let cogsPaise = 0n;
  let directPaise = 0n;
  for (const e of events) {
    if (e.kind === "SALE") {
      salePaise += e.paise;
      qtyG += e.qtyG;
    } else if (e.kind === "COGS") cogsPaise += e.paise;
    else directPaise += e.paise;
  }
  const grossPaise = salePaise - cogsPaise;
  const profitPaise = grossPaise - directPaise;
  const out: DealProfit = {
    deal,
    qtyG,
    salePaise,
    cogsPaise,
    directPaise,
    grossPaise,
    profitPaise,
    events: [...events],
  };
  const sr = perQuintal(salePaise, qtyG);
  const cr = perQuintal(cogsPaise, qtyG);
  const pr = perQuintal(profitPaise, qtyG);
  const mg = marginBps(profitPaise, salePaise);
  if (sr !== undefined) out.saleRatePerQtl = sr;
  if (cr !== undefined) out.costRatePerQtl = cr;
  if (pr !== undefined) out.profitPerQtl = pr;
  if (mg !== undefined) out.marginBps = mg;
  return out;
}

/** One deal over its whole life (every return, settlement, conversion and linked expense). */
export function dealProfit(book: ProfitBook, dealId: string): DealProfit | undefined {
  const deal = book.deals.get(dealId);
  if (!deal) return undefined;
  return summarise(
    deal,
    book.events.filter((e) => e.dealId === dealId),
  );
}

/** Deals dated in the range, each over its whole life; most profitable first. */
export function dealsInRange(book: ProfitBook, from?: string, to?: string): DealProfit[] {
  const byDeal = new Map<string, ProfitEvent[]>();
  for (const e of book.events) byDeal.set(e.dealId, [...(byDeal.get(e.dealId) ?? []), e]);
  return [...book.deals.values()]
    .filter((d) => d.confirmed && inRange(d.date, from, to))
    .map((d) => summarise(d, byDeal.get(d.id) ?? []))
    .sort((a, b) =>
      a.profitPaise !== b.profitPaise
        ? a.profitPaise > b.profitPaise
          ? -1
          : 1
        : a.deal.id < b.deal.id
          ? -1
          : 1,
    );
}

export interface PeriodProfit {
  salesPaise: bigint;
  cogsPaise: bigint;
  /** sales − COGS */
  grossPaise: bigint;
  directPaise: bigint;
  /** Stock adjustments (drying, weighing…): + gain, − loss. */
  stockAdjPaise: bigint;
  /** gross − direct + stock adjustments */
  tradingPaise: bigint;
  generalExpensePaise: bigint;
  /** Day-close cash difference: + excess, − shortage. */
  cashDiffPaise: bigint;
  /** trading − general expenses + cash difference */
  netPaise: bigint;
  vehicle: { incomePaise: bigint; costPaise: bigint; expensePaise: bigint; netPaise: bigint };
  /** net + vehicle net */
  totalPaise: bigint;
  qtyG: bigint;
  marginBps?: bigint;
  provisionalDeals: number;
}

export function emptyPeriod(): PeriodProfit {
  return {
    salesPaise: 0n,
    cogsPaise: 0n,
    grossPaise: 0n,
    directPaise: 0n,
    stockAdjPaise: 0n,
    tradingPaise: 0n,
    generalExpensePaise: 0n,
    cashDiffPaise: 0n,
    netPaise: 0n,
    vehicle: { incomePaise: 0n, costPaise: 0n, expensePaise: 0n, netPaise: 0n },
    totalPaise: 0n,
    qtyG: 0n,
    provisionalDeals: 0,
  };
}

/** Recompute the derived lines of a period from its parts. */
function finish(p: PeriodProfit): PeriodProfit {
  p.grossPaise = p.salesPaise - p.cogsPaise;
  p.tradingPaise = p.grossPaise - p.directPaise + p.stockAdjPaise;
  p.netPaise = p.tradingPaise - p.generalExpensePaise + p.cashDiffPaise;
  p.vehicle.netPaise = p.vehicle.incomePaise - p.vehicle.costPaise - p.vehicle.expensePaise;
  p.totalPaise = p.netPaise + p.vehicle.netPaise;
  const mg = marginBps(p.grossPaise - p.directPaise, p.salesPaise);
  if (mg !== undefined) p.marginBps = mg;
  else delete p.marginBps;
  return p;
}

/** Everything dated in the range (events on their own dates). */
export function periodProfit(book: ProfitBook, from?: string, to?: string): PeriodProfit {
  const p = emptyPeriod();
  const provisional = new Set<string>();
  for (const e of book.events) {
    if (!inRange(e.date, from, to)) continue;
    if (e.kind === "SALE") {
      p.salesPaise += e.paise;
      p.qtyG += e.qtyG;
    } else if (e.kind === "COGS") p.cogsPaise += e.paise;
    else p.directPaise += e.paise;
    if (book.deals.get(e.dealId)?.provisional) provisional.add(e.dealId);
  }
  for (const i of book.items) {
    if (!inRange(i.date, from, to)) continue;
    switch (i.kind) {
      case "GENERAL_EXPENSE":
        p.generalExpensePaise -= i.paise;
        break;
      case "STOCK_ADJ":
        p.stockAdjPaise += i.paise;
        break;
      case "CASH_DIFF":
        p.cashDiffPaise += i.paise;
        break;
      case "VEH_INCOME":
        p.vehicle.incomePaise += i.paise;
        break;
      case "VEH_COST":
        p.vehicle.costPaise -= i.paise;
        break;
      case "VEH_EXPENSE":
        p.vehicle.expensePaise -= i.paise;
        break;
    }
  }
  p.provisionalDeals = provisional.size;
  return finish(p);
}

/** Add periods (several Golas: each its own books, combined only for viewing). */
export function sumPeriods(list: readonly PeriodProfit[]): PeriodProfit {
  const p = emptyPeriod();
  for (const x of list) {
    p.salesPaise += x.salesPaise;
    p.cogsPaise += x.cogsPaise;
    p.directPaise += x.directPaise;
    p.stockAdjPaise += x.stockAdjPaise;
    p.generalExpensePaise += x.generalExpensePaise;
    p.cashDiffPaise += x.cashDiffPaise;
    p.vehicle.incomePaise += x.vehicle.incomePaise;
    p.vehicle.costPaise += x.vehicle.costPaise;
    p.vehicle.expensePaise += x.vehicle.expensePaise;
    p.qtyG += x.qtyG;
    p.provisionalDeals += x.provisionalDeals;
  }
  return finish(p);
}

export interface GroupProfit {
  key: string;
  qtyG: bigint;
  salePaise: bigint;
  cogsPaise: bigint;
  directPaise: bigint;
  profitPaise: bigint;
  marginBps?: bigint;
}

/**
 * Deal events in the range grouped by party (customer / mill) or product (product + variety).
 * Σ groups' profit = the period's sales − COGS − direct expenses.
 */
export function profitBy(
  book: ProfitBook,
  by: "party" | "product",
  from?: string,
  to?: string,
): GroupProfit[] {
  const m = new Map<string, GroupProfit>();
  for (const e of book.events) {
    if (!inRange(e.date, from, to)) continue;
    const deal = book.deals.get(e.dealId);
    if (!deal) continue;
    const key = by === "party" ? deal.partyId : `${deal.product}|${deal.varietyId}`;
    const g = m.get(key) ?? {
      key,
      qtyG: 0n,
      salePaise: 0n,
      cogsPaise: 0n,
      directPaise: 0n,
      profitPaise: 0n,
    };
    if (e.kind === "SALE") {
      g.salePaise += e.paise;
      g.qtyG += e.qtyG;
    } else if (e.kind === "COGS") g.cogsPaise += e.paise;
    else g.directPaise += e.paise;
    m.set(key, g);
  }
  return [...m.values()]
    .map((g) => {
      g.profitPaise = g.salePaise - g.cogsPaise - g.directPaise;
      const mg = marginBps(g.profitPaise, g.salePaise);
      return mg !== undefined ? { ...g, marginBps: mg } : g;
    })
    .sort((a, b) =>
      a.profitPaise !== b.profitPaise
        ? a.profitPaise > b.profitPaise
          ? -1
          : 1
        : a.key < b.key
          ? -1
          : 1,
    );
}

/** Profit by day (`YYYY-MM-DD`) or month (`YYYY-MM`) in the range: trading, net and total. */
export function profitTrend(
  book: ProfitBook,
  by: "day" | "month",
  from: string,
  to: string,
): Array<{ period: string; tradingPaise: bigint; netPaise: bigint; totalPaise: bigint }> {
  const keyOf = (date: string) => (by === "day" ? date : date.slice(0, 7));
  const keys = new Set<string>();
  for (const e of book.events) if (inRange(e.date, from, to)) keys.add(keyOf(e.date));
  for (const i of book.items) if (inRange(i.date, from, to)) keys.add(keyOf(i.date));
  return [...keys].sort().map((k) => {
    const lo = by === "day" ? k : `${k}-01`;
    const hi = by === "day" ? k : `${k}-31`;
    const p = periodProfit(book, lo < from ? from : lo, hi > to ? to : hi);
    return {
      period: k,
      tradingPaise: p.tradingPaise,
      netPaise: p.netPaise,
      totalPaise: p.totalPaise,
    };
  });
}

/** Value of the stock we hold at the end of `date` (paddy at a mill excluded: a memo). */
export function stockValueAt(book: ProfitBook, date?: string): bigint {
  return book.stock.reduce((s, x) => (!date || x.date <= date ? s + x.paise : s), 0n);
}

/** The stock-value movement of a range, by kind (the exact reconciliation behind the identity). */
export function stockMovement(
  book: ProfitBook,
  from: string,
  to: string,
): Record<StockValueDelta["kind"], bigint> & { opening: bigint; closing: bigint } {
  const out = {
    OPENING: 0n,
    PURCHASE: 0n,
    CAPITALISED: 0n,
    ADJUST: 0n,
    COGS: 0n,
    opening: 0n,
    closing: 0n,
  };
  for (const x of book.stock) {
    if (x.date < from) out.opening += x.paise;
    else if (x.date <= to) out[x.kind] += x.paise;
  }
  out.closing = out.opening + out.OPENING + out.PURCHASE + out.CAPITALISED + out.ADJUST + out.COGS;
  return out;
}

/** JSON-safe summary (strings for every amount): what the server returns and tests compare. */
export function serialisePeriod(p: PeriodProfit): Record<string, string | number> {
  return {
    salesPaise: p.salesPaise.toString(),
    cogsPaise: p.cogsPaise.toString(),
    grossPaise: p.grossPaise.toString(),
    directPaise: p.directPaise.toString(),
    stockAdjPaise: p.stockAdjPaise.toString(),
    tradingPaise: p.tradingPaise.toString(),
    generalExpensePaise: p.generalExpensePaise.toString(),
    cashDiffPaise: p.cashDiffPaise.toString(),
    netPaise: p.netPaise.toString(),
    vehicleIncomePaise: p.vehicle.incomePaise.toString(),
    vehicleCostPaise: p.vehicle.costPaise.toString(),
    vehicleExpensePaise: p.vehicle.expensePaise.toString(),
    vehicleNetPaise: p.vehicle.netPaise.toString(),
    totalPaise: p.totalPaise.toString(),
    qtyG: p.qtyG.toString(),
    provisionalDeals: p.provisionalDeals,
  };
}
