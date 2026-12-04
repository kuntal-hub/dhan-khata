"use client";

/**
 * "অগ্রিম থেকে সমন্বয় করুন" on a saved purchase (DECISIONS D61): the sheet that settles part of
 * the farmer's bill from the party's advance (non-cash), and the rows that list every settlement
 * of the purchase in its payment history ("অগ্রিম সমন্বয়"), with "undo" for the later ones.
 */
import { useLiveQuery } from "dexie-react-hooks";
import { useState } from "react";
import { HandCoins, Undo2 } from "lucide-react";
import { DateField, FieldBox } from "@/components/entry/Fields";
import { LazyBottomSheet as BottomSheet } from "@/components/forms/LazyBottomSheet";
import { AmountInput } from "@/components/money/inputs";
import { ConfirmDialog } from "@/components/shell/ConfirmDialog";
import { lazyToast } from "@/components/system/IdleToaster";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { errorKey } from "@/client/errors";
import { settlementRoom } from "@/client/queries/advance";
import { removeAdvanceSettlement, settleFromAdvance } from "@/client/repo";
import { parseAmountField, paiseToInput } from "@/client/ui/parse";
import { todayIST } from "@/domain/dates";
import type { Purchase } from "@/domain/schemas";
import { formAdvanceOf } from "@/domain/v2/payments";
import { useI18n } from "@/i18n/I18nProvider";

export function SettleAdvanceSheet({
  open,
  onOpenChange,
  godownId,
  purchase,
  duePaise,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  godownId: string;
  purchase: Purchase;
  duePaise: bigint;
}) {
  const { t, money } = useI18n();
  const today = todayIST();
  const [date, setDate] = useState(
    today < purchase.transactionDate ? purchase.transactionDate : today,
  );
  const [amount, setAmount] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const room = useLiveQuery(() => settlementRoom(purchase, date), [purchase, date]);
  const max = room?.maxPaise ?? 0n;
  // Proposed: the most allowed; the user may type less, never more.
  const text = amount ?? (room ? paiseToInput(max) : "");
  const parsed = parseAmountField(text, true, 1n);
  const over = parsed.value !== undefined && room !== undefined && parsed.value > max;
  const save = async () => {
    setError(null);
    if (!room) return setError(t("common.loading"));
    if (parsed.error || parsed.value === undefined)
      return setError(t(parsed.error ?? "acct.required"));
    if (over) return setError(t("adv.overMax", { max: money(max) }));
    if (date < purchase.transactionDate) return setError(t("errors.domain.PAYMENT_BEFORE_DEAL"));
    setBusy(true);
    try {
      await settleFromAdvance(godownId, purchase._id, {
        date,
        amountPaise: parsed.value,
        ...(note.trim() ? { note: note.trim() } : {}),
      });
      lazyToast(t("adv.settled"), "success");
      onOpenChange(false);
    } catch (e) {
      setError(t(errorKey(e)));
    } finally {
      setBusy(false);
    }
  };
  if (!open) return null;
  return (
    <BottomSheet
      open={open}
      onOpenChange={onOpenChange}
      title={t("adv.settle")}
      description={t("adv.nonCashHint")}
      testId="settle-advance"
    >
      <dl
        className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1.5 rounded-xl bg-sky-50 p-3 text-sm text-sky-950 dark:bg-sky-950/60 dark:text-sky-100"
        data-testid="settle-context"
      >
        <dt>{t("adv.has")}</dt>
        <dd
          className="tabular text-right wrap-anywhere"
          data-testid="settle-available"
          data-paise={(room?.availablePaise ?? 0n).toString()}
        >
          {room ? money(room.availablePaise) : "—"}
        </dd>
        <dt>{t("pur.remainingDue")}</dt>
        <dd className="tabular text-right wrap-anywhere">{money(duePaise > 0n ? duePaise : 0n)}</dd>
      </dl>
      <DateField
        label={t("adv.settleDate")}
        value={date}
        onChange={setDate}
        min={purchase.transactionDate}
        testId="settle-date"
      />
      <AmountInput
        label={t("adv.amount")}
        value={text}
        onChange={setAmount}
        required
        testId="settle-amount"
        hint={t("adv.amountHint", { max: money(max) })}
      />
      {over ? (
        <p className="text-destructive text-sm" role="alert">
          {t("adv.overMax", { max: money(max) })}
        </p>
      ) : null}
      <FieldBox label={t("pur.notes")}>
        <Input
          className="h-12 text-base"
          value={note}
          maxLength={200}
          onChange={(e) => setNote(e.target.value)}
          data-testid="settle-note"
        />
      </FieldBox>
      {error ? (
        <p className="text-destructive text-sm" role="alert">
          {error}
        </p>
      ) : null}
      <Button
        className="h-12 text-base"
        disabled={busy || max <= 0n}
        onClick={() => void save()}
        data-testid="settle-save"
      >
        {t("adv.settle")}
      </Button>
    </BottomSheet>
  );
}

/** Every advance settlement of a purchase, as rows of its payment history. */
export function AdvanceSettlementRows({
  purchase,
  godownId,
  writable,
}: {
  purchase: Purchase;
  godownId: string;
  writable: boolean;
}) {
  const { t, money, date } = useI18n();
  const [undo, setUndo] = useState<{ id: string; amount: bigint } | null>(null);
  const form = formAdvanceOf(purchase);
  const rows = [
    ...(form > 0n
      ? [{ id: "", date: purchase.transactionDate, amount: form, note: t("adv.atPurchase") }]
      : []),
    ...(purchase.advanceSettlements ?? []).map((s) => ({
      id: s.id,
      date: s.date,
      amount: BigInt(s.amountPaise),
      note: s.note ?? "",
    })),
  ].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  if (rows.length === 0) return null;
  return (
    <>
      <ul className="flex flex-col divide-y" data-testid="advance-settlements">
        {rows.map((r, i) => (
          <li
            key={r.id || `form-${i}`}
            className="flex items-center gap-3 py-3"
            data-testid="advance-settlement-row"
          >
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-sky-50 text-sky-700 dark:bg-sky-950/60 dark:text-sky-200">
              <HandCoins className="size-5" aria-hidden />
            </span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span
                className="tabular text-[15px] font-semibold wrap-anywhere"
                data-testid="advance-settlement-amount"
                data-paise={r.amount.toString()}
              >
                {money(r.amount)}
              </span>
              <span className="text-muted-foreground text-xs">
                {t("adv.historyRow")} · {date(r.date, "short")} · {t("adv.nonCash")}
                {r.note ? ` · ${r.note}` : ""}
              </span>
            </span>
            {writable && r.id ? (
              <Button
                variant="ghost"
                size="icon"
                className="text-destructive size-11 shrink-0"
                aria-label={t("adv.undo")}
                onClick={() => setUndo({ id: r.id, amount: r.amount })}
                data-testid="advance-settlement-undo"
              >
                <Undo2 className="size-5" aria-hidden />
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
      <ConfirmDialog
        open={undo !== null}
        onOpenChange={(o) => !o && setUndo(null)}
        title={t("adv.undo")}
        body={undo ? t("adv.undoConfirm", { amount: money(undo.amount) }) : ""}
        confirmLabel={t("adv.undo")}
        onConfirm={async () => {
          if (!undo) return;
          try {
            await removeAdvanceSettlement(godownId, purchase._id, undo.id);
            lazyToast(t("adv.undone"), "success");
            setUndo(null);
          } catch (e) {
            lazyToast(t(errorKey(e)), "error");
          }
        }}
      />
    </>
  );
}
