"use client";

/**
 * পুরনো বাকির খাতা / Due Notebook (requirement_v2 §12.9, DECISIONS D58): three totals, the
 * "not added to any account" line, name search, Pending / Settled / All chips (Pending first),
 * rows sorted by what is still to pay (largest first). Each row: add payment, edit, delete.
 * A memo only: it reads and writes the notebook tables and nothing else.
 */
import Link from "next/link";
import { useLiveQuery } from "dexie-react-hooks";
import { useDeferredValue, useMemo, useState } from "react";
import { ChevronDown, NotebookPen, Pencil, Plus, Trash2 } from "lucide-react";
import { EmptyState, Skeleton } from "@/components/kit/Kit";
import { ConfirmDialog } from "@/components/shell/ConfirmDialog";
import { lazyToast } from "@/components/system/IdleToaster";
import { Button } from "@/components/ui/button";
import { useActiveGodown } from "@/client/hooks";
import { errorKey } from "@/client/errors";
import { dueNotebookFor } from "@/client/queries/consolidated/notebook";
import { dueNotebook, visibleRows, type NotebookRow } from "@/client/queries/notebook";
import { deleteDueNote } from "@/client/repo/notebook";
import type { NotebookFilter } from "@/domain/dueNotebook";
import { useI18n } from "@/i18n/I18nProvider";
import { cn } from "@/lib/utils";
import { NotePaymentSheet } from "./NotePaymentSheet";
import { NotebookInfo, NotebookSearch, SettledTag, useNotebookWrite } from "./common";

const FILTERS: readonly NotebookFilter[] = ["pending", "settled", "all"];

function Total({
  label,
  paise,
  testId,
  tone,
}: {
  label: string;
  paise: bigint;
  testId: string;
  tone: "neutral" | "in" | "out";
}) {
  const { money } = useI18n();
  const text = money(paise);
  // Sized to the tile (container units, like MetricCard) so an amount never breaks mid-number.
  const fontSize = `clamp(11px, calc(165cqi / ${Math.max(text.length, 1)}), 18px)`;
  return (
    <div className="bg-card shadow-card @container flex min-w-0 flex-col gap-1 rounded-[1.25rem] border p-3">
      <span className="text-muted-foreground text-xs leading-snug font-medium">{label}</span>
      <span
        style={{ fontSize }}
        className={cn(
          // Wraps only for a huge amount the minimum size can't fit (never overflows the tile).
          "tabular leading-tight font-bold wrap-anywhere",
          tone === "in" && "text-money-in",
          tone === "out" && "text-money-out",
        )}
        data-testid={testId}
        data-value={paise.toString()}
      >
        {text}
      </span>
    </div>
  );
}

function Amount({
  label,
  paise,
  testId,
  strong = false,
}: {
  label: string;
  paise: bigint;
  testId: string;
  strong?: boolean;
}) {
  const { money } = useI18n();
  return (
    <div className="flex min-w-0 flex-col">
      <dt className="text-muted-foreground text-xs">{label}</dt>
      <dd
        className={cn(
          "tabular text-sm wrap-anywhere",
          strong ? "text-[15px] font-bold" : "font-semibold",
          strong && paise < 0n && "text-destructive",
        )}
        data-testid={testId}
        data-value={paise.toString()}
      >
        {money(paise)}
      </dd>
    </div>
  );
}

function NoteCard({
  row,
  canWrite,
  golaName,
  onPay,
  onDelete,
}: {
  row: NotebookRow;
  canWrite: boolean;
  golaName?: string;
  onPay: () => void;
  onDelete: () => void;
}) {
  const { t, money, date, count } = useI18n();
  const [open, setOpen] = useState(false);
  const { note, state, payments } = row;
  return (
    <li
      className="bg-card shadow-card anim-rise flex min-w-0 flex-col gap-3 rounded-[1.25rem] border p-3.5"
      data-testid="nb-row"
      data-name={note.name}
      data-settled={state.settled ? "yes" : "no"}
    >
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col">
          <span className="text-[15px] leading-snug font-semibold wrap-anywhere">{note.name}</span>
          {golaName ? <span className="text-muted-foreground text-xs">{golaName}</span> : null}
        </div>
        {state.settled && state.remainingPaise === 0n ? <SettledTag /> : null}
      </div>
      <dl className="grid grid-cols-3 gap-2">
        <Amount label={t("nb.total")} paise={state.totalPaise} testId="nb-row-total" />
        <Amount label={t("nb.paid")} paise={state.paidPaise} testId="nb-row-paid" />
        <Amount
          label={t("nb.remaining")}
          paise={state.remainingPaise}
          testId="nb-row-remaining"
          strong
        />
      </dl>
      {state.remainingPaise < 0n ? (
        <p className="text-destructive text-xs" role="alert">
          {t("nb.overpaid")}
        </p>
      ) : null}
      {canWrite ? (
        <div className="flex flex-wrap items-center gap-2">
          {!state.settled ? (
            <Button className="h-11 min-w-0 flex-1" onClick={onPay} data-testid="nb-row-pay">
              <Plus className="size-4" strokeWidth={2.5} aria-hidden />
              <span className="truncate">{t("nb.addPayment")}</span>
            </Button>
          ) : null}
          <Button asChild variant="outline" className="h-11">
            <Link href={`/notebook/edit?id=${note._id}`} data-testid="nb-row-edit">
              <Pencil className="size-4" aria-hidden />
              {t("nb.edit")}
            </Link>
          </Button>
          <Button
            variant="outline"
            className="text-destructive h-11"
            onClick={onDelete}
            data-testid="nb-row-delete"
            aria-label={t("nb.delete")}
          >
            <Trash2 className="size-4" aria-hidden />
            <span className="sr-only sm:not-sr-only">{t("nb.delete")}</span>
          </Button>
        </div>
      ) : null}
      {payments.length > 0 ? (
        <div className="flex flex-col gap-1">
          <button
            type="button"
            className="text-primary flex min-h-11 items-center gap-1 self-start text-sm font-medium"
            aria-expanded={open}
            onClick={() => setOpen((o) => !o)}
            data-testid="nb-row-payments-toggle"
          >
            <ChevronDown
              className={cn("size-4 transition-transform", open && "rotate-180")}
              aria-hidden
            />
            {open ? t("nb.hidePayments") : t("nb.payments", { count: count(payments.length) })}
          </button>
          {open ? (
            <ul className="divide-y rounded-xl border" data-testid="nb-row-payments">
              {payments.map((p) => (
                <li
                  key={p._id}
                  className="flex items-center justify-between gap-2 px-3 py-2 text-sm"
                  data-testid="nb-payment"
                >
                  <span className="text-muted-foreground">{date(p.date, "short")}</span>
                  <span className="tabular font-semibold wrap-anywhere">
                    {money(BigInt(p.amountPaise))}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

export function NotebookList() {
  const { t, money } = useI18n();
  const { godownId, consolidated, godowns } = useActiveGodown();
  const { canWrite } = useNotebookWrite();
  const [q, setQ] = useState("");
  const dq = useDeferredValue(q);
  const [filter, setFilter] = useState<NotebookFilter>("pending");
  const [paying, setPaying] = useState<NotebookRow | null>(null);
  const [deleting, setDeleting] = useState<NotebookRow | null>(null);
  const golaIds = useMemo(
    () => (godowns ?? []).filter((g) => g.status === "active").map((g) => g._id),
    [godowns],
  );
  const golaName = useMemo(
    () => new Map((godowns ?? []).map((g) => [g._id, g.name] as const)),
    [godowns],
  );
  const book = useLiveQuery(
    () => (consolidated ? dueNotebookFor(golaIds) : godownId ? dueNotebook(godownId) : null),
    [consolidated, godownId, golaIds.join(",")],
  );
  const rows = book ? visibleRows(book.rows, filter, dq) : [];

  return (
    <div className="flex flex-col gap-3" data-testid="notebook">
      <NotebookInfo />
      {consolidated ? (
        <p className="text-muted-foreground text-sm" data-testid="nb-all-golas">
          {t("nb.allGolas")}
        </p>
      ) : null}
      {book ? (
        <div className="grid grid-cols-3 gap-2">
          <Total
            label={t("nb.sumTotal")}
            paise={book.totals.totalPaise}
            testId="nb-sum-total"
            tone="neutral"
          />
          <Total
            label={t("nb.sumPaid")}
            paise={book.totals.paidPaise}
            testId="nb-sum-paid"
            tone="in"
          />
          <Total
            label={t("nb.sumRemaining")}
            paise={book.totals.remainingPaise}
            testId="nb-sum-remaining"
            tone="out"
          />
        </div>
      ) : null}
      <NotebookSearch value={q} onChange={setQ} />
      <div
        className="-mx-3 flex gap-2 overflow-x-auto px-3 pb-1 sm:mx-0 sm:px-0"
        role="group"
        aria-label={t("nb.filterLabel")}
      >
        {FILTERS.map((f) => (
          <button
            key={f}
            type="button"
            aria-pressed={filter === f}
            onClick={() => setFilter(f)}
            className="chip min-h-11"
            data-testid={`nb-filter-${f}`}
          >
            {t(`nb.filter.${f}`)}
          </button>
        ))}
      </div>
      {book === undefined ? (
        <Skeleton />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={NotebookPen}
          title={
            !book || book.rows.length === 0
              ? t("nb.empty")
              : dq.trim()
                ? t("nb.noneFound")
                : t(`nb.noneIn.${filter}`)
          }
          {...(!book || book.rows.length === 0 ? { hint: t("nb.emptyHint") } : {})}
        />
      ) : (
        <ul className="flex flex-col gap-3" data-testid="nb-list">
          {rows.map((r) => (
            <NoteCard
              key={r.note._id}
              row={r}
              canWrite={canWrite && !consolidated}
              {...(consolidated ? { golaName: golaName.get(r.note.godownId) ?? "" } : {})}
              onPay={() => setPaying(r)}
              onDelete={() => setDeleting(r)}
            />
          ))}
        </ul>
      )}
      {paying && godownId ? (
        <NotePaymentSheet godownId={godownId} row={paying} onClose={() => setPaying(null)} />
      ) : null}
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(o) => !o && setDeleting(null)}
        title={t("nb.deleteTitle")}
        body={deleting ? t("nb.deleteBody", { name: deleting.note.name }) : ""}
        confirmLabel={t("nb.delete")}
        onConfirm={async () => {
          if (!deleting || !godownId) return;
          try {
            await deleteDueNote(godownId, deleting.note._id);
            lazyToast(t("nb.deleted"), "success");
            setDeleting(null);
          } catch (e) {
            lazyToast(t(errorKey(e)), "error");
          }
        }}
      >
        {deleting ? (
          <p className="tabular text-sm" data-testid="nb-delete-summary">
            {t("nb.remainingIs", {
              name: deleting.note.name,
              amount: money(deleting.state.remainingPaise),
            })}
          </p>
        ) : null}
      </ConfirmDialog>
    </div>
  );
}
