/**
 * Server side of the Due Notebook memo (DECISIONS D58). `applyOp` has already checked the op's
 * business, Gola, role, immutable Gola and schema; this module applies the record and NOTHING
 * else: no ledger lines, no stock moves, no day lock, no voucher, no party. It must never import
 * posting / payment / stock code (`tests/unit/notebook-isolation.test.ts`).
 *
 *  - `dueNote`: create, or a FIELD-LEVEL merge of the fields the device changed (two phones that
 *    edit different fields both keep their change; the same field: the last one to arrive wins).
 *    After the merge the total must still cover what is paid (`NOTEBOOK_PAID_OVER_TOTAL`).
 *  - `dueNotePayment`: insert-only (each payment is its own record, so offline payments from two
 *    phones are both kept); never more than what is still to pay on the server
 *    (`NOTEBOOK_OVERPAYMENT`).
 * Every write: changelog (pull feed) + appliedOps (idempotency) + audit.
 */
import type { ClientSession, Db } from "mongodb";
import { todayIST } from "@/domain/dates";
import { DomainError, type DomainErrorCode } from "@/domain/errors";
import { can } from "@/domain/rbac";
import {
  DUE_NOTE_FIELDS,
  DueNoteSchema,
  checkNoteAmounts,
  checkPayment,
  noteState,
  paymentsSum,
  type DueNote,
  type DueNotePayment,
} from "@/domain/dueNotebook";
import type { PushOp, PushOpResult } from "@/domain/schemas";
import { audit, logChanges } from "../changelog";
import { publicDoc } from "../convert";
import { cols, type UserDoc } from "../db";

export interface NotebookApplyContext {
  db: Db;
  user: UserDoc;
  deviceId: string;
  today?: string;
}

function reject(code: DomainErrorCode, detail?: string): never {
  throw new DomainError(code, detail);
}

async function laterPaid(db: Db, noteId: string, session: ClientSession): Promise<bigint> {
  const pays = (await cols(db)
    .dueNotePayments.find({ noteId }, { session })
    .toArray()) as DueNotePayment[];
  return paymentsSum(noteId, pays);
}

/** Apply one notebook op inside the caller's transaction. Throws `DomainError` to reject. */
export async function applyNotebookOp(
  ctx: NotebookApplyContext,
  op: PushOp,
  session: ClientSession,
  incoming: DueNote | DueNotePayment,
  current: (DueNote | DueNotePayment) | null,
): Promise<PushOpResult> {
  const { db, user } = ctx;
  const g = op.godownId;
  if (op.op !== "upsert") reject("VALIDATION_FAILED", "op");
  if (!can(user, g, "notebook.write")) reject("FORBIDDEN", op.entity);

  let stored: DueNote | DueNotePayment;
  let action: "create" | "edit" | "delete";
  if (op.entity === "dueNote") {
    const r = await mergeNote(db, op, session, incoming as DueNote, current as DueNote | null);
    stored = r.doc;
    action = r.action;
  } else {
    stored = await insertPayment(ctx, op, session, incoming as DueNotePayment, current);
    action = "create";
  }

  const k = cols(db);
  const { serverSeq: _drop, ...clean } = stored;
  const [serverSeq] = await logChanges(db, session, [
    { godownId: g, entity: op.entity, entityId: stored._id, rev: stored.rev },
  ]);
  const doc = { ...clean, serverSeq: serverSeq! };
  const coll = op.entity === "dueNote" ? k.dueNotes : k.dueNotePayments;
  await (coll as typeof k.dueNotes).replaceOne({ _id: stored._id }, doc as DueNote, {
    upsert: true,
    session,
  });
  const result: PushOpResult = {
    opId: op.opId,
    result: "applied",
    serverSeq: serverSeq!,
    rev: stored.rev,
  };
  await k.appliedOps.insertOne(
    {
      _id: op.opId,
      deviceId: ctx.deviceId,
      userId: user._id,
      businessId: user.businessId,
      appliedAt: new Date(),
      result,
    },
    { session },
  );
  await audit(db, session, {
    userId: user._id,
    deviceId: ctx.deviceId,
    godownId: g,
    entity: op.entity,
    entityId: stored._id,
    action,
    opId: op.opId,
    rev: stored.rev,
    ...(op.entity === "dueNotePayment"
      ? { detail: `${(stored as DueNotePayment).noteId}:${(stored as DueNotePayment).amountPaise}` }
      : op.fields?.length
        ? { detail: op.fields.join(",") }
        : {}),
  });
  return { ...result, doc: publicDoc(doc) };
}

async function mergeNote(
  db: Db,
  op: PushOp,
  session: ClientSession,
  incoming: DueNote,
  current: DueNote | null,
): Promise<{ doc: DueNote; action: "create" | "edit" | "delete" }> {
  if (!current) {
    if (op.baseRev !== 0) reject("NOT_FOUND");
    if (incoming.rev !== 1) reject("VALIDATION_FAILED", "rev");
    if (incoming.status !== "active") reject("VALIDATION_FAILED", "status");
    checkNoteAmounts(BigInt(incoming.totalPaise), BigInt(incoming.initialPaidPaise));
    return { doc: incoming, action: "create" };
  }
  if (incoming.createdAt !== current.createdAt || incoming.createdBy !== current.createdBy) {
    reject("VALIDATION_FAILED", "immutable");
  }
  const cur = publicDoc(current) as DueNote & Record<string, unknown>;
  const { serverSeq: _seq, ...base } = cur;
  // The device names the fields it changed; without that only a same-revision edit may be
  // diffed (a stale copy would otherwise put back another phone's newer values).
  const fields = (op.fields ?? (op.baseRev === current.rev ? [...DUE_NOTE_FIELDS] : [])).filter(
    (f): f is (typeof DUE_NOTE_FIELDS)[number] =>
      (DUE_NOTE_FIELDS as readonly string[]).includes(f),
  );
  const next: Record<string, unknown> = {
    ...base,
    rev: current.rev + 1,
    updatedAt: incoming.updatedAt,
    updatedBy: incoming.updatedBy,
  };
  // A deleted row stays deleted (a late edit from another phone can't bring it back).
  for (const f of fields) {
    if (f === "status" && current.status === "deleted") continue;
    next[f] = incoming[f];
  }
  const parsed = DueNoteSchema.safeParse(next);
  if (!parsed.success) reject("VALIDATION_FAILED", parsed.error.issues[0]?.path.join("."));
  const doc = parsed.data;
  if (doc.status === "active") {
    checkNoteAmounts(
      BigInt(doc.totalPaise),
      BigInt(doc.initialPaidPaise),
      await laterPaid(db, doc._id, session),
    );
  }
  return {
    doc,
    action: doc.status === "deleted" && current.status === "active" ? "delete" : "edit",
  };
}

async function insertPayment(
  ctx: NotebookApplyContext,
  op: PushOp,
  session: ClientSession,
  incoming: DueNotePayment,
  current: unknown,
): Promise<DueNotePayment> {
  // Payments are never edited: a correction is a new row edit (initial paid) or a new payment.
  if (current) reject("VALIDATION_FAILED", "immutable");
  if (op.baseRev !== 0 || incoming.rev !== 1) reject("VALIDATION_FAILED", "rev");
  if (incoming.date > (ctx.today ?? todayIST())) reject("FUTURE_DATE", incoming.date);
  const k = cols(ctx.db);
  const note = (await k.dueNotes.findOne({ _id: incoming.noteId }, { session })) as DueNote | null;
  if (!note || note.godownId !== op.godownId) reject("NOT_FOUND", `dueNote:${incoming.noteId}`);
  const pays = (await k.dueNotePayments
    .find({ noteId: incoming.noteId }, { session })
    .toArray()) as DueNotePayment[];
  checkPayment(BigInt(incoming.amountPaise), noteState(note, pays));
  // Two payments (or a payment and a row edit) for the same row arriving at once run in separate
  // transactions. Today they already conflict on the shared serverSeq counter (`logChanges`), so
  // the retry re-checks against the other one's result. Writing the row too (a server-only field,
  // never sent: `publicDoc` drops `_m`) keeps that true even if the counter ever changes.
  await k.dueNotes.updateOne(
    { _id: note._id },
    { $set: { "_m.lastPaymentOpId": op.opId } } as never,
    { session },
  );
  return incoming;
}
