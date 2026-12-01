"use client";

/**
 * Write down / edit one Due Notebook row (DECISIONS D58): exactly the four fields — name (free
 * text, never a party), total due, paid till today, and "still to be paid" (read-only, total −
 * paid). On edit the total can't go below what is already paid (incl. payments added later).
 */
import { useRouter } from "next/navigation";
import { useState } from "react";
import { FormShell } from "@/components/forms/FormShell";
import { AmountInput } from "@/components/money/inputs";
import { lazyToast } from "@/components/system/IdleToaster";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { errorKey } from "@/client/errors";
import type { NotebookRow } from "@/client/queries/notebook";
import { RepoError } from "@/client/repo/context";
import { createDueNote, editDueNote } from "@/client/repo/notebook";
import { paiseToInput, parseAmountField } from "@/client/ui/parse";
import { paymentsSum } from "@/domain/dueNotebook";
import type { Godown } from "@/domain/schemas";
import { useI18n } from "@/i18n/I18nProvider";
import { cn } from "@/lib/utils";
import { NotebookInfo } from "./common";

export function NoteForm({ godown, existing }: { godown: Godown; existing?: NotebookRow }) {
  const { t, money } = useI18n();
  const router = useRouter();
  const [name, setName] = useState(existing?.note.name ?? "");
  const [total, setTotal] = useState(existing ? paiseToInput(existing.note.totalPaise) : "");
  const [paid, setPaid] = useState(existing ? paiseToInput(existing.note.initialPaidPaise) : "");
  const [tried, setTried] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const later = existing ? paymentsSum(existing.note._id, existing.payments) : 0n;
  const totalP = parseAmountField(total, true, 1n);
  const paidP = parseAmountField(paid, false, 0n);
  const paidNow = (paidP.value ?? 0n) + later;
  const remaining = totalP.value !== undefined ? totalP.value - paidNow : undefined;
  const paidOver = totalP.value !== undefined && paidNow > totalP.value;
  const nameMissing = name.trim() === "";
  const dirty = existing
    ? name !== existing.note.name ||
      total !== paiseToInput(existing.note.totalPaise) ||
      paid !== paiseToInput(existing.note.initialPaidPaise)
    : name !== "" || total !== "" || paid !== "";

  const overMessage =
    later > 0n ? t("nb.totalBelowPaid", { amount: money(paidNow) }) : t("nb.paidOverTotal");

  const save = async () => {
    setTried(true);
    setError(null);
    if (nameMissing || totalP.value === undefined || paidP.error || paidOver) return;
    setSaving(true);
    try {
      const input = {
        name: name.trim(),
        totalPaise: totalP.value,
        initialPaidPaise: paidP.value ?? 0n,
      };
      if (existing) await editDueNote(godown._id, existing.note._id, input);
      else await createDueNote(godown._id, input);
      lazyToast(t("nb.saved"), "success");
      router.replace("/notebook");
    } catch (e) {
      setError(
        e instanceof RepoError && e.code === "NOTEBOOK_PAID_OVER_TOTAL"
          ? overMessage
          : t(errorKey(e)),
      );
      setSaving(false);
    }
  };

  return (
    <FormShell
      title={`${existing ? t("nb.editTitle") : t("nb.newTitle")} · ${godown.name}`}
      dirty={dirty && !saving}
      saving={saving}
      onSubmit={() => void save()}
      backHref="/notebook"
      testId="nb-form"
      totals={
        <div className="flex min-w-0 flex-col">
          <span className="text-muted-foreground text-xs">{t("nb.remaining")}</span>
          <span
            className={cn(
              "tabular text-lg leading-tight font-bold wrap-anywhere",
              remaining !== undefined && remaining < 0n && "text-destructive",
            )}
            data-testid="nb-form-remaining-total"
          >
            {remaining !== undefined ? money(remaining) : "—"}
          </span>
        </div>
      }
    >
      <NotebookInfo />
      <div className="flex min-w-0 flex-col gap-1">
        <Label htmlFor="nb-name" className="text-sm">
          {t("nb.name")}
        </Label>
        <Input
          id="nb-name"
          className="h-12 text-base"
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={120}
          autoComplete="off"
          aria-invalid={tried && nameMissing ? true : undefined}
          data-testid="nb-name"
          autoFocus={!existing}
        />
        {tried && nameMissing ? (
          <p className="text-destructive text-xs" role="alert">
            {t("nb.nameRequired")}
          </p>
        ) : null}
      </div>
      <AmountInput
        label={t("nb.total")}
        value={total}
        onChange={setTotal}
        required
        allowZero={false}
        voice
        testId="nb-total"
        {...(tried && totalP.error ? { error: totalP.error } : {})}
      />
      <AmountInput
        label={later > 0n ? t("nb.initialPaid") : t("nb.paid")}
        value={paid}
        onChange={setPaid}
        voice
        testId="nb-paid"
        {...(later > 0n
          ? { hint: t("nb.laterPaid", { amount: money(later), total: money(paidNow) }) }
          : {})}
      />
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-sm font-medium">{t("nb.remaining")}</span>
        <output
          className="bg-muted/60 tabular flex h-12 items-center rounded-md border px-3 text-base font-semibold"
          data-testid="nb-remaining"
          data-value={remaining?.toString() ?? ""}
        >
          {remaining !== undefined ? money(remaining) : "—"}
        </output>
      </div>
      {paidOver ? (
        <p className="text-destructive text-sm" role="alert" data-testid="nb-form-over">
          {overMessage}
        </p>
      ) : null}
      {error ? (
        <p className="text-destructive text-sm" role="alert" data-testid="nb-form-error">
          {error}
        </p>
      ) : null}
    </FormShell>
  );
}
