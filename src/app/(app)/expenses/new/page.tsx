"use client";

import { ExpenseForm } from "@/components/expenses/ExpenseForm";
import {
  Fresh,
  PageSuspense,
  ReadOnlyNotice,
  useParam,
  useWriteGodown,
} from "@/components/system/page";

function New() {
  const { godown, readOnly } = useWriteGodown();
  const category = useParam("category") ?? undefined;
  const link = useParam("link") ?? undefined;
  if (readOnly || !godown) return <ReadOnlyNotice reason={readOnly ?? "noGodown"} />;
  return (
    <Fresh>
      <ExpenseForm
        godown={godown}
        {...(category ? { presetCategory: category } : {})}
        {...(link ? { presetDeal: link } : {})}
      />
    </Fresh>
  );
}

export default function NewExpensePage() {
  return (
    <PageSuspense>
      <New />
    </PageSuspense>
  );
}
