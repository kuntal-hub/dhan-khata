/**
 * Advance deducted from purchases through sync (DECISIONS D59), real route handlers + in-memory
 * Mongo:
 *  - a purchase with "Yes" reaches the server and the other device: same ledger, same advance;
 *  - two offline phones deduct the same advance: the server accepts the first and refuses the
 *    second (ADVANCE_EXCEEDED); it waits on that phone's Sync screen, nothing is cut on its own;
 *    the user's "send without deducting" sends it with no deduction;
 *  - the server refuses reversing an advance a purchase took (a stale device).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/client/db/dexie";
import { getSession } from "@/client/db/meta";
import { partyAdvance } from "@/client/queries/advance";
import { godownBalances } from "@/client/queries/ledger";
import { paymentsOf, stateOf } from "@/client/queries/purchases";
import { newId, payAdvance, saveBillWithInitialPayment, upsertMaster } from "@/client/repo";
import { dropAdvanceDeduction, isAdvanceRejection } from "@/client/sync/resolve";
import { accessToken } from "@/client/sync/transport";
import { addDays, todayIST } from "@/domain/dates";
import type { Doc, DocOf, PushResponse } from "@/domain/schemas";
import { advanceOf } from "@/domain/v2/advance";
import { closeMongo, cols, getDb, type UserDoc } from "@/server/db";
import { createBusinessWithOwner } from "@/server/business";
import { createGodown } from "@/server/godownService";
import { TestDevice, nonZero, serverBalances, useTestServer } from "../helpers/server";
import { purchaseDraft } from "../helpers/local";

const RS = 100n;
const OWNER = { phone: "9830000091", password: "owner-pass-91" };
const TODAY = todayIST();
const D1 = addDays(TODAY, -4);
const D2 = addDays(TODAY, -2);

let owner: UserDoc;
let GA: string;
let swarna: string;
const d1 = new TestDevice("adv-d1");
const d2 = new TestDevice("adv-d2");

async function serverDocs(): Promise<Doc[]> {
  return (await cols(await getDb())
    .vouchers.find({ godownId: GA })
    .toArray()) as Doc[];
}

async function buy(partyId: string, grams: bigint, adjustRs?: bigint): Promise<string> {
  const id = newId();
  await saveBillWithInitialPayment(
    GA,
    {
      ...purchaseDraft(partyId, swarna, grams, 2500n * RS, D2),
      _id: id,
      ...(adjustRs ? { advanceAdjustment: { amountPaise: (adjustRs * RS).toString() } } : {}),
    },
    null,
  );
  return id;
}

async function due(id: string): Promise<bigint> {
  const doc = (await db().vouchers.get(id)) as DocOf<"PURCHASE">;
  const pays = (await paymentsOf(id)).filter((p) => p.status === "active");
  return stateOf(doc, pays)!.duePaise;
}

beforeAll(async () => {
  useTestServer("advanceadjust");
  const mdb = await getDb();
  owner = (
    await createBusinessWithOwner(mdb, {
      ownerName: "Owner",
      mobile: OWNER.phone,
      password: OWNER.password,
      businessName: "Advance Business",
    })
  ).owner;
  GA = (await createGodown(mdb, owner, { name: "Rampur", code: "RP" }))._id;
  for (const dev of [d1, d2]) {
    await dev.reset();
    await dev.login(OWNER.phone, OWNER.password);
    await dev.sync();
  }
  d1.use();
  swarna = (await db()
    .varieties.where("godownId")
    .equals(GA)
    .filter((v) => v.systemKey === "SWARNA")
    .first())!._id;
});

afterAll(async () => {
  await closeMongo();
});

describe("advance adjustment sync", () => {
  it("Yes reaches the server and the other device unchanged", async () => {
    d1.use();
    const X = (await upsertMaster(GA, "party", { name: "Haru", roles: ["FARMER"] }))._id;
    await payAdvance(GA, X, "OUT", {
      amountPaise: (5_000n * RS).toString(),
      paymentDate: D1,
      mode: "CASH",
    });
    const id = await buy(X, 480_000n, 5_000n);
    await d1.sync();
    expect(await db().outbox.count()).toBe(0);
    expect(nonZero(await serverBalances(GA))).toEqual(nonZero(await godownBalances(GA)));
    expect(advanceOf(X, await serverDocs())).toMatchObject({
      adjustedPaise: 5_000n * RS,
      remainingPaise: 0n,
    });
    await d2.sync();
    d2.use();
    expect(await due(id)).toBe(7_000n * RS);
    expect((await partyAdvance(GA, X)).remainingPaise).toBe(0n);
  });

  it("two offline phones: the server refuses the second deduction; the user decides", async () => {
    d1.use();
    const X = (await upsertMaster(GA, "party", { name: "Nitai", roles: ["FARMER"] }))._id;
    await payAdvance(GA, X, "OUT", {
      amountPaise: (5_000n * RS).toString(),
      paymentDate: D1,
      mode: "CASH",
    });
    await d1.sync();
    await d2.sync();

    // Both phones, offline, deduct the same ₹5,000 advance.
    d1.use();
    const p1 = await buy(X, 480_000n, 5_000n); // ₹12,000, deducts 5,000
    d2.use();
    const p2 = await buy(X, 120_000n, 3_000n); // ₹3,000, deducts 3,000 (it saw 5,000 free)

    await d1.sync();
    await d2.sync();
    d2.use();
    const ops = await db().outbox.toArray();
    const rejected = ops.find((o) => o.entityId === p2)!;
    expect(rejected).toMatchObject({ status: "error", lastError: "ADVANCE_EXCEEDED" });
    expect(isAdvanceRejection(rejected)).toBe(true);
    // Nothing was cut automatically: the server has only the first deduction, d2 keeps its own.
    const server = await serverDocs();
    expect(server.find((d) => d._id === p2)).toBeUndefined();
    expect(advanceOf(X, server)).toMatchObject({ adjustedPaise: 5_000n * RS, remainingPaise: 0n });
    expect(((await db().vouchers.get(p2)) as DocOf<"PURCHASE">).advanceAdjustment).toBeDefined();

    // The user chooses "send without deducting advance".
    await dropAdvanceDeduction(rejected.seq!);
    expect(((await db().vouchers.get(p2)) as DocOf<"PURCHASE">).advanceAdjustment).toBeUndefined();
    await d2.sync();
    expect(await db().outbox.count()).toBe(0);
    const after = await serverDocs();
    const s2 = after.find((d) => d._id === p2) as DocOf<"PURCHASE">;
    expect(s2.advanceAdjustment).toBeUndefined();
    expect(advanceOf(X, after)).toMatchObject({ adjustedPaise: 5_000n * RS, remainingPaise: 0n });
    expect(await due(p2)).toBe(3_000n * RS);
    expect(nonZero(await serverBalances(GA))).toEqual(nonZero(await godownBalances(GA)));
    await d1.sync();
    d1.use();
    expect(await due(p1)).toBe(7_000n * RS);
    expect(nonZero(await serverBalances(GA))).toEqual(nonZero(await godownBalances(GA)));
  });

  it("the server refuses reversing an advance a purchase took (stale device)", async () => {
    d1.use();
    const X = (await upsertMaster(GA, "party", { name: "Gopal", roles: ["FARMER"] }))._id;
    const adv = await payAdvance(GA, X, "OUT", {
      amountPaise: (5_000n * RS).toString(),
      paymentDate: D1,
      mode: "CASH",
    });
    await d1.sync();
    await d2.sync();
    d1.use();
    await buy(X, 120_000n, 3_000n);
    await d1.sync();
    // d2 hasn't pulled the purchase: it reverses the advance.
    d2.use();
    const local = (await db().vouchers.get(adv._id))!;
    const res = await d2.fetch("http://test/api/sync/push", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${accessToken().token}`,
      },
      body: JSON.stringify({
        deviceId: (await getSession())!.deviceId,
        ops: [
          {
            opId: "019a0000-0000-7000-8000-0000000ad001",
            godownId: GA,
            entity: "voucher",
            entityId: adv._id,
            op: "void",
            baseRev: local.rev,
            payload: {
              ...local,
              status: "void",
              voidReason: "mistake",
              rev: local.rev + 1,
              updatedAt: new Date().toISOString(),
            },
            createdAt: new Date().toISOString(),
          },
        ],
      }),
    });
    const body = (await res.json()) as PushResponse;
    expect(body.results[0]).toMatchObject({ result: "rejected", reason: "ADVANCE_USED" });
    const s = (await serverDocs()).find((d) => d._id === adv._id)!;
    expect(s.status).toBe("active");
  });
});
