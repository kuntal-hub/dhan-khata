/**
 * Due Notebook reads (DECISIONS D58): only the notebook's own tables. Nothing else in the app
 * reads these tables, and these functions read nothing else, so the memo can never move a
 * number of the books (dashboard, cashbook, balances, stock, reports).
 */
import {
  byRemainingDesc,
  matchesFilter,
  noteState,
  notebookTotals,
  type DueNote,
  type DueNotePayment,
  type NotebookFilter,
  type NotebookTotals,
  type NoteState,
} from "@/domain/dueNotebook";
import { buildSearchKey, matchesSearch } from "@/i18n/translit";
import { db } from "../db/dexie";

export interface NotebookRow {
  note: DueNote;
  state: NoteState;
  /** Later payments, newest first. */
  payments: DueNotePayment[];
  searchKey: string;
}

export interface Notebook {
  rows: NotebookRow[];
  /** Over every active row (not only the shown ones). */
  totals: NotebookTotals;
}

export function buildNotebook(
  notes: readonly DueNote[],
  payments: readonly DueNotePayment[],
): Notebook {
  const byNote = new Map<string, DueNotePayment[]>();
  for (const p of payments) byNote.set(p.noteId, [...(byNote.get(p.noteId) ?? []), p]);
  const rows = notes
    .filter((n) => n.status === "active")
    .map((note) => {
      const own = byNote.get(note._id) ?? [];
      return {
        note,
        state: noteState(note, own),
        payments: [...own].sort(
          (a, b) => b.date.localeCompare(a.date) || b.createdAt.localeCompare(a.createdAt),
        ),
        searchKey: buildSearchKey(note.name),
      };
    })
    .sort(byRemainingDesc);
  return { rows, totals: notebookTotals(rows.map((r) => r.state)) };
}

/** One Gola's notebook. */
export async function dueNotebook(godownId: string): Promise<Notebook> {
  const d = db();
  const [notes, payments] = await Promise.all([
    d.dueNotes.where("godownId").equals(godownId).toArray(),
    d.dueNotePayments.where("godownId").equals(godownId).toArray(),
  ]);
  return buildNotebook(notes, payments);
}

/** The rows to show: filter chip + name search (Bengali / English / transliterated). */
export function visibleRows(
  rows: readonly NotebookRow[],
  filter: NotebookFilter,
  query: string,
): NotebookRow[] {
  const q = query.trim();
  return rows.filter(
    (r) => matchesFilter(r.state, filter) && (q === "" || matchesSearch(r.searchKey, q)),
  );
}

/** One row of a Gola (edit form). */
export async function dueNoteRow(godownId: string, id: string): Promise<NotebookRow | null> {
  const d = db();
  const note = await d.dueNotes.get(id);
  if (!note || note.godownId !== godownId || note.status !== "active") return null;
  const payments = await d.dueNotePayments.where("noteId").equals(id).toArray();
  return buildNotebook([note], payments).rows[0] ?? null;
}
