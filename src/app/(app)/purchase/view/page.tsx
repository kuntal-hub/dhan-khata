"use client";

/**
 * Purchase detail (requirement_v2 §12.2): all fields, bag list, payment ledger with
 * "+ বাকি টাকা দিন" (any amount, any day; `?pay=1` opens it), edit / reverse per payment with the
 * remaining due after each, remaining due (big), the optional due date with "তারিখ বদলান" (D54),
 * receipts, purchase bill, WhatsApp, and the change history.
 */
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useLiveQuery } from "dexie-react-hooks";
import { useState } from "react";
import { HandCoins, History, Printer, Truck, Undo2 } from "lucide-react";
import { AdvanceSettlementRows, SettleAdvanceSheet } from "@/components/purchase/AdvanceSettle";
import { partyAdvance } from "@/client/queries/advance";
import { todayIST } from "@/domain/dates";
import { billState, billsOf, vehicleFareSourceId } from "@/domain/v2/payments";
import type { TKey } from "@/i18n/translate";
import { DueDatePanel } from "@/components/entry/DueDate";
import { AddPaymentSheet, PaymentList } from "@/components/entry/Payments";
import { varietyName } from "@/components/entry/Variety";
import { Panel, QtyTriple, StatusPill } from "@/components/kit/Kit";
import { WhatsAppButton } from "@/components/kit/WhatsApp";
import { Loading } from "@/components/lists/common";
import { ConfirmDialog } from "@/components/shell/ConfirmDialog";
import { PageTitle } from "@/components/shell/PageTitle";
import { lazyToast } from "@/components/system/IdleToaster";
import { PageSuspense, ReadOnlyNotice, useParam, useWriteGodown } from "@/components/system/page";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { db } from "@/client/db/dexie";
import { errorKey } from "@/client/errors";
import { useActiveGodown, useBusiness } from "@/client/hooks";
import { paymentsOf, stateOf } from "@/client/queries/purchases";
import { voidDoc, voidInterGolaTransfer } from "@/client/repo";
import { formatWeightNumber } from "@/domain/units";
import { useI18n } from "@/i18n/I18nProvider";

function Detail() {
  const { t, money, date, digits, count } = useI18n();
  const router = useRouter();
  const id = useParam("id");
  const { godown } = useActiveGodown();
  const { readOnly } = useWriteGodown();
  const business = useBusiness();
  const data = useLiveQuery(async () => {
    if (!id) return null;
    const doc = await db().vouchers.get(id);
    if (!doc || doc.type !== "PURCHASE") return null;
    const [party, variety, payments, audit, owner] = await Promise.all([
      db().parties.get(doc.partyId),
      db().varieties.get(doc.varietyId),
      paymentsOf(doc._id),
      db()
        .auditLocal.where("at")
        .above("")
        .filter((a) => a.entityId === doc._id)
        .toArray(),
      doc.vehicleFare ? db().parties.get(doc.vehicleFare.ownerPartyId) : undefined,
    ]);
    return { doc, party, variety, payments, audit, owner };
  }, [id]);
  const [paying, setPaying] = useState(useParam("pay") === "1");
  const [payingFare, setPayingFare] = useState(false);
  const [settling, setSettling] = useState(false);
  // The party's advance still outstanding today (D61): "অগ্রিম থেকে সমন্বয় করুন" shows with it.
  const partyId = data?.doc.partyId;
  const advanceLeft = useLiveQuery(
    async () => (godown && partyId ? (await partyAdvance(godown._id, partyId)).remainingPaise : 0n),
    [godown?._id, partyId],
  );
  const [reversing, setReversing] = useState(false);
  const [reason, setReason] = useState("");
  if (data === undefined) return <Loading />;
  if (data === null || !godown || data.doc.godownId !== godown._id)
    return <ReadOnlyNotice reason="notFound" />;
  const { doc, party, variety, payments, owner } = data;
  const active = payments.filter((p) => p.status === "active");
  const st = stateOf(doc, active)!;
  // The farmer's payments and the vehicle owner's fare payments are kept apart (D56).
  const fareSource = vehicleFareSourceId(doc._id);
  const farmerPays = payments.filter((p) => p.source.id !== fareSource);
  const farePays = payments.filter((p) => p.source.id === fareSource);
  const fareBill = billsOf({ ...doc, status: "active" }).find(
    (b) => b.sourceType === "VEHICLE_FARE",
  );
  const fareSt = fareBill ? billState(fareBill, farePays, todayIST()) : undefined;
  const voided = doc.status === "void";
  const status = voided ? "VOID" : st.status;
  const o = { digits, monKg: business?.monKg };
  const bags = doc.weight.mode === "BAGS" ? (doc.weight.bags ?? []) : [];
  // Advance settled on this purchase (D59 on the form, D61 later): non-cash, counted as paid; the
  // rest is the net due.
  const advance = st.advancePaise;
  const netPayable = st.bill.totalPaise - advance;
  const canSettle =
    !voided && !readOnly && !doc.interGola && st.duePaise > 0n && (advanceLeft ?? 0n) > 0n;
  const payText =
    st.duePaise > 0n
      ? t(doc.dueDate ? "wa.pay" : "wa.payNoDate", {
          name: party?.name ?? "",
          business: business?.name ?? "",
          gola: godown.name,
          amount: money(st.duePaise),
          dueDate: doc.dueDate ? date(doc.dueDate, "short") : "",
        })
      : "";
  const waText =
    advance > 0n
      ? [
          t("adv.waBill", {
            name: party?.name ?? "",
            business: business?.name ?? "",
            gola: godown.name,
            number: doc.number,
            total: money(st.bill.totalPaise),
            less: money(advance),
            net: money(netPayable),
          }),
          payText,
        ]
          .filter(Boolean)
          .join("\n")
      : payText;

  return (
    <div className="flex flex-col gap-4" data-testid="purchase-detail">
      <PageTitle
        title={party?.name ?? ""}
        subtitle={`${t("pur.bill", { number: doc.number })} · ${date(doc.transactionDate)}`}
        back="/purchase"
        actions={<StatusPill status={status} />}
        edit={
          !voided && !readOnly && !doc.interGola
            ? {
                href: `/purchase/edit?id=${doc._id}`,
                label: t("act.edit"),
                testId: "purchase-edit",
              }
            : null
        }
      />
      <Panel>
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-[15px]">
          <div>
            <dt className="text-muted-foreground text-xs">{t("pur.variety")}</dt>
            <dd className="font-medium" data-testid="detail-variety">
              {varietyName(variety, t)}
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-xs">{t("pur.quantity")}</dt>
            <dd className="font-medium">
              <QtyTriple grams={BigInt(doc.weight.netG)} testId="detail-qty" />
            </dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-xs">{t("pur.rate")}</dt>
            <dd className="tabular font-medium">{money(BigInt(doc.ratePaisePerQtl))}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground text-xs">{t("pur.total")}</dt>
            <dd className="tabular font-semibold" data-testid="detail-total">
              {money(BigInt(doc.totalPaise))}
            </dd>
          </div>
          {party?.phone ? (
            <div>
              <dt className="text-muted-foreground text-xs">{t("pur.mobile")}</dt>
              <dd>
                <a className="text-primary" href={`tel:${party.phone}`}>
                  {party.phone}
                </a>
              </dd>
            </div>
          ) : null}
          {doc.notes ? (
            <div className="col-span-2">
              <dt className="text-muted-foreground text-xs">{t("pur.notes")}</dt>
              <dd>{doc.notes}</dd>
            </div>
          ) : null}
        </dl>
        {bags.length ? (
          <div className="mt-3 flex flex-wrap gap-1.5" data-testid="detail-bags">
            {bags.map((b) => (
              <span
                key={b.id}
                className="bg-gold-100 text-accent-foreground tabular rounded-full px-2.5 py-1 text-xs"
              >
                {t("wt.bagChip", {
                  n: count(b.seq),
                  w: formatWeightNumber(BigInt(b.weightG), "KG", o),
                  unit: t("ui.unitKg"),
                })}
              </span>
            ))}
          </div>
        ) : null}
        {doc.legacyCharges?.length ? (
          <ul className="text-muted-foreground mt-3 text-sm">
            {doc.legacyCharges.map((c, i) => (
              <li key={i}>
                {c.kind === "add" ? "+" : "−"} {c.label}: {money(BigInt(c.amountPaise))}
              </li>
            ))}
          </ul>
        ) : null}
      </Panel>

      <Panel>
        {doc.vehicleFare ? (
          <dl
            className="bg-muted/50 mb-3 grid grid-cols-[1fr_auto] gap-x-3 gap-y-1.5 rounded-xl p-3 text-sm"
            data-testid="detail-fare-breakdown"
          >
            <dt className="text-muted-foreground">{t("fare.paddyValue")}</dt>
            <dd className="tabular text-right">{money(BigInt(doc.totalPaise))}</dd>
            <dt className="text-muted-foreground">{t("fare.lessFare")}</dt>
            <dd className="tabular text-right">{money(BigInt(doc.vehicleFare.amountPaise))}</dd>
            <dt className="font-medium">{t("fare.farmerNet")}</dt>
            <dd
              className="tabular text-right font-semibold"
              data-testid="detail-farmer-net"
              data-paise={st.bill.totalPaise.toString()}
            >
              {money(st.bill.totalPaise)}
            </dd>
          </dl>
        ) : null}
        {advance > 0n ? (
          <dl
            className="mb-3 grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1.5 rounded-xl bg-sky-50 p-3 text-sm text-sky-950 dark:bg-sky-950/60 dark:text-sky-100"
            data-testid="detail-advance"
          >
            {doc.vehicleFare ? null : (
              <>
                <dt>{t("adv.purchaseAmount")}</dt>
                <dd className="tabular text-right wrap-anywhere">{money(st.bill.totalPaise)}</dd>
              </>
            )}
            <dt>{t("adv.less")}</dt>
            <dd
              className="tabular text-right wrap-anywhere"
              data-testid="detail-advance-less"
              data-paise={advance.toString()}
            >
              {money(advance)}
            </dd>
            <dt className="font-medium">{t("adv.net")}</dt>
            <dd
              className="tabular text-right font-semibold wrap-anywhere"
              data-testid="detail-net-payable"
              data-paise={netPayable.toString()}
            >
              {money(netPayable)}
            </dd>
            <dd className="col-span-2 text-xs opacity-80">{t("adv.nonCashHint")}</dd>
          </dl>
        ) : null}
        <div className="grid grid-cols-2 gap-3">
          <div className="bg-forest-100/60 rounded-xl p-3">
            <span className="text-muted-foreground text-xs">{t("pur.paid")}</span>
            <p
              className="tabular text-xl font-semibold wrap-anywhere"
              data-testid="detail-paid"
              data-paise={st.paidPaise.toString()}
            >
              {money(st.paidPaise)}
            </p>
            {advance > 0n ? (
              <p className="text-muted-foreground tabular text-xs wrap-anywhere">
                {t("adv.paidIncl", { amount: money(advance) })}
              </p>
            ) : null}
          </div>
          <div className="rounded-xl bg-red-50 p-3">
            <span className="text-xs text-red-900">{t("pur.remainingDue")}</span>
            <p
              key={st.duePaise.toString()}
              className="tabular anim-pop text-2xl font-semibold wrap-anywhere text-red-800"
              data-testid="detail-due"
              data-paise={st.duePaise.toString()}
            >
              {money(st.duePaise)}
            </p>
          </div>
        </div>
        <div className="mt-3">
          <DueDatePanel
            doc={doc}
            label={t("pur.dueDate")}
            remainingPaise={voided ? 0n : st.duePaise}
            writable={!voided && !readOnly}
          />
        </div>
      </Panel>

      <Panel
        title={t("pur.payments")}
        action={
          !voided && !readOnly && st.duePaise > 0n ? (
            <Button className="h-11" onClick={() => setPaying(true)} data-testid="add-due-payment">
              {t("pur.addDuePayment")}
            </Button>
          ) : null
        }
      >
        {canSettle ? (
          <Button
            variant="outline"
            className="mb-2 h-11 w-full border-sky-300 text-sky-900 dark:text-sky-100"
            onClick={() => setSettling(true)}
            data-testid="settle-advance-open"
          >
            <HandCoins className="size-5" aria-hidden />
            {t("adv.settle")}
          </Button>
        ) : null}
        <AdvanceSettlementRows
          purchase={doc}
          godownId={godown._id}
          writable={!voided && !readOnly}
        />
        <PaymentList
          payments={farmerPays}
          godownId={godown._id}
          bill={{ totalPaise: netPayable, direction: "OUT", date: doc.transactionDate }}
        />
      </Panel>

      {doc.vehicleFare && fareSt ? (
        <Panel
          title={t("fare.title")}
          icon={Truck}
          tone="blue"
          action={
            !voided && !readOnly && fareSt.duePaise > 0n ? (
              <Button
                className="h-11"
                onClick={() => setPayingFare(true)}
                data-testid="fare-pay-button"
              >
                {t("fare.payFare")}
              </Button>
            ) : null
          }
        >
          <div data-testid="detail-fare">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-[15px]">
              <div>
                <dt className="text-muted-foreground text-xs">{t("fare.owner")}</dt>
                <dd className="font-medium">
                  {owner ? (
                    <Link
                      className="text-primary underline-offset-2 hover:underline"
                      href={`/purchase/vehicle-owner?id=${owner._id}`}
                      data-testid="detail-fare-owner"
                    >
                      {owner.name}
                    </Link>
                  ) : null}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground text-xs">{t("fare.vehicleKind")}</dt>
                <dd className="font-medium">
                  {t(`fare.kind.${doc.vehicleFare.vehicleKind}` as TKey)}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground text-xs">{t("fare.amount")}</dt>
                <dd className="tabular font-semibold" data-testid="detail-fare-amount">
                  {money(BigInt(doc.vehicleFare.amountPaise))}
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground text-xs">{t("fare.payStatus")}</dt>
                <dd>
                  <StatusPill status={voided ? "VOID" : fareSt.status} />
                </dd>
              </div>
              <div>
                <dt className="text-muted-foreground text-xs">{t("pur.paid")}</dt>
                <dd className="tabular">{money(fareSt.paidPaise)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground text-xs">{t("fare.outstanding")}</dt>
                <dd
                  className="tabular font-semibold text-red-800"
                  data-testid="detail-fare-due"
                  data-paise={fareSt.duePaise.toString()}
                >
                  {money(fareSt.duePaise > 0n ? fareSt.duePaise : 0n)}
                </dd>
              </div>
              {doc.vehicleFare.note ? (
                <div className="col-span-2">
                  <dt className="text-muted-foreground text-xs">{t("fare.note")}</dt>
                  <dd>{doc.vehicleFare.note}</dd>
                </div>
              ) : null}
            </dl>
            <div className="mt-3">
              <PaymentList
                payments={farePays}
                godownId={godown._id}
                bill={{
                  totalPaise: fareSt.bill.totalPaise,
                  direction: "OUT",
                  date: doc.transactionDate,
                }}
              />
            </div>
          </div>
        </Panel>
      ) : null}

      {!voided && !readOnly ? (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
          {doc.interGola ? (
            <p className="text-muted-foreground col-span-2 self-center text-sm">
              {t("sl.transferNoEdit")}
            </p>
          ) : null}
          <Button asChild variant="outline" className="h-12">
            <Link href={`/print/purchase?id=${doc._id}`}>
              <Printer className="size-5" aria-hidden />
              {t("pur.printReceipt")}
            </Link>
          </Button>
          <WhatsAppButton phone={party?.phone} text={waText} className="h-12" />
          <Button
            variant="outline"
            className="text-destructive h-12"
            onClick={() => setReversing(true)}
            data-testid="purchase-reverse"
          >
            <Undo2 className="size-5" aria-hidden />
            {doc.interGola ? t("sl.transferReverse") : t("pur.reverse")}
          </Button>
        </div>
      ) : null}

      <Panel title={t("pur.history")}>
        <ul className="text-muted-foreground flex flex-col gap-1.5 text-sm">
          <li className="flex items-center gap-2">
            <History className="size-4" aria-hidden />
            {t("hist.created", { date: date(doc.entryDate, "short") })}
          </li>
          {doc.rev > 1 ? (
            <li>
              {t("hist.edited", {
                date: date(doc.updatedAt.slice(0, 10), "short"),
                rev: count(doc.rev),
              })}
            </li>
          ) : null}
          {doc.editReason ? <li>{t("hist.reason", { reason: doc.editReason })}</li> : null}
          {voided ? <li>{t("hist.voided", { reason: doc.voidReason ?? "" })}</li> : null}
        </ul>
      </Panel>

      {paying && !voided && !readOnly && st.duePaise > 0n ? (
        <AddPaymentSheet
          open={paying}
          onOpenChange={setPaying}
          godownId={godown._id}
          source={doc}
          duePaise={st.duePaise}
          direction="OUT"
          totalPaise={netPayable}
          paidPaise={st.paidPaise - advance}
        />
      ) : null}
      {settling && canSettle ? (
        <SettleAdvanceSheet
          open={settling}
          onOpenChange={setSettling}
          godownId={godown._id}
          purchase={doc}
          duePaise={st.duePaise}
        />
      ) : null}
      {payingFare && fareSt && !voided && !readOnly && fareSt.duePaise > 0n ? (
        <AddPaymentSheet
          open={payingFare}
          onOpenChange={setPayingFare}
          godownId={godown._id}
          source={doc}
          sourceId={fareSource}
          duePaise={fareSt.duePaise}
          direction="OUT"
          totalPaise={fareSt.bill.totalPaise}
          paidPaise={fareSt.paidPaise}
        />
      ) : null}
      <ConfirmDialog
        open={reversing}
        onOpenChange={setReversing}
        title={doc.interGola ? t("sl.transferReverse") : t("pur.reverse")}
        body={`${t("pur.reverseConfirm", { qty: `${formatWeightNumber(BigInt(doc.weight.netG), "QTL", o)} ${t("ui.unitQtlShort")}`, amount: money(BigInt(doc.totalPaise)) })}${active.length ? ` ${t("pur.reverseWithPayments", { count: count(active.length) })}` : ""}${advance > 0n ? ` ${t("adv.reverseBack", { amount: money(advance) })}` : ""}`}
        confirmLabel={t("pur.reverse")}
        onConfirm={async () => {
          if (!reason.trim()) return lazyToast(t("pay.reasonRequired"), "error");
          try {
            if (doc.interGola) await voidInterGolaTransfer(godown._id, doc._id, reason.trim());
            else await voidDoc(godown._id, doc._id, reason.trim(), { withPayments: true });
            lazyToast(t("pur.reversed"), "success");
            setReversing(false);
            router.replace("/purchase");
          } catch (e) {
            lazyToast(t(errorKey(e)), "error");
          }
        }}
      >
        <Input
          className="h-12 text-base"
          placeholder={t("pay.reason")}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          data-testid="reverse-reason"
        />
      </ConfirmDialog>
    </div>
  );
}

export default function PurchaseViewPage() {
  return (
    <PageSuspense>
      <Detail />
    </PageSuspense>
  );
}
