/**
 * Due Notebook through sync (requirement_v2 §12.9, DECISIONS D58), real route handlers +
 * in-memory Mongo:
 *  - Test 6: two phones offline each add a payment to the same row → after sync both are kept,
 *    on the server and on both phones;
 *  - the server keeps the memo outside the books: ledger lines, stock moves, vouchers, parties and
 *    account balances are exactly as before;
 *  - two phones that together pay more than the due: the second is refused on the server
 *    (NOTEBOOK_OVERPAYMENT), and discarding it puts the phone back in line;
 *  - edits merge field by field; a delete reaches every phone; the total can't go below what is
 *    paid on the server; viewers are refused; backups carry the notebook; audit on the server.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authedCall } from "@/client/auth/session";
import { db } from "@/client/db/dexie";
import { getSession } from "@/client/db/meta";
import { dueNotebook } from "@/client/queries/notebook";
import { saveBillWithInitialPayment, upsertMaster } from "@/client/repo";
import {
  addDueNotePayment,
  createDueNote,
  deleteDueNote,
  editDueNote,
} from "@/client/repo/notebook";
import { discardOp } from "@/client/sync/resolve";
import { todayIST } from "@/domain/dates";
import type { DueNote } from "@/domain/dueNotebook";
import type { PushOp, PushResponse } from "@/domain/schemas";
import { makeBackup } from "@/server/admin";
import { applyOp } from "@/server/apply/applyOp";
import { createBusinessWithOwner } from "@/server/business";
import { closeMongo, cols, getDb, type UserDoc } from "@/server/db";
import { createGodown } from "@/server/godownService";
import { createUser } from "@/server/users";
import { TestDevice, serverBalances, useTestServer } from "../helpers/server";
import { purchaseDraft } from "../helpers/local";

const RS = 100n;
const QTL = 100_000n;
const TODAY = todayIST();
const OWNER = { phone: "9830000081", password: "owner-pass-81" };
const VIEW = { phone: "9830000082", password: "viewer-pass-82" };

let owner: UserDoc;
let GA: string;
const d1 = new TestDevice("nb-d1");
const d2 = new TestDevice("nb-d2");
const dv = new TestDevice("nb-viewer");

async function serverBooks(): Promise<string> {
  const k = cols(await getDb());
  const ids = async (c: { find(f: object): { toArray(): Promise<Array<{ _id: string }>> } }) =>
    (await c.find({ godownId: GA }).toArray()).map((x) => x._id).sort();
  return JSON.stringify({
    balances: [...(await serverBalances(GA))].map(([a, v]) => [a, v.toString()]).sort(),
    lines: await ids(k.ledgerLines as never),
    moves: await ids(k.stockMoves as never),
    vouchers: await ids(k.vouchers as never),
    parties: await ids(k.parties as never),
  });
}

async function remainingOn(dev: TestDevice, noteId: string): Promise<bigint | undefined> {
  dev.use();
  return (await dueNotebook(GA)).rows.find((r) => r.note._id === noteId)?.state.remainingPaise;
}

async function newNote(total: bigint, paid: bigint, name = "রহিম শেখ"): Promise<DueNote> {
  d1.use();
  const n = await createDueNote(GA, { name, totalPaise: total, initialPaidPaise: paid });
  await d1.sync();
  await d2.sync();
  return n;
}

beforeAll(async () => {
  useTestServer("notebook");
  const mdb = await getDb();
  owner = (
    await createBusinessWithOwner(mdb, {
      ownerName: "Owner",
      mobile: OWNER.phone,
      password: OWNER.password,
      businessName: "Notebook Business",
    })
  ).owner;
  GA = (await createGodown(mdb, owner, { name: "Rampur", code: "RP" }))._id;
  await createUser(mdb, {
    businessId: owner.businessId,
    name: "Viewer",
    ...VIEW,
    godownAccess: [{ godownId: GA, role: "viewer" }],
  });
  for (const dev of [d1, d2]) {
    await dev.reset();
    await dev.login(OWNER.phone, OWNER.password);
    await dev.sync();
  }
  // Real books on the server first.
  d1.use();
  const farmer = (await upsertMaster(GA, "party", { name: "Ramesh", roles: ["FARMER"] }))._id;
  const swarna = (await db()
    .varieties.where("godownId")
    .equals(GA)
    .filter((v) => v.systemKey === "SWARNA")
    .first())!._id;
  await saveBillWithInitialPayment(GA, purchaseDraft(farmer, swarna, 5n * QTL, 200_000n), {
    amountPaise: (2_000n * RS).toString(),
    paymentDate: TODAY,
    mode: "CASH",
  });
  await d1.sync();
  await d2.sync();
  await dv.reset();
  await dv.login(VIEW.phone, VIEW.password);
  await dv.sync();
});

afterAll(async () => {
  await closeMongo();
});

describe("Due Notebook sync", () => {
  it("Test 6: two phones offline each add a payment → both kept after sync; books untouched", async () => {
    const before = await serverBooks();
    const note = await newNote(25_000n * RS, 5_000n * RS);

    d1.use();
    d1.offline = true;
    await addDueNotePayment(GA, note._id, { amountPaise: 3_000n * RS, date: TODAY });
    d2.use();
    d2.offline = true;
    await addDueNotePayment(GA, note._id, { amountPaise: 4_000n * RS, date: TODAY });
    d1.offline = false;
    d2.offline = false;

    await d1.sync();
    await d2.sync();
    await d1.sync();
    for (const dev of [d1, d2]) {
      dev.use();
      expect(await db().outbox.count(), dev.name).toBe(0);
      const row = (await dueNotebook(GA)).rows.find((r) => r.note._id === note._id)!;
      expect(row.payments.map((p) => p.amountPaise).sort(), dev.name).toEqual(
        [(3_000n * RS).toString(), (4_000n * RS).toString()].sort(),
      );
      expect(row.state.remainingPaise, dev.name).toBe(13_000n * RS);
    }
    const k = cols(await getDb());
    expect(await k.dueNotePayments.countDocuments({ noteId: note._id })).toBe(2);
    // The memo is not in the books on the server either.
    expect(await serverBooks()).toBe(before);
    expect(await k.ledgerLines.countDocuments({ voucherId: note._id })).toBe(0);
    // Audited on the server.
    expect(
      await k.audit.countDocuments({ entity: "dueNotePayment", godownId: GA, action: "create" }),
    ).toBe(2);
  });

  it("two phones that together pay more than the due: the second is refused; discard lines up", async () => {
    const note = await newNote(10_000n * RS, 0n, "Karim");
    d1.use();
    await addDueNotePayment(GA, note._id, { amountPaise: 6_000n * RS, date: TODAY });
    d2.use();
    await addDueNotePayment(GA, note._id, { amountPaise: 7_000n * RS, date: TODAY });
    await d1.sync();
    await d2.sync();
    d2.use();
    const [op] = await db().outbox.toArray();
    expect(op).toMatchObject({
      entity: "dueNotePayment",
      status: "error",
      lastError: "NOTEBOOK_OVERPAYMENT",
    });
    // Until discarded the phone shows the truth it has (paid more than due), never hides it.
    expect(await remainingOn(d2, note._id)).toBe(-3_000n * RS);
    await discardOp(op!.seq!);
    await d2.sync();
    expect(await db().outbox.count()).toBe(0);
    expect(await remainingOn(d2, note._id)).toBe(4_000n * RS);
    expect(await cols(await getDb()).dueNotePayments.countDocuments({ noteId: note._id })).toBe(1);
  });

  it("two payments reaching the server at the same moment can't both pass the check", async () => {
    const note = await newNote(10_000n * RS, 0n, "Race");
    const mdb = await getDb();
    const now = new Date().toISOString();
    const op = (n: number, amount: bigint): PushOp => {
      const id = `019a0000-0000-7000-8000-00000000c0${n}0`;
      return {
        opId: `019a0000-0000-7000-8000-00000000c0${n}1`,
        godownId: GA,
        entity: "dueNotePayment",
        entityId: id,
        op: "upsert",
        baseRev: 0,
        createdAt: now,
        payload: {
          _id: id,
          businessId: owner.businessId,
          godownId: GA,
          noteId: note._id,
          amountPaise: amount.toString(),
          date: TODAY,
          rev: 1,
          createdAt: now,
          createdBy: owner._id,
          updatedAt: now,
          updatedBy: owner._id,
        },
      };
    };
    const ctx = { db: mdb, user: owner, deviceId: "race" };
    const results = await Promise.all([
      applyOp(ctx, op(1, 7_000n * RS)),
      applyOp(ctx, op(2, 6_000n * RS)),
    ]);
    expect(results.map((r) => r.result).sort()).toEqual(["applied", "rejected"]);
    expect(results.find((r) => r.result === "rejected")!.reason).toBe("NOTEBOOK_OVERPAYMENT");
    expect(await cols(mdb).dueNotePayments.countDocuments({ noteId: note._id })).toBe(1);
    // The server-only marker never reaches a phone.
    await d2.sync();
    d2.use();
    expect(await db().dueNotes.get(note._id)).not.toHaveProperty("_m");
  });

  it("edits merge field by field; the total can't go below what the server has paid", async () => {
    const note = await newNote(5_000n * RS, 1_000n * RS, "Jodu");
    d1.use();
    await editDueNote(GA, note._id, {
      name: "Jodu Mia",
      totalPaise: 5_000n * RS,
      initialPaidPaise: 1_000n * RS,
    });
    d2.use();
    await editDueNote(GA, note._id, {
      name: "Jodu",
      totalPaise: 6_000n * RS,
      initialPaidPaise: 1_000n * RS,
    });
    await d1.sync();
    await d2.sync();
    await d1.sync();
    for (const dev of [d1, d2]) {
      dev.use();
      expect(await db().dueNotes.get(note._id), dev.name).toMatchObject({
        name: "Jodu Mia",
        totalPaise: (6_000n * RS).toString(),
        rev: 3,
      });
    }

    // d2 (not yet aware) lowers the total under a payment d1 already synced: refused.
    d1.use();
    await addDueNotePayment(GA, note._id, { amountPaise: 4_000n * RS, date: TODAY });
    await d1.sync();
    d2.use();
    await editDueNote(GA, note._id, {
      name: "Jodu Mia",
      totalPaise: 2_000n * RS,
      initialPaidPaise: 1_000n * RS,
    });
    await d2.sync();
    const [op] = await db().outbox.toArray();
    expect(op).toMatchObject({ status: "error", lastError: "NOTEBOOK_PAID_OVER_TOTAL" });
    await discardOp(op!.seq!);
    expect((await db().dueNotes.get(note._id))!.totalPaise).toBe((6_000n * RS).toString());
  });

  it("a delete reaches every phone and stays deleted", async () => {
    const note = await newNote(1_000n * RS, 0n, "Delete me");
    d1.use();
    await deleteDueNote(GA, note._id);
    await d1.sync();
    await d2.sync();
    d2.use();
    expect((await dueNotebook(GA)).rows.some((r) => r.note._id === note._id)).toBe(false);
    expect((await db().dueNotes.get(note._id))!.status).toBe("deleted");
    expect(
      await cols(await getDb()).audit.countDocuments({ entityId: note._id, action: "delete" }),
    ).toBe(1);
  });

  it("refuses a viewer; the backup carries the notebook", async () => {
    d1.use();
    const n = (await db().dueNotes.toArray()).find((x) => x.status === "active")!;
    dv.use();
    const payload = {
      _id: "019a0000-0000-7000-8000-0000000000b1",
      businessId: owner.businessId,
      godownId: GA,
      noteId: n._id,
      amountPaise: "100",
      date: TODAY,
      rev: 1,
      createdAt: new Date().toISOString(),
      createdBy: "x",
      updatedAt: new Date().toISOString(),
      updatedBy: "x",
    };
    const res = await authedCall<PushResponse>("/api/sync/push", {
      body: {
        deviceId: (await getSession())!.deviceId,
        ops: [
          {
            opId: "019a0000-0000-7000-8000-0000000000b2",
            godownId: GA,
            entity: "dueNotePayment",
            entityId: payload._id,
            op: "upsert",
            baseRev: 0,
            payload,
            createdAt: new Date().toISOString(),
          },
        ],
      },
    });
    expect(res.results[0]).toMatchObject({ result: "rejected", reason: "FORBIDDEN" });

    const backup = await makeBackup(await getDb(), owner);
    expect(backup.collections.dueNotes.length).toBeGreaterThan(0);
    expect(backup.collections.dueNotePayments.length).toBeGreaterThan(0);
  });
});
