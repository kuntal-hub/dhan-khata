/**
 * Sync-screen actions (spec §12.5 / §12.9): retry a failed op, resolve a voucher conflict
 * ("Keep server" / "Apply mine as new revision"), and export unsynced data as JSON.
 */
import { applyDocDerived } from "@/domain/v2/derive";
import {
  isMasterEntity,
  type Doc,
  type LedgerLine,
  type Reminder,
  type ServerVersion,
  type StockMove,
} from "@/domain/schemas";
import type { DueNote, DueNotePayment } from "@/domain/dueNotebook";
import { db, writeTables, type OutboxRow } from "../db/dexie";
import { godownSettingsKey, setMeta } from "../db/meta";
import { RepoError, auditLocal, enqueueOp, writeContext } from "../repo/context";
import { dexieDerivedStore, replaceDerivedRows } from "../repo/derivedStore";
import { masterTable } from "../repo/masters";
import { emitLocalWrite } from "../repo/notify";

export interface ConflictPayload {
  doc: Doc;
  lines: LedgerLine[];
  moves: StockMove[];
  rev?: number;
}

export function conflictOf(op: OutboxRow): ConflictPayload | null {
  const c = op.conflict as ConflictPayload | undefined;
  return c && c.doc ? c : null;
}

/** Put a failed op back in the queue (e.g. after the owner restored access). */
export async function retryOp(seq: number): Promise<void> {
  await db().outbox.update(seq, { status: "pending", lastError: undefined });
  emitLocalWrite();
}

/** Keep the server's version: drop this device's ops for the entity, adopt server doc + lines. */
export async function keepServer(seq: number): Promise<void> {
  const d = db();
  await d.transaction("rw", writeTables(d), async () => {
    const op = await d.outbox.get(seq);
    const c = op && conflictOf(op);
    if (!op || !c) throw new RepoError("NOT_FOUND");
    const ctx = await writeContext(c.doc.godownId);
    const ops = await d.outbox.where("entityId").equals(op.entityId).primaryKeys();
    await d.outbox.bulkDelete(ops);
    const before = await dexieDerivedStore.readDerived(c.doc._id);
    await d.vouchers.put(c.doc);
    await replaceDerivedRows(before, { lines: c.lines, moves: c.moves });
    await auditLocal(ctx, {
      entity: "voucher",
      entityId: c.doc._id,
      action: "resolve",
      rev: c.doc.rev,
      reason: "keep-server",
    });
  });
  emitLocalWrite();
}

/** Re-apply this device's version on top of the server's as a NEW revision (never a void). */
export async function applyMineAsNewRevision(seq: number): Promise<Doc> {
  const d = db();
  const out = await d.transaction("rw", writeTables(d), async () => {
    const op = await d.outbox.get(seq);
    const c = op && conflictOf(op);
    if (!op || !c) throw new RepoError("NOT_FOUND");
    if (c.doc.status === "void") throw new RepoError("VOUCHER_VOID");
    const mine = await d.vouchers.get(op.entityId);
    if (!mine) throw new RepoError("NOT_FOUND");
    const ctx = await writeContext(mine.godownId);
    const next = {
      ...mine,
      rev: c.doc.rev + 1,
      updatedAt: ctx.nowIso,
      updatedBy: ctx.userId,
      ...(c.doc.serverSeq !== undefined ? { serverSeq: c.doc.serverSeq } : {}),
    } as Doc;
    const ops = await d.outbox.where("entityId").equals(op.entityId).primaryKeys();
    await d.outbox.bulkDelete(ops);
    await d.vouchers.put(next);
    await applyDocDerived(dexieDerivedStore, next, mine);
    await enqueueOp(ctx, {
      entity: "voucher",
      entityId: next._id,
      op: "upsert",
      baseRev: c.doc.rev,
      payload: next,
    });
    await auditLocal(ctx, {
      entity: "voucher",
      entityId: next._id,
      action: "resolve",
      rev: next.rev,
      reason: "apply-mine",
    });
    return next;
  });
  emitLocalWrite();
  return out;
}

/**
 * Discard a FAILED op (rejected by the server). Only offered by the UI after the user has
 * exported unsynced data and confirmed. When the rejection carried the server's current copy
 * (it does for any Gola the user can read) and no other op of the entity is waiting, the device
 * takes that copy: the server's version, or the record removed if the server has none. Without
 * this the device would keep a version the server never accepted: a pull skipped the entity
 * while the op was pending (e.g. both of the user's phones closed the same day, D57).
 */
export async function discardOp(seq: number): Promise<void> {
  const d = db();
  await d.transaction("rw", writeTables(d), async () => {
    const op = await d.outbox.get(seq);
    if (!op) return;
    if (op.status !== "error") throw new RepoError("FORBIDDEN", "only failed ops");
    await d.outbox.delete(seq);
    if ((await d.outbox.where("entityId").equals(op.entityId).count()) > 0) return;
    await adoptServerCopy(op);
  });
  emitLocalWrite();
}

type AdvanceFields = { type?: string; advanceAdjustment?: unknown; advanceSettlements?: unknown };

/** A failed purchase op the server refused because the party's advance was already used (D59). */
export function isAdvanceRejection(op: OutboxRow): boolean {
  const p = op.payload as AdvanceFields | undefined;
  return (
    op.status === "error" &&
    op.entity === "voucher" &&
    op.lastError === "ADVANCE_EXCEEDED" &&
    p?.type === "PURCHASE" &&
    (!!p.advanceAdjustment || !!p.advanceSettlements)
  );
}

/**
 * The user's choice for a purchase refused with ADVANCE_EXCEEDED (another phone used the same
 * advance first, D59 / D61): keep the purchase but settle NO more advance on it than the server
 * already holds, then send it again. Every queued op of the purchase and the device copy get the
 * server's advance fields back (none for a purchase the server never had); nothing posts
 * differently (a settlement never posts), so only the bill's paid / due changes. Never done
 * automatically.
 */
export async function dropAdvanceDeduction(seq: number): Promise<void> {
  const d = db();
  await d.transaction("rw", writeTables(d), async () => {
    const op = await d.outbox.get(seq);
    if (!op || !isAdvanceRejection(op))
      throw new RepoError("FORBIDDEN", "not an advance rejection");
    const server = (op.server as ServerVersion | undefined)?.doc as AdvanceFields | undefined;
    const kept = server?.type === "PURCHASE" ? server : {};
    const strip = <T>(x: T): T => {
      if (!x || typeof x !== "object") return x;
      const { advanceAdjustment: _a, advanceSettlements: _s, ...rest } = x as T & AdvanceFields;
      return {
        ...rest,
        ...(kept.advanceAdjustment ? { advanceAdjustment: kept.advanceAdjustment } : {}),
        ...(kept.advanceSettlements ? { advanceSettlements: kept.advanceSettlements } : {}),
      } as T;
    };
    for (const o of await d.outbox.where("entityId").equals(op.entityId).toArray()) {
      await d.outbox.update(o.seq!, {
        payload: strip(o.payload),
        ...(o.status === "error" ? { status: "pending" as const, lastError: undefined } : {}),
      });
    }
    const mine = await d.vouchers.get(op.entityId);
    if (mine && mine.type === "PURCHASE" && (mine.advanceAdjustment || mine.advanceSettlements)) {
      const next = strip(mine);
      await d.vouchers.put(next);
      await applyDocDerived(dexieDerivedStore, next, mine);
      const ctx = await writeContext(mine.godownId);
      await auditLocal(ctx, {
        entity: "voucher",
        entityId: mine._id,
        action: "resolve",
        rev: mine.rev,
        reason: "drop-advance",
      });
    }
  });
  emitLocalWrite();
}

async function adoptServerCopy(op: OutboxRow): Promise<void> {
  const server = op.server as ServerVersion | undefined;
  if (!server) return;
  const d = db();
  const doc = server.doc as { _id: string } | null;
  if (op.entity === "voucher") {
    const before = await dexieDerivedStore.readDerived(op.entityId);
    if (doc) {
      await d.vouchers.put(doc as Doc);
      await replaceDerivedRows(before, { lines: server.lines ?? [], moves: server.moves ?? [] });
    } else {
      await replaceDerivedRows(before, { lines: [], moves: [] });
      await d.vouchers.delete(op.entityId);
    }
    return;
  }
  if (op.entity === "reminder") {
    if (doc) await d.reminders.put(doc as Reminder);
    else await d.reminders.delete(op.entityId);
    return;
  }
  // Due Notebook (D58): e.g. a payment the server refused (more than still to pay there).
  if (op.entity === "dueNote") {
    if (doc) await d.dueNotes.put(doc as DueNote);
    else await d.dueNotes.delete(op.entityId);
    return;
  }
  if (op.entity === "dueNotePayment") {
    if (doc) await d.dueNotePayments.put(doc as DueNotePayment);
    else await d.dueNotePayments.delete(op.entityId);
    return;
  }
  if (op.entity === "godownSettings") {
    if (doc) await setMeta(godownSettingsKey(op.entityId), doc);
    return;
  }
  // A master the server has never seen stays: other local records may point at it.
  if (doc && isMasterEntity(op.entity)) {
    await (masterTable(op.entity, d) as unknown as { put(v: unknown): Promise<unknown> }).put(doc);
  }
}

/** JSON of every outbox op plus the current local copy of each affected document. */
export async function exportUnsynced(): Promise<string> {
  const d = db();
  const ops = await d.outbox.orderBy("seq").toArray();
  const docs: Record<string, unknown> = {};
  for (const op of ops) {
    if (op.entity === "voucher") docs[op.entityId] = await d.vouchers.get(op.entityId);
    else docs[op.entityId] = op.payload;
  }
  return JSON.stringify(
    { kind: "dhan-gola-unsynced", exportedAt: new Date().toISOString(), ops, docs },
    null,
    2,
  );
}
