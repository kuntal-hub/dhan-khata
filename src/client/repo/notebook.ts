/**
 * Due Notebook writes (DECISIONS D58): a memo of old dues, OUTSIDE the books. Each write is one
 * Dexie transaction over the notebook tables + outbox + local audit, and nothing else: no ledger
 * lines, stock moves, daily aggregates, vouchers or parties are read or written here. This module
 * must never import the posting / payment / stock code (`repo/docs`, `repo/payments`,
 * `domain/v2/*`): `tests/unit/notebook-isolation.test.ts` checks its whole import graph.
 *
 * Rows sync with a field-level merge (only the fields this device changed are sent); payments are
 * separate insert-only records, so payments added offline on two phones both survive.
 */
import { v7 as uuidv7 } from "uuid";
import { DomainError } from "@/domain/errors";
import { can } from "@/domain/rbac";
import {
  DueNotePaymentSchema,
  DueNoteSchema,
  checkNoteAmounts,
  checkPayment,
  noteState,
  paymentsSum,
  type DueNote,
  type DueNoteField,
  type DueNotePayment,
} from "@/domain/dueNotebook";
import { db, writeTables } from "../db/dexie";
import {
  RepoError,
  auditLocal,
  enqueueOp,
  validationError,
  writeContext,
  type WriteCtx,
} from "./context";
import { emitLocalWrite } from "./notify";

export interface DueNoteInput {
  name: string;
  totalPaise: bigint;
  /** Paid till today when the row is written down (create) / the row's opening paid (edit). */
  initialPaidPaise: bigint;
}

async function notebookContext(godownId: string): Promise<WriteCtx> {
  const ctx = await writeContext(godownId);
  if (!can(ctx.session.user, godownId, "notebook.write")) throw new RepoError("FORBIDDEN");
  return ctx;
}

function asRepoError(e: unknown): never {
  if (e instanceof DomainError && !(e instanceof RepoError)) throw new RepoError(e.code, e.detail);
  throw e;
}

async function run<T>(godownId: string, fn: (ctx: WriteCtx) => Promise<T>): Promise<T> {
  const d = db();
  const out = await d
    .transaction("rw", writeTables(d), async () => fn(await notebookContext(godownId)))
    .catch(asRepoError);
  emitLocalWrite();
  return out;
}

async function activeNote(godownId: string, id: string): Promise<DueNote> {
  const note = await db().dueNotes.get(id);
  if (!note || note.godownId !== godownId || note.status !== "active") {
    throw new RepoError("NOT_FOUND");
  }
  return note;
}

async function paymentsOf(noteId: string): Promise<DueNotePayment[]> {
  return db().dueNotePayments.where("noteId").equals(noteId).toArray();
}

export async function createDueNote(godownId: string, input: DueNoteInput): Promise<DueNote> {
  return run(godownId, async (ctx) => {
    checkNoteAmounts(input.totalPaise, input.initialPaidPaise);
    const parsed = DueNoteSchema.safeParse({
      _id: uuidv7(),
      businessId: ctx.businessId,
      godownId,
      name: input.name.trim(),
      totalPaise: input.totalPaise.toString(),
      initialPaidPaise: input.initialPaidPaise.toString(),
      status: "active",
      rev: 1,
      createdAt: ctx.nowIso,
      createdBy: ctx.userId,
      deviceId: ctx.deviceId,
      updatedAt: ctx.nowIso,
      updatedBy: ctx.userId,
    } satisfies DueNote);
    if (!parsed.success) throw validationError(parsed.error);
    const note = parsed.data;
    await db().dueNotes.add(note);
    await enqueueOp(ctx, {
      entity: "dueNote",
      entityId: note._id,
      op: "upsert",
      baseRev: 0,
      payload: note,
    });
    await auditLocal(ctx, { entity: "dueNote", entityId: note._id, action: "create", rev: 1 });
    return note;
  });
}

async function changeNote(
  ctx: WriteCtx,
  existing: DueNote,
  changes: Partial<Pick<DueNote, DueNoteField>>,
  action: "edit" | "delete",
): Promise<DueNote> {
  const fields = (Object.keys(changes) as DueNoteField[]).filter((f) => changes[f] !== existing[f]);
  if (fields.length === 0) return existing;
  const parsed = DueNoteSchema.safeParse({
    ...existing,
    ...changes,
    rev: existing.rev + 1,
    updatedAt: ctx.nowIso,
    updatedBy: ctx.userId,
  });
  if (!parsed.success) throw validationError(parsed.error);
  const next = parsed.data;
  await db().dueNotes.put(next);
  await enqueueOp(ctx, {
    entity: "dueNote",
    entityId: next._id,
    op: "upsert",
    baseRev: existing.rev,
    payload: next,
    fields,
  });
  await auditLocal(ctx, {
    entity: "dueNote",
    entityId: next._id,
    action,
    rev: next.rev,
    detail: fields.join(","),
  });
  return next;
}

/** Edit a row. The total can't go below what is already paid (initial + later payments). */
export async function editDueNote(
  godownId: string,
  id: string,
  input: DueNoteInput,
): Promise<DueNote> {
  return run(godownId, async (ctx) => {
    const existing = await activeNote(godownId, id);
    checkNoteAmounts(
      input.totalPaise,
      input.initialPaidPaise,
      paymentsSum(id, await paymentsOf(id)),
    );
    return changeNote(
      ctx,
      existing,
      {
        name: input.name.trim(),
        totalPaise: input.totalPaise.toString(),
        initialPaidPaise: input.initialPaidPaise.toString(),
      },
      "edit",
    );
  });
}

/** Delete a row (kept as a "deleted" record so every phone hides it after sync). */
export async function deleteDueNote(godownId: string, id: string): Promise<DueNote> {
  return run(godownId, async (ctx) =>
    changeNote(ctx, await activeNote(godownId, id), { status: "deleted" }, "delete"),
  );
}

/** Add one payment (a separate record). Never more than what is still to pay. */
export async function addDueNotePayment(
  godownId: string,
  noteId: string,
  input: { amountPaise: bigint; date: string },
): Promise<DueNotePayment> {
  return run(godownId, async (ctx) => {
    const note = await activeNote(godownId, noteId);
    checkPayment(input.amountPaise, noteState(note, await paymentsOf(noteId)));
    if (input.date > ctx.today) throw new RepoError("FUTURE_DATE", input.date);
    const parsed = DueNotePaymentSchema.safeParse({
      _id: uuidv7(),
      businessId: ctx.businessId,
      godownId,
      noteId,
      amountPaise: input.amountPaise.toString(),
      date: input.date,
      rev: 1,
      createdAt: ctx.nowIso,
      createdBy: ctx.userId,
      deviceId: ctx.deviceId,
      updatedAt: ctx.nowIso,
      updatedBy: ctx.userId,
    } satisfies DueNotePayment);
    if (!parsed.success) throw validationError(parsed.error);
    const p = parsed.data;
    await db().dueNotePayments.add(p);
    await enqueueOp(ctx, {
      entity: "dueNotePayment",
      entityId: p._id,
      op: "upsert",
      baseRev: 0,
      payload: p,
    });
    await auditLocal(ctx, {
      entity: "dueNotePayment",
      entityId: p._id,
      action: "create",
      rev: 1,
      detail: `${noteId}:${p.amountPaise}`,
    });
    return p;
  });
}
