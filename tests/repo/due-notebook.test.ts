/**
 * পুরনো বাকির খাতা / Due Notebook (requirement_v2 §12.9, DECISIONS D58) on one device:
 *  1. snapshot every number of the books (dashboard overview, daily rows, cashbook, party dues,
 *     account balances, stock moves, raw ledger / stock / aggregate / voucher / party tables);
 *  2. "রহিম শেখ" total ₹25,000, paid ₹5,000 → remaining ₹20,000;
 *  3. + ₹7,000 → ₹13,000; + ₹14,000 refused; + ₹13,000 → ₹0 and Settled;
 *  4. total → ₹20,000 refused (₹25,000 already paid);
 *  5. the snapshot is unchanged (also after delete): the memo never touches the books.
 * Plus: filter chips, search, sort, delete, roles, the outbox / audit records.
 */
import { beforeEach, describe, expect, it } from "vitest";
import { db } from "@/client/db/dexie";
import { setMeta, META } from "@/client/db/meta";
import {
  cashbookView,
  dailyRows,
  golaMoves,
  golaOverview,
  recentEntries,
} from "@/client/queries/dashboard";
import { partyDues } from "@/client/queries/dues";
import { godownBalances } from "@/client/queries/ledger";
import { dueNotebook, visibleRows } from "@/client/queries/notebook";
import { dueNotebookFor } from "@/client/queries/consolidated/notebook";
import { payBill, RepoError, saveBillWithInitialPayment } from "@/client/repo";
import {
  addDueNotePayment,
  createDueNote,
  deleteDueNote,
  editDueNote,
} from "@/client/repo/notebook";
import { addDays } from "@/domain/dates";
import {
  QTL,
  RS,
  T0,
  TODAY,
  expenseDraft,
  purchaseDraft,
  saleDraft,
  setupDevice,
  userDoc,
  type LocalGodown,
} from "../helpers/local";

const GA = "GA";
const GB = "GB";
const D1 = addDays(TODAY, -2);
let G: LocalGodown;

const RAHIM = "রহিম শেখ";

/** JSON with bigints as strings, keys sorted: a stable picture of the books. */
function stable(v: unknown): string {
  return JSON.stringify(v, (_k, x: unknown) => {
    if (typeof x === "bigint") return `${x}n`;
    if (x && typeof x === "object" && !Array.isArray(x)) {
      return Object.fromEntries(
        Object.entries(x as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
      );
    }
    return x;
  });
}

async function booksSnapshot(): Promise<string> {
  const d = db();
  const byId = <T extends { _id: string }>(xs: T[]) =>
    [...xs].sort((a, b) => a._id.localeCompare(b._id));
  return stable({
    overview: await golaOverview(GA, addDays(TODAY, -30), TODAY),
    daily: await dailyRows(GA, addDays(TODAY, -7), TODAY),
    cashToday: await cashbookView(GA, "CASH", TODAY),
    cashD1: await cashbookView(GA, "CASH", D1),
    recent: (await recentEntries(GA, 50)).map((r) => stable(r)),
    dues: await partyDues(GA),
    balances: [...(await godownBalances(GA))].sort(([a], [b]) => a.localeCompare(b)),
    moves: byId(await golaMoves(GA)),
    ledgerLines: byId(await d.ledgerLines.toArray()),
    stockMoves: byId(await d.stockMoves.toArray()),
    dailyAgg: await d.dailyAgg.toArray(),
    vouchers: byId(await d.vouchers.toArray()),
    parties: byId(await d.parties.toArray()),
    reminders: await d.reminders.toArray(),
    dayStatus: await d.dayStatus.toArray(),
    bookOps: (await d.outbox.toArray())
      .filter((o) => o.entity !== "dueNote" && o.entity !== "dueNotePayment")
      .map((o) => o.opId),
  });
}

async function rahim() {
  const book = await dueNotebook(GA);
  const row = book.rows.find((r) => r.note.name === RAHIM);
  expect(row).toBeDefined();
  return { book, row: row! };
}

beforeEach(async () => {
  const gs = await setupDevice("repo-due-notebook", {
    godowns: [
      { id: GA, code: "RP" },
      { id: GB, code: "SP" },
    ],
  });
  G = gs[GA]!;
  // Some real books first: a purchase (part paid), a sale with money received, an expense.
  await saveBillWithInitialPayment(
    GA,
    purchaseDraft(G.farmer, G.variety.SWARNA!, 30n * QTL, 2000n * RS, D1),
    { amountPaise: (10_000n * RS).toString(), paymentDate: D1, mode: "CASH" },
  );
  await saveBillWithInitialPayment(
    GA,
    saleDraft(G.customer, G.variety.SWARNA!, 10n * QTL, 2500n * RS, TODAY),
    { amountPaise: (5_000n * RS).toString(), paymentDate: TODAY, mode: "CASH" },
  );
  await saveBillWithInitialPayment(GA, expenseDraft(1_200n * RS, TODAY), {
    amountPaise: (1_200n * RS).toString(),
    paymentDate: TODAY,
    mode: "CASH",
  });
  const p = (await db().vouchers.where("[godownId+type]").equals([GA, "PURCHASE"]).first())!;
  await payBill(GA, p, { amountPaise: (3_000n * RS).toString(), paymentDate: TODAY, mode: "CASH" });
});

describe("Due Notebook — the client's test, steps 1–5", () => {
  it("records old dues without changing a single number of the books", async () => {
    // 1. Snapshot.
    const before = await booksSnapshot();
    const partiesBefore = await db().parties.count();

    // 2. রহিম শেখ: ₹25,000 total, ₹5,000 paid → ₹20,000 remaining.
    const note = await createDueNote(GA, {
      name: RAHIM,
      totalPaise: 25_000n * RS,
      initialPaidPaise: 5_000n * RS,
    });
    let { row } = await rahim();
    expect(row.state).toEqual({
      totalPaise: 25_000n * RS,
      paidPaise: 5_000n * RS,
      remainingPaise: 20_000n * RS,
      settled: false,
    });

    // 3. + ₹7,000 → ₹13,000.
    await addDueNotePayment(GA, note._id, { amountPaise: 7_000n * RS, date: TODAY });
    ({ row } = await rahim());
    expect(row.state.paidPaise).toBe(12_000n * RS);
    expect(row.state.remainingPaise).toBe(13_000n * RS);

    // + ₹14,000 is more than what is still to pay: refused, nothing written.
    const outboxBefore = await db().outbox.count();
    const err = await addDueNotePayment(GA, note._id, {
      amountPaise: 14_000n * RS,
      date: TODAY,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RepoError);
    expect((err as RepoError).code).toBe("NOTEBOOK_OVERPAYMENT");
    expect(await db().outbox.count()).toBe(outboxBefore);
    ({ row } = await rahim());
    expect(row.state.remainingPaise).toBe(13_000n * RS);
    expect(row.payments).toHaveLength(1);

    // + ₹13,000 → ₹0, Settled.
    await addDueNotePayment(GA, note._id, { amountPaise: 13_000n * RS, date: TODAY });
    ({ row } = await rahim());
    expect(row.state).toEqual({
      totalPaise: 25_000n * RS,
      paidPaise: 25_000n * RS,
      remainingPaise: 0n,
      settled: true,
    });
    expect(row.payments.map((p) => p.amountPaise)).toEqual(
      expect.arrayContaining([(7_000n * RS).toString(), (13_000n * RS).toString()]),
    );

    // 4. Total → ₹20,000 is below the ₹25,000 already paid: refused, row unchanged.
    const err2 = await editDueNote(GA, note._id, {
      name: RAHIM,
      totalPaise: 20_000n * RS,
      initialPaidPaise: 5_000n * RS,
    }).catch((e: unknown) => e);
    expect((err2 as RepoError).code).toBe("NOTEBOOK_PAID_OVER_TOTAL");
    ({ row } = await rahim());
    expect(row.note.totalPaise).toBe((25_000n * RS).toString());
    expect(row.note.rev).toBe(1);

    // 5. Every figure of the books is exactly as before; no party was created.
    expect(await booksSnapshot()).toBe(before);
    expect(await db().parties.count()).toBe(partiesBefore);
    expect(
      await db()
        .parties.filter((p) => p.name === RAHIM)
        .count(),
    ).toBe(0);

    // Deleting the row changes nothing in the books either.
    await deleteDueNote(GA, note._id);
    expect((await dueNotebook(GA)).rows).toHaveLength(0);
    expect(await booksSnapshot()).toBe(before);
  });
});

describe("Due Notebook — rules and list", () => {
  it("validates amounts on create and edit", async () => {
    const code = (p: Promise<unknown>) =>
      p.then(
        () => "ok",
        (e: unknown) => (e as RepoError).code,
      );
    expect(await code(createDueNote(GA, { name: "X", totalPaise: 0n, initialPaidPaise: 0n }))).toBe(
      "VALIDATION_FAILED",
    );
    expect(
      await code(createDueNote(GA, { name: "X", totalPaise: 100n, initialPaidPaise: 101n })),
    ).toBe("NOTEBOOK_PAID_OVER_TOTAL");
    expect(
      await code(createDueNote(GA, { name: "   ", totalPaise: 100n, initialPaidPaise: 0n })),
    ).toBe("VALIDATION_FAILED");
    const n = await createDueNote(GA, { name: "Karim", totalPaise: 1_000n, initialPaidPaise: 0n });
    expect(await code(addDueNotePayment(GA, n._id, { amountPaise: 0n, date: TODAY }))).toBe(
      "VALIDATION_FAILED",
    );
    expect(
      await code(addDueNotePayment(GA, n._id, { amountPaise: 10n, date: addDays(TODAY, 1) })),
    ).toBe("FUTURE_DATE");
    await addDueNotePayment(GA, n._id, { amountPaise: 400n, date: D1 });
    // Total can go down to exactly what is paid (400), not below.
    expect(
      await code(editDueNote(GA, n._id, { name: "Karim", totalPaise: 399n, initialPaidPaise: 0n })),
    ).toBe("NOTEBOOK_PAID_OVER_TOTAL");
    const e = await editDueNote(GA, n._id, {
      name: "Karim Ali",
      totalPaise: 400n,
      initialPaidPaise: 0n,
    });
    expect(e.rev).toBe(2);
    const [r] = (await dueNotebook(GA)).rows;
    expect(r!.state).toMatchObject({ remainingPaise: 0n, settled: true });
    // The sync op names only the changed fields (field-level merge on the server).
    const ops = await db().outbox.where("entityId").equals(n._id).toArray();
    expect(ops.map((o) => o.fields)).toEqual([undefined, ["name", "totalPaise"]]);
    // Deleted rows can't be paid or edited.
    await deleteDueNote(GA, n._id);
    expect(await code(addDueNotePayment(GA, n._id, { amountPaise: 1n, date: TODAY }))).toBe(
      "NOT_FOUND",
    );
  });

  it("totals, Pending / Settled / All, search (Bengali or English letters), largest first", async () => {
    const a = await createDueNote(GA, { name: RAHIM, totalPaise: 500n, initialPaidPaise: 0n });
    await createDueNote(GA, { name: "Karim", totalPaise: 900n, initialPaidPaise: 100n });
    await createDueNote(GA, { name: "Jodu", totalPaise: 300n, initialPaidPaise: 300n });
    await addDueNotePayment(GA, a._id, { amountPaise: 50n, date: TODAY });
    const book = await dueNotebook(GA);
    expect(book.totals).toEqual({ totalPaise: 1700n, paidPaise: 450n, remainingPaise: 1250n });
    const names = (f: "pending" | "settled" | "all", q = "") =>
      visibleRows(book.rows, f, q).map((r) => r.note.name);
    expect(names("pending")).toEqual(["Karim", RAHIM]); // 800 > 450
    expect(names("settled")).toEqual(["Jodu"]);
    expect(names("all")).toEqual(["Karim", RAHIM, "Jodu"]);
    expect(names("all", "রহিম")).toEqual([RAHIM]);
    expect(names("all", "rahim")).toEqual([RAHIM]);
    expect(names("all", "kar")).toEqual(["Karim"]);
    // Each Gola keeps its own notebook; "All Golas" is the sum.
    await createDueNote(GB, { name: "Other", totalPaise: 1000n, initialPaidPaise: 0n });
    expect((await dueNotebook(GA)).rows).toHaveLength(3);
    expect((await dueNotebook(GB)).rows.map((r) => r.note.godownId)).toEqual([GB]);
    expect((await dueNotebookFor([GA, GB])).totals.remainingPaise).toBe(2250n);
  });

  it("writes the notebook tables + outbox + audit only; viewers and entry staff can't write", async () => {
    const n = await createDueNote(GA, { name: "A", totalPaise: 1000n, initialPaidPaise: 0n });
    await addDueNotePayment(GA, n._id, { amountPaise: 100n, date: TODAY });
    const ops = (await db().outbox.toArray()).filter((o) => o.entity.startsWith("dueNote"));
    expect(ops.map((o) => [o.entity, o.godownId, o.baseRev])).toEqual([
      ["dueNote", GA, 0],
      ["dueNotePayment", GA, 0],
    ]);
    expect(n).toMatchObject({ businessId: "B-TEST", godownId: GA, createdBy: "U-OWNER" });
    const audit = await db()
      .auditLocal.filter((a) => a.entity.startsWith("dueNote"))
      .toArray();
    expect(audit.map((a) => [a.entity, a.action])).toEqual([
      ["dueNote", "create"],
      ["dueNotePayment", "create"],
    ]);

    for (const role of ["viewer", "entry"] as const) {
      const session = await db().meta.get(META.session);
      await setMeta(META.session, {
        ...(session!.value as object),
        user: userDoc("U-STAFF", { isOwner: false, access: [{ godownId: GA, role }] }),
        loggedInAt: T0,
      });
      const err = await createDueNote(GA, {
        name: "B",
        totalPaise: 1n,
        initialPaidPaise: 0n,
      }).catch((e: unknown) => e);
      expect((err as RepoError).code, role).toBe("FORBIDDEN");
    }
  });
});
