"use client";

/**
 * "+ জমা যোগ করুন": one more payment on a Due Notebook row (amount + date, default today). Saved
 * as its own record; never more than what is still to pay. Touches nothing outside the notebook.
 */
import { useState } from "react";
import { LazyBottomSheet as BottomSheet } from "@/components/forms/LazyBottomSheet";
import { AmountInput } from "@/components/money/inputs";
import { NoteDateField } from "./common";
import { lazyToast } from "@/components/system/IdleToaster";
import { Button } from "@/components/ui/button";
import { errorKey } from "@/client/errors";
import { addDueNotePayment } from "@/client/repo/notebook";
import { RepoError } from "@/client/repo/context";
import type { NotebookRow } from "@/client/queries/notebook";
import { parseAmountField } from "@/client/ui/parse";
import { todayIST } from "@/domain/dates";
import { useI18n } from "@/i18n/I18nProvider";

export function NotePaymentSheet({
  godownId,
  row,
  onClose,
}: {
  godownId: string;
  row: NotebookRow;
  onClose: () => void;
}) {
  const { t, money } = useI18n();
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(todayIST());
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const remaining = row.state.remainingPaise;
  const parsed = parseAmountField(amount, true, 1n);
  const over = parsed.value !== undefined && parsed.value > remaining;

  const save = async () => {
    setError(null);
    if (parsed.value === undefined)
      return setError(t(parsed.error ?? "errors.validation.required"));
    if (over) return setError(t("nb.overRemaining", { amount: money(remaining) }));
    if (!date || date > todayIST()) return setError(t("dateF.future"));
    setBusy(true);
    try {
      await addDueNotePayment(godownId, row.note._id, { amountPaise: parsed.value, date });
      lazyToast(t("nb.paymentSaved", { amount: money(remaining - parsed.value) }), "success");
      onClose();
    } catch (e) {
      if (e instanceof RepoError && e.code === "NOTEBOOK_OVERPAYMENT") {
        setError(t("nb.overRemaining", { amount: money(remaining) }));
      } else setError(t(errorKey(e)));
    } finally {
      setBusy(false);
    }
  };

  return (
    <BottomSheet
      open
      onOpenChange={(o) => !o && onClose()}
      title={t("nb.addPayment")}
      description={t("nb.remainingIs", { name: row.note.name, amount: money(remaining) })}
      testId="nb-pay"
    >
      <AmountInput
        label={t("nb.paymentAmount")}
        value={amount}
        onChange={(v) => {
          setAmount(v);
          setError(null);
        }}
        required
        allowZero={false}
        voice
        testId="nb-pay-amount"
      />
      <NoteDateField
        label={t("nb.paymentDate")}
        value={date}
        onChange={setDate}
        testId="nb-pay-date"
      />
      {error || over ? (
        <p className="text-destructive text-sm" role="alert" data-testid="nb-pay-error">
          {error ?? t("nb.overRemaining", { amount: money(remaining) })}
        </p>
      ) : null}
      <Button
        className="h-12 text-base"
        disabled={busy}
        onClick={() => void save()}
        data-testid="nb-pay-save"
      >
        {t("nb.savePayment")}
      </Button>
    </BottomSheet>
  );
}
