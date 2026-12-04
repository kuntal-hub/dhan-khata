"use client";

/**
 * Profit of one sale / mill dispatch (DECISIONS D62): quantity, sale rate and amount, average
 * cost rate, cost of goods, the costs linked to it, gross profit, profit per quintal and margin,
 * with a short "how it's calculated". Hidden from the `entry` role. Also the live preview under
 * the sale form (`ProfitFigures` with `preview`).
 */
import Link from "next/link";
import { useLiveQuery } from "dexie-react-hooks";
import { AlertTriangle, Plus, TrendingUp } from "lucide-react";
import { Panel } from "@/components/kit/Kit";
import { db } from "@/client/db/dexie";
import { useViewScope } from "@/client/hooks";
import { saleProfit } from "@/client/queries/profit";
import { perQuintal, type DealProfit, type ProfitEvent } from "@/domain/v2/profit";
import { formatWeightNumber } from "@/domain/units";
import { useI18n } from "@/i18n/I18nProvider";
import { registerLateStrings } from "@/i18n/late";
import { cn } from "@/lib/utils";

registerLateStrings();

export function ProfitCard({ godownId, dealId }: { godownId: string; dealId: string }) {
  const { t } = useI18n();
  const { entryOnly, loaded } = useViewScope();
  const r = useLiveQuery(
    () => (entryOnly ? undefined : saleProfit(godownId, dealId)),
    [godownId, dealId, entryOnly],
  );
  if (!loaded || entryOnly || !r) return null;
  return (
    <Panel
      title={t("prf.title")}
      icon={TrendingUp}
      tone={r.profitPaise < 0n ? "out" : "green"}
      action={
        <Link
          href={`/expenses/new?link=${dealId}`}
          className="text-primary flex h-11 items-center gap-1 text-sm font-medium"
          data-testid="profit-add-cost"
        >
          <Plus className="size-4" aria-hidden />
          {t("prf.addCost")}
        </Link>
      }
    >
      {r.deal.confirmed ? (
        <ProfitFigures r={r} />
      ) : (
        <p className="text-muted-foreground text-sm">{t("prf.orderOnly")}</p>
      )}
    </Panel>
  );
}

/** The figures + breakdown (shared by the card and the sale form's preview). */
export function ProfitFigures({ r, preview = false }: { r: DealProfit; preview?: boolean }) {
  const { t, money, rate, percent, digits } = useI18n();
  const directIds = r.events.filter((e) => e.kind === "DIRECT").map((e) => e.refId);
  const titles = useLiveQuery(async () => {
    if (directIds.length === 0) return new Map<string, string>();
    const docs = await db().vouchers.bulkGet(directIds);
    return new Map(
      docs
        .filter((d) => d?.type === "EXPENSE")
        .map((d) => [d!._id, (d as { title: string }).title]),
    );
  }, [directIds.join(",")]);
  const qtyText = (g: bigint) =>
    `${formatWeightNumber(g, "QTL", { digits })} ${t("ui.unitQtlShort")}`;
  const loss = r.profitPaise < 0n;
  const rows: Array<[string, string, string?]> = [
    [t("prf.qty"), qtyText(r.qtyG)],
    [t("prf.saleRate"), r.saleRatePerQtl !== undefined ? rate(r.saleRatePerQtl) : "—"],
    [t("prf.saleAmount"), money(r.salePaise), "profit-sale"],
    [
      t("prf.costRate"),
      r.costRatePerQtl !== undefined ? rate(r.costRatePerQtl) : "—",
      "profit-cost-rate",
    ],
    [t("prf.cogs"), money(r.cogsPaise), "profit-cogs"],
    [t("prf.direct"), money(r.directPaise), "profit-direct"],
    [t("prf.gross"), money(r.grossPaise), "profit-gross"],
  ];
  return (
    <div className="flex flex-col gap-3" data-testid={preview ? "profit-preview" : "profit-card"}>
      {r.deal.provisional ? (
        <p
          className="flex items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 dark:bg-amber-950/50 dark:text-amber-100"
          role="alert"
          data-testid="profit-provisional"
        >
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          {t(r.deal.provisional === "NO_COST" ? "prf.provisionalNoCost" : "prf.provisional")}
        </p>
      ) : null}
      <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1.5 text-sm">
        {rows.map(([label, value, testId]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="tabular text-right wrap-anywhere" data-testid={testId}>
              {value}
            </dd>
          </div>
        ))}
      </dl>
      <div
        className={cn(
          "grid grid-cols-3 gap-2 rounded-xl p-3",
          loss
            ? "bg-red-50 text-red-900 dark:bg-red-950/50 dark:text-red-100"
            : "bg-emerald-50 text-emerald-900 dark:bg-emerald-950/50 dark:text-emerald-100",
        )}
      >
        <div className="col-span-3 flex min-w-0 flex-col sm:col-span-1">
          <span className="text-xs">{t(loss ? "prf.loss" : "prf.profit")}</span>
          <span
            className="tabular text-xl font-bold wrap-anywhere"
            data-testid="profit-amount"
            data-paise={r.profitPaise.toString()}
          >
            {money(r.profitPaise)}
          </span>
        </div>
        <div className="flex min-w-0 flex-col">
          <span className="text-xs">{t("prf.perQtl")}</span>
          <span className="tabular font-semibold wrap-anywhere" data-testid="profit-per-qtl">
            {r.profitPerQtl !== undefined ? rate(r.profitPerQtl) : "—"}
          </span>
        </div>
        <div className="flex min-w-0 flex-col">
          <span className="text-xs">{t("prf.margin")}</span>
          <span className="tabular font-semibold" data-testid="profit-margin">
            {r.marginBps !== undefined ? percent(r.marginBps) : "—"}
          </span>
        </div>
      </div>
      <details className="text-sm" data-testid="profit-how">
        <summary className="text-primary flex min-h-11 cursor-pointer items-center font-medium">
          {t("prf.how")}
        </summary>
        <ul className="text-muted-foreground flex flex-col gap-1 pt-1">
          {r.events.map((e, i) => (
            <li key={`${e.refId}-${e.kind}-${i}`} className="tabular">
              {howLine(e, r, titles?.get(e.refId))}
            </li>
          ))}
          <li className="text-foreground tabular font-medium">
            {t("prf.howResult", {
              sale: money(r.salePaise),
              cogs: money(r.cogsPaise),
              direct: money(r.directPaise),
              profit: money(r.profitPaise),
            })}
          </li>
          <li className="text-xs">{t("prf.howNote")}</li>
        </ul>
      </details>
    </div>
  );

  function howLine(e: ProfitEvent, d: DealProfit, title?: string): string {
    const amount = money(e.paise < 0n ? -e.paise : e.paise);
    if (e.kind === "SALE") {
      if (e.ref === "RETURN") return t("prf.ev.returnCredit", { amount, qty: qtyText(-e.qtyG) });
      if (e.ref === "SETTLEMENT")
        return t(e.paise <= 0n ? "prf.ev.settleCut" : "prf.ev.settleExtra", { amount });
      if (e.ref === "CONVERSION") return t("prf.ev.convertedQty", { qty: qtyText(-e.qtyG) });
      return t(e.ref === "DISPATCH" ? "prf.ev.dispatch" : "prf.ev.sale", {
        qty: qtyText(e.qtyG),
        amount,
      });
    }
    if (e.kind === "COGS") {
      if (e.ref === "RETURN") return t("prf.ev.returnCost", { amount });
      if (e.ref === "CONVERSION") return t("prf.ev.convertedCost", { amount });
      const sold = d.events.find((x) => x.kind === "SALE" && x.refId === e.refId)?.qtyG ?? 0n;
      const avg = perQuintal(e.paise, sold);
      return t("prf.ev.cost", {
        qty: qtyText(sold),
        rate: avg !== undefined ? rate(avg) : "—",
        amount,
      });
    }
    return t("prf.ev.direct", { title: title ?? t("prf.direct"), amount });
  }
}
