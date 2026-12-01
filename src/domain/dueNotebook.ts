/**
 * পুরনো বাকির খাতা / Due Notebook (requirement_v2 §12.9, DECISIONS D58): a MEMO of old dues.
 *
 * It is deliberately outside the books: no ledger lines, no stock moves, no payment documents,
 * no party. Nothing here may change a number anywhere else in the app, so this module (and every
 * module of the notebook) must never import the posting / payment / stock code
 * (`domain/v2/*`, `domain/posting`, `repo/docs`, …). `tests/unit/notebook-isolation.test.ts`
 * guards that.
 *
 * Records (both Gola-scoped, synced through the outbox like everything else):
 *  - `dueNote`: name + total due + the amount already paid when it was written down;
 *  - `dueNotePayment`: one later payment (amount + date), insert-only, so payments added offline
 *    on two phones are two records and both survive the sync.
 * Paid till today = initial paid + Σ payments; still to pay = total − paid (never stored).
 * Pure: no I/O. Money is integer paise (bigint), serialized as decimal strings.
 */
import { z } from "zod";
import { DomainError } from "./errors";
import { Id, IsoTimestamp, NonNegIntStr, PosIntStr, YmdStr } from "./schemas/common";

export const NOTEBOOK_ENTITIES = ["dueNote", "dueNotePayment"] as const;
export type NotebookEntity = (typeof NOTEBOOK_ENTITIES)[number];

export function isNotebookEntity(e: string): e is NotebookEntity {
  return (NOTEBOOK_ENTITIES as readonly string[]).includes(e);
}

const Bookkeeping = {
  _id: Id,
  businessId: Id,
  godownId: Id,
  rev: z.number().int().min(1),
  createdAt: IsoTimestamp,
  createdBy: Id,
  deviceId: Id.optional(),
  updatedAt: IsoTimestamp,
  updatedBy: Id,
  serverSeq: z.number().int().min(0).optional(),
};

export const DueNoteSchema = z.strictObject({
  ...Bookkeeping,
  /** Free text; never a party (D58). */
  name: z.string().trim().min(1).max(120),
  totalPaise: PosIntStr,
  /** Paid before the row was written down (the form's "paid till today" at creation). */
  initialPaidPaise: NonNegIntStr,
  /** Deleted rows stay as records (sync), hidden everywhere. */
  status: z.enum(["active", "deleted"]),
});
export type DueNote = z.infer<typeof DueNoteSchema>;

export const DueNotePaymentSchema = z.strictObject({
  ...Bookkeeping,
  noteId: Id,
  amountPaise: PosIntStr,
  date: YmdStr,
});
export type DueNotePayment = z.infer<typeof DueNotePaymentSchema>;

/** Fields a device may change on a row (field-level merge on the server). */
export const DUE_NOTE_FIELDS = ["name", "totalPaise", "initialPaidPaise", "status"] as const;
export type DueNoteField = (typeof DUE_NOTE_FIELDS)[number];

export interface NoteState {
  totalPaise: bigint;
  paidPaise: bigint;
  /** total − paid; negative only if two phones together paid more (shown, never hidden). */
  remainingPaise: bigint;
  settled: boolean;
}

/** Σ of the payments that belong to `noteId`. */
export function paymentsSum(noteId: string, payments: readonly DueNotePayment[]): bigint {
  let s = 0n;
  for (const p of payments) if (p.noteId === noteId) s += BigInt(p.amountPaise);
  return s;
}

export function noteState(
  note: Pick<DueNote, "_id" | "totalPaise" | "initialPaidPaise">,
  payments: readonly DueNotePayment[],
): NoteState {
  const totalPaise = BigInt(note.totalPaise);
  const paidPaise = BigInt(note.initialPaidPaise) + paymentsSum(note._id, payments);
  const remainingPaise = totalPaise - paidPaise;
  return { totalPaise, paidPaise, remainingPaise, settled: remainingPaise <= 0n };
}

/**
 * A row's amounts: total > 0, initial paid ≥ 0, and the total never below what is already paid
 * (initial + later payments). Throws `NOTEBOOK_PAID_OVER_TOTAL`.
 */
export function checkNoteAmounts(
  totalPaise: bigint,
  initialPaidPaise: bigint,
  laterPaymentsPaise = 0n,
): void {
  if (totalPaise <= 0n) throw new DomainError("VALIDATION_FAILED", "totalPaise");
  if (initialPaidPaise < 0n) throw new DomainError("VALIDATION_FAILED", "initialPaidPaise");
  if (initialPaidPaise + laterPaymentsPaise > totalPaise) {
    throw new DomainError(
      "NOTEBOOK_PAID_OVER_TOTAL",
      (initialPaidPaise + laterPaymentsPaise).toString(),
    );
  }
}

/** A new payment: > 0 and never more than what is still to pay. Throws `NOTEBOOK_OVERPAYMENT`. */
export function checkPayment(amountPaise: bigint, state: NoteState): void {
  if (amountPaise <= 0n) throw new DomainError("VALIDATION_FAILED", "amountPaise");
  if (amountPaise > state.remainingPaise) {
    throw new DomainError("NOTEBOOK_OVERPAYMENT", state.remainingPaise.toString());
  }
}

export type NotebookFilter = "pending" | "settled" | "all";

export interface NotebookTotals {
  totalPaise: bigint;
  paidPaise: bigint;
  remainingPaise: bigint;
}

export function notebookTotals(states: readonly NoteState[]): NotebookTotals {
  const t: NotebookTotals = { totalPaise: 0n, paidPaise: 0n, remainingPaise: 0n };
  for (const s of states) {
    t.totalPaise += s.totalPaise;
    t.paidPaise += s.paidPaise;
    t.remainingPaise += s.remainingPaise;
  }
  return t;
}

export function matchesFilter(s: NoteState, f: NotebookFilter): boolean {
  return f === "all" || (f === "settled" ? s.settled : !s.settled);
}

/** Largest still-to-pay first; then by name (stable order). */
export function byRemainingDesc<T extends { state: NoteState; note: Pick<DueNote, "name"> }>(
  a: T,
  b: T,
): number {
  if (a.state.remainingPaise !== b.state.remainingPaise) {
    return a.state.remainingPaise > b.state.remainingPaise ? -1 : 1;
  }
  return a.note.name.localeCompare(b.note.name);
}
