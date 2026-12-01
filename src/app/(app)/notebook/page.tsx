"use client";

import { NotebookList } from "@/components/notebook/NotebookList";
import { SectionPage } from "@/components/shell/SectionPage";

/**
 * Section 9 — পুরনো বাকির খাতা / Due Notebook (requirement_v2 §12.9, DECISIONS D58). A memo of old
 * dues, outside the books: it never changes cash, balances, dues, stock, profit or any report.
 */
export default function NotebookPage() {
  return <SectionPage sectionKey="notebook" render={() => <NotebookList />} />;
}
