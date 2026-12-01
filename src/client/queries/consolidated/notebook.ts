/**
 * Due Notebook across the user's Golas (DECISIONS D58), read-only like the rest of
 * `consolidated`: every row keeps its own Gola (`note.godownId`); the totals are their sum.
 * Writes always go to the active Gola only.
 */
import type { DueNote, DueNotePayment } from "@/domain/dueNotebook";
import { db } from "../../db/dexie";
import { buildNotebook, type Notebook } from "../notebook";

export async function dueNotebookFor(godownIds: readonly string[]): Promise<Notebook> {
  const d = db();
  const notes: DueNote[] = [];
  const payments: DueNotePayment[] = [];
  for (const g of godownIds) {
    notes.push(...(await d.dueNotes.where("godownId").equals(g).toArray()));
    payments.push(...(await d.dueNotePayments.where("godownId").equals(g).toArray()));
  }
  return buildNotebook(notes, payments);
}
