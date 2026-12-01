"use client";

/**
 * Small pieces of the Due Notebook screens (DECISIONS D58). The notebook is a memo outside the
 * books: its components import only the notebook's own repo / queries, never posting, payment or
 * stock code (`tests/unit/notebook-isolation.test.ts`).
 */
import { useId } from "react";
import { Info, Search } from "lucide-react";
import { useGodownRole } from "@/client/hooks";
import { useWriteGodown } from "@/components/system/page";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { todayIST } from "@/domain/dates";
import { useI18n } from "@/i18n/I18nProvider";
import { cn } from "@/lib/utils";

/** "This notebook is not added to cash or any other account." */
export function NotebookInfo({ className }: { className?: string }) {
  const { t } = useI18n();
  return (
    <p
      role="note"
      data-testid="nb-info"
      className={cn(
        "tone-gold flex items-start gap-2 rounded-2xl border border-(--sa)/25 bg-[color-mix(in_oklab,var(--sa)_8%,var(--card))] px-3 py-2.5 text-sm",
        className,
      )}
    >
      <Info className="mt-0.5 size-4 shrink-0 text-(--sa)" aria-hidden />
      <span className="min-w-0">{t("nb.info")}</span>
    </p>
  );
}

/** "পরিশোধ / Settled" tag. */
export function SettledTag() {
  const { t } = useI18n();
  return (
    <span
      data-testid="nb-settled"
      className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full bg-emerald-50 px-2.5 text-xs font-semibold text-emerald-800 ring-1 ring-emerald-600/25 ring-inset dark:bg-emerald-950/60 dark:text-emerald-300"
    >
      <span className="size-1.5 rounded-full bg-current opacity-80" aria-hidden />
      {t("nb.settled")}
    </span>
  );
}

export function NotebookSearch({
  value,
  onChange,
}: {
  value: string;
  onChange: (v: string) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="bg-card shadow-card flex items-center gap-2 rounded-2xl border px-3">
      <Search className="text-muted-foreground size-5" aria-hidden />
      <input
        className="h-12 min-w-0 flex-1 bg-transparent text-base outline-none"
        placeholder={t("nb.search")}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        aria-label={t("nb.search")}
        data-testid="nb-search"
      />
    </div>
  );
}

/** A payment date: today by default, never in the future (the shared DateField's rule). */
export function NoteDateField({
  label,
  value,
  onChange,
  testId,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  testId?: string;
}) {
  const { t } = useI18n();
  const id = useId();
  const today = todayIST();
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Label htmlFor={id} className="text-sm">
        {label}
      </Label>
      <Input
        id={id}
        type="date"
        className="h-12 text-base"
        value={value}
        max={today}
        onChange={(e) => onChange(e.target.value)}
        data-testid={testId}
      />
      {value > today ? (
        <p className="text-destructive text-xs" role="alert">
          {t("dateF.future")}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Where the notebook can be written: one active Gola, owner or manager (`notebook.write`).
 * "All Golas" mode, archived Golas, viewers and (via RoleGate) the entry role only read.
 */
export function useNotebookWrite(): { godownId: string | null; canWrite: boolean } {
  const { godownId, readOnly } = useWriteGodown();
  const role = useGodownRole();
  return {
    godownId,
    canWrite: !readOnly && !!godownId && (role === "owner" || role === "manager"),
  };
}
