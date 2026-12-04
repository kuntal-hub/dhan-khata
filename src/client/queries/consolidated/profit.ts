/**
 * "সব গোলা একসাথে" profit (DECISIONS D62): each Gola's profit from its own books only, side by
 * side, and their sum. Read-only. A transfer between Golas is a sale in one and a purchase in the
 * other, exactly as in their books.
 */
import {
  sumPeriods,
  type DealProfit,
  type GroupProfit,
  type PeriodProfit,
} from "@/domain/v2/profit";
import { profitView, type ProfitView } from "../profit";

export interface ConsolidatedProfit {
  golas: Array<{ godownId: string; view: ProfitView }>;
  period: PeriodProfit;
  deals: Array<DealProfit & { godownId: string }>;
  byParty: Array<GroupProfit & { godownId: string }>;
  byProduct: GroupProfit[];
  trend: ProfitView["trend"];
}

export async function consolidatedProfit(
  godownIds: readonly string[],
  from: string,
  to: string,
): Promise<ConsolidatedProfit> {
  const golas = await Promise.all(
    godownIds.map(async (godownId) => ({ godownId, view: await profitView(godownId, from, to) })),
  );
  const trend = new Map<string, { tradingPaise: bigint; netPaise: bigint; totalPaise: bigint }>();
  for (const g of golas)
    for (const t of g.view.trend) {
      const x = trend.get(t.period) ?? { tradingPaise: 0n, netPaise: 0n, totalPaise: 0n };
      x.tradingPaise += t.tradingPaise;
      x.netPaise += t.netPaise;
      x.totalPaise += t.totalPaise;
      trend.set(t.period, x);
    }
  // Products are named alike across Golas (paddy / rice + variety key per Gola): kept per Gola key.
  const byProduct = new Map<string, GroupProfit>();
  for (const g of golas)
    for (const p of g.view.byProduct) {
      const key = `${g.godownId}|${p.key}`;
      byProduct.set(key, { ...p, key });
    }
  return {
    golas,
    period: sumPeriods(golas.map((g) => g.view.period)),
    deals: golas
      .flatMap((g) => g.view.deals.map((d) => ({ ...d, godownId: g.godownId })))
      .sort((a, b) => (a.profitPaise > b.profitPaise ? -1 : a.profitPaise < b.profitPaise ? 1 : 0)),
    byParty: golas.flatMap((g) => g.view.byParty.map((p) => ({ ...p, godownId: g.godownId }))),
    byProduct: [...byProduct.values()],
    trend: [...trend.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([period, v]) => ({ period, ...v })),
  };
}
