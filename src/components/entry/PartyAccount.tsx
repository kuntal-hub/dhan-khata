"use client";

/**
 * Party account pieces shared by the farmer and customer accounts (requirement_v2 §12.2, §12.3):
 * the ledger statement (every source, running balance, link to each source) and the on-account
 * advance sheet (given = OUT, received = IN).
 */
import Link from "next/link";
import { useState } from "react";
import { LazyBottomSheet as BottomSheet } from "@/components/forms/LazyBottomSheet";
import { lazyToast } from "@/components/system/IdleToaster";
import { Button } from "@/components/ui/button";
import { docPath } from "@/components/entry/docPath";
import { errorKey } from "@/client/errors";
import type { LedgerRow } from "@/client/queries/purchases";
import { payAdvance, type PaymentPart } from "@/client/repo";
import { useI18n } from "@/i18n/I18nProvider";
import type { TKey } from "@/i18n/translate";
import { cn } from "@/lib/utils";
import type { Party } from "@/domain/schemas";
import { PartyForm } from "./Fields";
import { emptyPay, PaymentFields, toPart, type PayState } from "./Payments";

export function LedgerTable({
  rows,
  debitLabel,
  creditLabel,
  testId,
}: {
  rows: readonly LedgerRow[];
  debitLabel: string;
  creditLabel: string;
  testId: string;
}) {
  const { t, money, date } = useI18n();
  if (rows.length === 0)
    return <p className="text-muted-foreground py-3 text-sm">{t("ui.empty")}</p>;
  // One DOM for every width: on a phone each entry is two lines (date + type | balance, then the
  // debit / credit amount with its label); from `sm` the same cells line up as four columns under
  // a header. Amounts never overlap: long ones wrap inside their own cell.
  const amountCell = (label: string, paise: bigint) => (
    <span
      className={cn(
        "tabular min-w-0 text-sm wrap-anywhere sm:text-right",
        paise ? "" : "hidden sm:block",
      )}
    >
      {paise ? (
        <>
          <span className="text-muted-foreground mr-1 text-xs sm:hidden">{label}</span>
          {money(paise)}
        </>
      ) : null}
    </span>
  );
  return (
    <div className="text-sm" data-testid={testId}>
      <div className="text-muted-foreground hidden grid-cols-4 gap-x-3 border-b py-2 text-xs font-semibold sm:grid">
        <span>{t("pay.date")}</span>
        <span className="text-right">{debitLabel}</span>
        <span className="text-right">{creditLabel}</span>
        <span className="text-right">{t("farmerV.closing")}</span>
      </div>
      <div className="divide-y">
        {rows.map((r) => {
          const href = docPath(r.doc);
          const label = t(`voucherType.${r.doc.type}` as TKey);
          return (
            <div
              key={r.doc._id}

              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 py-2 sm:grid-cols-4"
              data-testid={`${testId}-row`}
              data-date={r.date}
            >
              <span className="col-start-1 row-start-1 min-w-0 sm:col-auto sm:row-auto">
                <span className="whitespace-nowrap">{date(r.date, "short")}</span>
                {href ? (
                  <Link href={href} className="text-primary block text-xs wrap-anywhere">
                    {label}
                  </Link>
                ) : (
                  <span className="text-muted-foreground block text-xs wrap-anywhere">{label}</span>
                )}
              </span>
              <span className="col-start-1 row-start-2 flex min-w-0 flex-wrap gap-x-3 sm:contents">
                {amountCell(debitLabel, r.debitPaise)}
                {amountCell(creditLabel, r.creditPaise)}
              </span>
              <span className="col-start-2 row-span-2 row-start-1 flex min-w-0 flex-col items-end text-right sm:col-auto sm:row-auto sm:row-span-1">
                <span className="text-muted-foreground text-xs sm:hidden">
                  {t("farmerV.closing")}
                </span>
                <span className="tabular font-medium wrap-anywhere">
                  {money(r.balancePaise < 0n ? -r.balancePaise : r.balancePaise)}
                </span>
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

export function AdvanceSheet({
  godownId,
  partyId,
  direction,
  title,
  onClose,
  sourceType = "PARTY_ADVANCE",
  onSave,
}: {
  godownId: string;
  partyId: string;
  direction: "IN" | "OUT";
  title: string;
  onClose: () => void;
  /** SECOND_PARTY: money given / received on a second party's account (§12.8A). */
  sourceType?: "PARTY_ADVANCE" | "SECOND_PARTY";
  /** Save the money some other way (e.g. linked to a mill return). */
  onSave?: (part: PaymentPart) => Promise<void>;
}) {
  const { t } = useI18n();
  const [s, setS] = useState<PayState>(emptyPay());
  const [error, setError] = useState<string | null>(null);
  const save = async () => {
    const r = toPart(s, false);
    if (r.error || !r.part) return setError(t(r.error ?? "errors.validation.required"));
    try {
      if (onSave) await onSave(r.part);
      else await payAdvance(godownId, partyId, direction, r.part, sourceType);
      lazyToast(t("pay.saved"), "success");
      onClose();
    } catch (e) {
      setError(t(errorKey(e)));
    }
  };
  return (
    <BottomSheet open onOpenChange={(o) => !o && onClose()} title={title} testId="advance-sheet">
      <PaymentFields
        godownId={godownId}
        value={s}
        onChange={setS}
        amountLabel={t("pay.amount")}
        testId="advance-pay"
      />
      {error ? <p className="text-destructive text-sm">{error}</p> : null}
      <Button className="h-12 text-base" onClick={() => void save()} data-testid="advance-save">
        {t("pay.save")}
      </Button>
    </BottomSheet>
  );
}

/** Edit a party's name, mobile and address from its account page (books unchanged). */
export function EditPartySheet({
  godownId,
  party,
  onClose,
}: {
  godownId: string;
  party: Party;
  onClose: () => void;
}) {
  const { t } = useI18n();
  return (
    <BottomSheet
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("partyV2.edit")}
      description={t("partyV2.editHint")}
      testId="edit-party-sheet"
    >
      <PartyForm
        godownId={godownId}
        existing={party}
        onDone={() => {
          lazyToast(t("partyV2.saved"), "success");
          onClose();
        }}
        onCancel={onClose}
      />
    </BottomSheet>
  );
}
