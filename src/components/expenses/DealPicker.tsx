"use client";

/**
 * "কোন লেনদেনের খরচ?" on an expense (DECISIONS D62): link the cost to a purchase (it becomes part
 * of the paddy's cost), a sale / mill dispatch (that sale's direct cost) or a milling conversion
 * (part of the rice's cost). Optional; none = a general expense. Profit analysis only.
 */
import { useId } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { FieldBox } from "@/components/entry/Fields";
import { linkableDeals, type LinkableDeal } from "@/client/queries/profit";
import { useI18n } from "@/i18n/I18nProvider";
import { registerLateStrings } from "@/i18n/late";

registerLateStrings();

export function DealPicker({
  godownId,
  value,
  onChange,
}: {
  godownId: string;
  value?: string;
  onChange: (id: string | undefined) => void;
}) {
  const { t, date } = useI18n();
  const id = useId();
  const deals = useLiveQuery(() => linkableDeals(godownId, value), [godownId, value]);
  const kind = (d: LinkableDeal) =>
    t(
      d.type === "PURCHASE"
        ? "prf.link.PURCHASE"
        : d.type === "SALE"
          ? "prf.link.SALE"
          : d.type === "MILL_DISPATCH"
            ? "prf.link.MILL_DISPATCH"
            : "prf.link.CONVERSION",
    );
  return (
    <FieldBox label={t("prf.linkTo")} htmlFor={id} hint={t("prf.linkHint")}>
      <select
        id={id}
        className="border-input bg-card h-12 w-full min-w-0 rounded-md border px-3 text-base"
        value={value ?? ""}
        onChange={(e) => onChange(e.target.value || undefined)}
        data-testid="expense-deal"
      >
        <option value="">{t("prf.linkNone")}</option>
        {(deals ?? []).map((d) => (
          <option key={d.id} value={d.id}>
            {t("prf.linkOption", {
              kind: kind(d),
              number: d.number,
              date: date(d.date, "short"),
              party: d.partyName,
            })}
          </option>
        ))}
      </select>
    </FieldBox>
  );
}
