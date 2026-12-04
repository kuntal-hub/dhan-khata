"use client";

/**
 * Dashboard → লাভ / Profit (DECISIONS D62): today / week / month / custom (the dashboard's range),
 * this Gola or all Golas. Net profit with every line of how it's calculated, vehicle business
 * profit apart and then added, a trend, by party / mill and by product, the most and least
 * profitable sales, the stock value check, print / Excel. Read from this device: offline, live.
 * Not shown to the `entry` role.
 */
import Link from "next/link";
import { useLiveQuery } from "dexie-react-hooks";
import { AlertTriangle, ArrowDownRight, ArrowUpRight, Printer, TrendingUp } from "lucide-react";
import { LazyTrendChart } from "@/components/charts/lazy";
import { Panel, Skeleton } from "@/components/kit/Kit";
import { Button } from "@/components/ui/button";
import { db } from "@/client/db/dexie";
import { useActiveGodown, useViewScope } from "@/client/hooks";
import { consolidatedProfit, type ConsolidatedProfit } from "@/client/queries/consolidated/profit";
import { profitView } from "@/client/queries/profit";
import type { DealProfit } from "@/domain/v2/profit";
import { formatWeightNumber } from "@/domain/units";
import type { Variety } from "@/domain/schemas";
import { useI18n } from "@/i18n/I18nProvider";
import type { TKey } from "@/i18n/translate";
import { cn } from "@/lib/utils";
import { registerLateStrings } from "@/i18n/late";
import { RangeBar, useDashRange } from "./range";

registerLateStrings();

function varietyLabel(v: Variety | undefined, t: (k: TKey) => string): string {
  if (!v) return "";
  if (v.systemKey && !v.renamed && !v.name) return t(`variety.${v.systemKey}` as TKey);
  return v.name;
}

export default function ProfitTab() {
  const { t, money, percent, digits } = useI18n();
  const { godownId, godowns, consolidated } = useActiveGodown();
  const { entryOnly, loaded } = useViewScope();
  const range = useDashRange();
  const ids = consolidated
    ? (godowns ?? []).filter((g) => g.status === "active").map((g) => g._id)
    : godownId
      ? [godownId]
      : [];
  const key = ids.join("|");
  const data = useLiveQuery(async () => {
    if (ids.length === 0 || entryOnly) return null;
    const view: ConsolidatedProfit = consolidated
      ? await consolidatedProfit(ids, range.from, range.to)
      : await (async () => {
          const v = await profitView(ids[0]!, range.from, range.to);
          return {
            golas: [{ godownId: ids[0]!, view: v }],
            period: v.period,
            deals: v.deals.map((d) => ({ ...d, godownId: ids[0]! })),
            byParty: v.byParty.map((p) => ({ ...p, godownId: ids[0]! })),
            byProduct: v.byProduct,
            trend: v.trend,
          };
        })();
    const [parties, varieties] = await Promise.all([
      db().parties.where("godownId").anyOf(ids).toArray(),
      db().varieties.where("godownId").anyOf(ids).toArray(),
    ]);
    return {
      view,
      party: new Map(parties.map((p) => [p._id, p.name] as const)),
      variety: new Map(varieties.map((v) => [v._id, v] as const)),
    };
  }, [key, range.from, range.to, entryOnly, consolidated]);

  if (!loaded) return <Skeleton rows={6} />;
  if (entryOnly)
    return (
      <p className="text-muted-foreground py-6 text-center text-sm" data-testid="profit-owner-only">
        {t("prf.ownerOnly")}
      </p>
    );
  if (data === undefined) return <Skeleton rows={6} />;
  if (data === null) return null;
  const { view, party, variety } = data;
  const p = view.period;
  const golaName = (id: string) => (godowns ?? []).find((g) => g._id === id)?.name ?? "";
  const qty = (g: bigint) => `${formatWeightNumber(g, "QTL", { digits })} ${t("ui.unitQtlShort")}`;
  const productName = (k: string) => {
    const [gola, product, varietyId] = consolidated ? k.split("|") : ["", ...k.split("|")];
    const label = [t(`sl.${product}` as TKey), varietyLabel(variety.get(varietyId ?? ""), t)]
      .filter(Boolean)
      .join(" · ");
    return consolidated && gola ? `${label} · ${golaName(gola)}` : label;
  };
  const hrefOf = (d: DealProfit) =>
    consolidated
      ? undefined
      : d.deal.type === "SALE"
        ? `/sales/view?id=${d.deal.id}`
        : `/mill/dispatch/view?id=${d.deal.id}`;
  const lines: Array<[string, bigint, string, boolean?]> = [
    [t("prf.sales"), p.salesPaise, "sales"],
    [t("prf.cogs"), -p.cogsPaise, "cogs"],
    [t("prf.gross"), p.grossPaise, "gross", true],
    [t("prf.directAll"), -p.directPaise, "direct"],
    [t("prf.stockAdj"), p.stockAdjPaise, "stock-adj"],
    [t("prf.trading"), p.tradingPaise, "trading", true],
    [t("prf.general"), -p.generalExpensePaise, "general"],
    [t("prf.cashDiff"), p.cashDiffPaise, "cash-diff"],
    [t("prf.net"), p.netPaise, "net", true],
    [t("prf.vehicle"), p.vehicle.netPaise, "vehicle"],
    [t("prf.total"), p.totalPaise, "total", true],
  ];
  const stock = view.golas.reduce(
    (s, g) => ({
      opening: s.opening + g.view.stock.opening + g.view.stock.OPENING,
      purchase: s.purchase + g.view.stock.PURCHASE + g.view.stock.CAPITALISED,
      adjust: s.adjust + g.view.stock.ADJUST,
      cogs: s.cogs - g.view.stock.COGS,
      closing: s.closing + g.view.stock.closing,
    }),
    { opening: 0n, purchase: 0n, adjust: 0n, cogs: 0n, closing: 0n },
  );
  const top = view.deals.slice(0, 5);
  const least = view.deals.length > 5 ? view.deals.slice(-5).reverse() : [];
  const print = (r: string) =>
    `/print/report?${new URLSearchParams({ r, from: range.from, to: range.to }).toString()}`;
  const loss = p.netPaise < 0n;

  return (
    <div className="flex flex-col gap-4" data-testid="profit-tab">
      <RangeBar />
      <section
        className={cn(
          "hero anim-rise rounded-[1.25rem] p-4 sm:p-5",
          loss ? "tone-out" : "tone-green",
        )}
      >
        <span className="text-sm opacity-90">{t(loss ? "prf.netLoss" : "prf.net")}</span>
        <p
          className="tabular text-3xl font-bold wrap-anywhere"
          data-testid="profit-net"
          data-paise={p.netPaise.toString()}
        >
          {money(p.netPaise)}
        </p>
        <p className="tabular mt-1 text-sm opacity-90" data-testid="profit-total">
          {t("prf.totalLine", { amount: money(p.totalPaise) })}
          {p.marginBps !== undefined ? ` · ${t("prf.margin")} ${percent(p.marginBps)}` : ""}
        </p>
      </section>

      {p.provisionalDeals > 0 ? (
        <p
          className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950/50 dark:text-amber-100"
          role="alert"
          data-testid="profit-provisional-count"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          {t("prf.provisionalCount", { count: p.provisionalDeals })}
        </p>
      ) : null}

      <Panel title={t("prf.how")} icon={TrendingUp} tone="green">
        <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1.5 text-sm">
          {lines.map(([label, value, id, strong]) => (
            <div key={id} className="contents">
              <dt className={cn(strong ? "font-semibold" : "text-muted-foreground")}>{label}</dt>
              <dd
                className={cn(
                  "tabular text-right wrap-anywhere",
                  strong && "font-semibold",
                  value < 0n && "text-red-700 dark:text-red-300",
                )}
                data-testid={`profit-line-${id}`}
                data-paise={value.toString()}
              >
                {money(value)}
              </dd>
            </div>
          ))}
        </dl>
        <p className="text-muted-foreground mt-2 text-xs">
          {t("prf.vehicleLine", {
            income: money(p.vehicle.incomePaise),
            cost: money(p.vehicle.costPaise),
            expense: money(p.vehicle.expensePaise),
          })}
        </p>
        <p className="text-muted-foreground mt-1 text-xs">{t("prf.howNote")}</p>
      </Panel>

      {consolidated && view.golas.length > 1 ? (
        <Panel title={t("prf.perGola")}>
          <ul className="flex flex-col divide-y text-sm" data-testid="profit-per-gola">
            {view.golas.map((g) => (
              <li key={g.godownId} className="flex items-center justify-between gap-3 py-2">
                <span className="min-w-0 truncate">{golaName(g.godownId)}</span>
                <span className="tabular text-right wrap-anywhere">
                  {money(g.view.period.netPaise)}
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      {view.trend.length > 1 ? (
        <Panel title={t("prf.trend")} icon={TrendingUp}>
          <LazyTrendChart
            rows={view.trend.map((x) => ({
              date: x.period.length === 7 ? `${x.period}-01` : x.period,
              values: { total: x.totalPaise, trading: x.tradingPaise },
            }))}
            series={[
              { key: "total", label: t("prf.total"), color: "var(--chart-1)" },
              { key: "trading", label: t("prf.trading"), color: "var(--chart-3)" },
            ]}
            testId="profit-trend"
          />
        </Panel>
      ) : null}

      <Panel title={t("prf.topSales")} icon={ArrowUpRight}>
        {view.deals.length === 0 ? (
          <p className="text-muted-foreground text-sm">{t("prf.empty")}</p>
        ) : (
          <DealList deals={top} name={party} hrefOf={hrefOf} testId="profit-top" />
        )}
      </Panel>
      {least.length ? (
        <Panel title={t("prf.leastSales")} icon={ArrowDownRight} tone="out">
          <DealList deals={least} name={party} hrefOf={hrefOf} testId="profit-least" />
        </Panel>
      ) : null}

      {view.byParty.length ? (
        <Panel title={t("prf.byParty")}>
          <ul className="flex flex-col divide-y text-sm" data-testid="profit-by-party">
            {view.byParty.map((g) => (
              <li key={`${g.godownId}|${g.key}`} className="flex items-center gap-3 py-2">
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">
                    {party.get(g.key) ?? ""}
                    {consolidated ? ` · ${golaName(g.godownId)}` : ""}
                  </span>
                  <span className="text-muted-foreground tabular text-xs">
                    {qty(g.qtyG)} · {t("prf.saleShort", { amount: money(g.salePaise) })}
                  </span>
                </span>
                <span
                  className={cn(
                    "tabular shrink-0 text-right font-medium",
                    g.profitPaise < 0n && "text-red-700 dark:text-red-300",
                  )}
                >
                  {money(g.profitPaise)}
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      {view.byProduct.length ? (
        <Panel title={t("prf.byProduct")}>
          <ul className="flex flex-col divide-y text-sm" data-testid="profit-by-product">
            {view.byProduct.map((g) => (
              <li key={g.key} className="flex items-center gap-3 py-2">
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate">{productName(g.key)}</span>
                  <span className="text-muted-foreground tabular text-xs">
                    {qty(g.qtyG)}
                    {g.marginBps !== undefined ? ` · ${percent(g.marginBps)}` : ""}
                  </span>
                </span>
                <span
                  className={cn(
                    "tabular shrink-0 text-right font-medium",
                    g.profitPaise < 0n && "text-red-700 dark:text-red-300",
                  )}
                >
                  {money(g.profitPaise)}
                </span>
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}

      <Panel title={t("prf.stockTitle")}>
        <p className="tabular text-sm" data-testid="profit-stock-line">
          {t("prf.stockLine", {
            opening: money(stock.opening),
            purchase: money(stock.purchase),
            adjust: money(stock.adjust),
            cogs: money(stock.cogs),
            closing: money(stock.closing),
          })}
        </p>
      </Panel>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Button asChild variant="outline" className="h-12">
          <Link
            href={print(consolidated ? "profit-golas" : "profit-summary")}
            data-testid="profit-print"
          >
            <Printer className="size-5" aria-hidden />
            {t("prf.printSummary")}
          </Link>
        </Button>
        {consolidated ? null : (
          <Button asChild variant="outline" className="h-12">
            <Link href={print("profit-sales")} data-testid="profit-print-sales">
              <Printer className="size-5" aria-hidden />
              {t("prf.printSales")}
            </Link>
          </Button>
        )}
      </div>
      <p className="text-muted-foreground text-xs">{t("prf.exportHint")}</p>
    </div>
  );
}

function DealList({
  deals,
  name,
  hrefOf,
  testId,
}: {
  deals: readonly DealProfit[];
  name: Map<string, string>;
  hrefOf: (d: DealProfit) => string | undefined;
  testId: string;
}) {
  const { t, money, date } = useI18n();
  return (
    <ul className="flex flex-col divide-y text-sm" data-testid={testId}>
      {deals.map((d) => {
        const href = hrefOf(d);
        const body = (
          <>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate">{name.get(d.deal.partyId) ?? ""}</span>
              <span className="text-muted-foreground text-xs">
                {t(d.deal.type === "SALE" ? "prf.kindSale" : "prf.kindDispatch", {
                  number: d.deal.number,
                })}{" "}
                · {date(d.deal.date, "short")}
                {d.deal.provisional ? ` · ${t("prf.provisionalShort")}` : ""}
              </span>
            </span>
            <span
              className={cn(
                "tabular shrink-0 text-right font-medium",
                d.profitPaise < 0n && "text-red-700 dark:text-red-300",
              )}
            >
              {money(d.profitPaise)}
            </span>
          </>
        );
        return (
          <li key={d.deal.id}>
            {href ? (
              <Link href={href} className="flex min-h-11 items-center gap-3 py-2">
                {body}
              </Link>
            ) : (
              <div className="flex min-h-11 items-center gap-3 py-2">{body}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
