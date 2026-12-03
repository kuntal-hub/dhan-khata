"use client";

/**
 * Farmer account (requirement_v2 §12.2 "কৃষকের হিসাব"): balance (we owe / advance), purchases with
 * paid / due, the ledger statement with running balance, give advance, WhatsApp.
 */
import { useLiveQuery } from "dexie-react-hooks";
import { useRouter } from "next/navigation";
import { useMemo, useState, type MouseEvent } from "react";
import { Layers, Wheat } from "lucide-react";
import { rangeOf } from "@/components/dashboard/range";
import { varietyName } from "@/components/entry/Variety";
import {
  AdvanceSheet,
  AdvanceSummary,
  EditPartySheet,
  LedgerTable,
} from "@/components/entry/PartyAccount";
import { LazyBottomSheet as BottomSheet } from "@/components/forms/LazyBottomSheet";
import { EmptyState, Panel, Skeleton, TxnCard } from "@/components/kit/Kit";
import { WhatsAppButton } from "@/components/kit/WhatsApp";
import { Loading } from "@/components/lists/common";
import { PageTitle } from "@/components/shell/PageTitle";
import { PageSuspense, ReadOnlyNotice, useParam, useWriteGodown } from "@/components/system/page";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { db } from "@/client/db/dexie";
import { useActiveGodown, useBusiness } from "@/client/hooks";
import { groupPurchaseRows } from "@/client/queries/purchaseGroups";
import { partyLedger, purchaseRows, type PurchaseRow } from "@/client/queries/purchases";
import { closeThenNavigate } from "@/client/ui/backStack";
import { todayIST } from "@/domain/dates";
import { formatWeightNumber } from "@/domain/units";
import { displayStatus } from "@/domain/v2/payments";
import { useI18n } from "@/i18n/I18nProvider";

type Period = "all" | "week" | "month" | "custom";
const PERIODS: readonly Period[] = ["all", "week", "month", "custom"];

/**
 * The farmer's purchases with a period filter and an optional grouped view (same variety AND
 * same rate in the chosen period = one row). A single row opens the purchase; a grouped row
 * opens a sheet listing its purchases.
 */
function FarmerPurchases({ godownId, partyId }: { godownId: string; partyId: string }) {
  const { t, money, date, digits } = useI18n();
  const router = useRouter();
  const business = useBusiness();
  const [period, setPeriod] = useState<Period>("all");
  const [range, setRange] = useState(() => rangeOf("month"));
  const [grouped, setGrouped] = useState(false);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const today = todayIST();
  const rows = useLiveQuery(
    () =>
      purchaseRows(
        godownId,
        period === "all" ? { partyId } : { partyId, from: range.from, to: range.to },
      ),
    [godownId, partyId, period, range.from, range.to],
  );
  const groups = useMemo(() => (rows && grouped ? groupPurchaseRows(rows) : null), [rows, grouped]);
  const open = groups?.find((g) => g.key === openKey) ?? null;
  const o = { digits, monKg: business?.monKg };
  const qtl = (g: bigint) => `${formatWeightNumber(g, "QTL", o)} ${t("ui.unitQtlShort")}`;
  const rateOf = (r: PurchaseRow) =>
    t("farmerV.atRate", { rate: money(BigInt(r.doc.ratePaisePerQtl)) });
  const dueTag = (due: bigint) =>
    due > 0n ? (
      <span className="tabular text-xs text-red-700">{t("pay.due", { amount: money(due) })}</span>
    ) : null;
  const card = (
    r: PurchaseRow,
    i: number,
    opts: { showRate?: boolean; onClick?: (e: MouseEvent<HTMLElement>) => void } = {},
  ) => (
    <TxnCard
      index={i}
      icon={Wheat}
      tone="gold"
      title={`${varietyName(r.variety, t)} · ${qtl(BigInt(r.doc.weight.netG))}`}
      subtitle={opts.showRate ? rateOf(r) : undefined}
      date={`${date(r.doc.transactionDate, "short")} · ${r.doc.number}`}
      amountPaise={BigInt(r.doc.totalPaise)}
      status={r.doc.status === "void" ? "VOID" : displayStatus(r.state)}
      href={`/purchase/view?id=${r.doc._id}`}
      onClick={opts.onClick}
      extra={r.doc.status === "active" ? dueTag(r.state.duePaise) : null}
    />
  );
  return (
    <Panel title={t("farmerV.purchases")}>
      <div className="mb-3 flex flex-col gap-2">
        <div className="flex gap-2 overflow-x-auto pb-1" data-testid="farmer-period">
          {PERIODS.map((p) => (
            <button
              key={p}
              type="button"
              aria-pressed={period === p}
              data-testid={`farmer-period-${p}`}
              onClick={() => {
                setPeriod(p);
                if (p === "week" || p === "month") setRange(rangeOf(p));
              }}
              className="chip"
            >
              {p === "all" ? t("farmerV.periodAll") : t(`dsh.range.${p}`)}
            </button>
          ))}
        </div>
        {period === "custom" ? (
          <div className="flex flex-wrap gap-2">
            <label className="bg-card shadow-card focus-within:border-primary flex min-h-11 items-center gap-2 rounded-xl border px-3 text-sm font-medium">
              {t("dsh.from")}
              <input
                type="date"
                className="bg-transparent"
                value={range.from}
                max={range.to}
                onChange={(e) => e.target.value && setRange({ ...range, from: e.target.value })}
                data-testid="farmer-from"
              />
            </label>
            <label className="bg-card shadow-card focus-within:border-primary flex min-h-11 items-center gap-2 rounded-xl border px-3 text-sm font-medium">
              {t("dsh.to")}
              <input
                type="date"
                className="bg-transparent"
                value={range.to}
                min={range.from}
                max={today}
                onChange={(e) => e.target.value && setRange({ ...range, to: e.target.value })}
                data-testid="farmer-to"
              />
            </label>
          </div>
        ) : null}
        <Switch
          checked={grouped}
          onChange={setGrouped}
          label={t("farmerV.grouped")}
          hint={t("farmerV.groupedHint")}
          testId="farmer-grouped"
        />
      </div>
      {rows === undefined ? (
        <Skeleton rows={3} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={Wheat}
          title={period === "all" ? t("pur.empty") : t("farmerV.noneInPeriod")}
        />
      ) : groups ? (
        <ul className="flex flex-col gap-2.5" data-testid="farmer-purchases">
          {groups.map((g, i) => {
            const first = g.rows[0]!;
            if (g.rows.length === 1) {
              return (
                <li key={g.key}>{card(first, i, { showRate: first.doc.status === "active" })}</li>
              );
            }
            return (
              <li key={g.key}>
                <TxnCard
                  index={i}
                  icon={Layers}
                  tone="gold"
                  testId="farmer-purchase-group"
                  title={`${varietyName(first.variety, t)} · ${qtl(g.netG)}`}
                  subtitle={rateOf(first)}
                  date={`${
                    g.fromDate === g.toDate
                      ? date(g.fromDate, "short")
                      : `${date(g.fromDate, "short")} – ${date(g.toDate, "short")}`
                  } · ${t("farmerV.groupCount", { count: g.rows.length })}`}
                  amountPaise={g.totalPaise}
                  status={g.status}
                  onClick={() => setOpenKey(g.key)}
                  extra={dueTag(g.duePaise)}
                />
              </li>
            );
          })}
        </ul>
      ) : (
        <ul className="flex flex-col gap-2.5" data-testid="farmer-purchases">
          {rows.map((r, i) => (
            <li key={r.doc._id}>{card(r, i)}</li>
          ))}
        </ul>
      )}
      {open ? (
        <BottomSheet
          open
          onOpenChange={(v) => !v && setOpenKey(null)}
          title={`${varietyName(open.rows[0]!.variety, t)} · ${rateOf(open.rows[0]!)}`}
          description={`${t("farmerV.groupCount", { count: open.rows.length })} · ${qtl(open.netG)} · ${money(open.totalPaise)}`}
          testId="farmer-group-sheet"
        >
          <ul className="flex flex-col gap-2.5">
            {open.rows.map((r, i) => (
              <li key={r.doc._id}>
                {card(r, i, {
                  onClick: (e) => {
                    e.preventDefault();
                    const href = `/purchase/view?id=${r.doc._id}`;
                    closeThenNavigate(
                      () => setOpenKey(null),
                      () => router.push(href),
                    );
                  },
                })}
              </li>
            ))}
          </ul>
        </BottomSheet>
      ) : null}
    </Panel>
  );
}

function Farmer() {
  const { t, money } = useI18n();
  const id = useParam("id");
  const { godown } = useActiveGodown();
  const { readOnly } = useWriteGodown();
  const business = useBusiness();
  const [advance, setAdvance] = useState(false);
  const [editing, setEditing] = useState(false);
  const data = useLiveQuery(async () => {
    if (!id || !godown) return null;
    const party = await db().parties.get(id);
    if (!party || party.godownId !== godown._id) return null;
    const ledger = await partyLedger(godown._id, id);
    return { party, ledger };
  }, [id, godown?._id]);
  if (data === undefined) return <Loading />;
  if (data === null || !godown) return <ReadOnlyNotice reason="notFound" />;
  const { party, ledger } = data;
  const bal = ledger.closing;
  const waText =
    bal < 0n
      ? t("wa.payNoDate", {
          name: party.name,
          business: business?.name ?? "",
          gola: godown.name,
          amount: money(-bal),
          dueDate: "",
        })
      : "";
  return (
    <div className="flex flex-col gap-4" data-testid="farmer-detail">
      <PageTitle
        title={party.name}
        subtitle={t("farmerV.title")}
        back="/purchase?tab=farmers"
        edit={
          readOnly
            ? null
            : { onClick: () => setEditing(true), label: t("partyV2.edit"), testId: "party-edit" }
        }
      />
      <Panel>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <span className="text-muted-foreground text-sm">
              {bal < 0n
                ? t("farmerV.weOwe")
                : bal > 0n
                  ? t("farmerV.advanceGiven")
                  : t("farmerV.settled")}
            </span>
            <p
              className={`tabular text-2xl font-semibold wrap-anywhere min-[400px]:text-3xl ${bal < 0n ? "text-red-800" : "text-forest"}`}
              data-testid="farmer-balance"
              data-paise={bal.toString()}
            >
              {money(bal < 0n ? -bal : bal)}
            </p>
            {party.phone ? (
              <a className="text-primary text-sm" href={`tel:${party.phone}`}>
                {party.phone}
              </a>
            ) : null}
          </div>
          <div className="flex gap-2">
            {readOnly ? null : (
              <Button
                variant="outline"
                className="h-12"
                onClick={() => setAdvance(true)}
                data-testid="farmer-advance"
              >
                {t("farmerV.giveAdvance")}
              </Button>
            )}
            <WhatsAppButton phone={party.phone} text={waText} className="h-12" />
          </div>
        </div>
        <AdvanceSummary godownId={godown._id} partyId={party._id} />
      </Panel>
      <FarmerPurchases godownId={godown._id} partyId={party._id} />
      <Panel title={t("farmerV.ledger")}>
        <LedgerTable
          rows={ledger.rows}
          debitLabel={t("farmerV.debit")}
          creditLabel={t("farmerV.credit")}
          testId="farmer-ledger"
        />
      </Panel>
      {advance ? (
        <AdvanceSheet
          godownId={godown._id}
          partyId={party._id}
          direction="OUT"
          title={t("farmerV.giveAdvance")}
          onClose={() => setAdvance(false)}
        />
      ) : null}
      {editing ? (
        <EditPartySheet godownId={godown._id} party={party} onClose={() => setEditing(false)} />
      ) : null}
    </div>
  );
}
export default function FarmerPage() {
  return (
    <PageSuspense>
      <Farmer />
    </PageSuspense>
  );
}
