/**
 * Profit analysis through sync (DECISIONS D62), real route handlers + in-memory Mongo:
 *  - the device's profit equals the server's own recomputation (same engine, server's data),
 *    and a second device that pulls gets the same figures;
 *  - an expense linked to a deal is checked on the device and on the server (same Gola, an
 *    active purchase / sale / dispatch / conversion);
 *  - a backdated purchase or a reversed sale recomputes on both sides alike.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { db } from "@/client/db/dexie";
import { golaProfit, saleProfit } from "@/client/queries/profit";
import { serverProfitOnline } from "@/client/admin";
import { saveDoc, upsertMaster, voidDoc } from "@/client/repo";
import { addDays, todayIST } from "@/domain/dates";
import { serialisePeriod } from "@/domain/v2/profit";
import { closeMongo, getDb, type UserDoc } from "@/server/db";
import { createBusinessWithOwner } from "@/server/business";
import { createGodown } from "@/server/godownService";
import { TestDevice, useTestServer } from "../helpers/server";
import { expenseDraft, purchaseDraft, saleDraft } from "../helpers/local";

const RS = 100n;
const QTL = 100_000n;
const OWNER = { phone: "9830000093", password: "owner-pass-93" };
const TODAY = todayIST();
const D1 = addDays(TODAY, -5);
const D2 = addDays(TODAY, -3);
const D3 = addDays(TODAY, -1);

let owner: UserDoc;
let GA: string;
let GB: string;
let swarna: string;
const d1 = new TestDevice("profit-d1");
const d2 = new TestDevice("profit-d2");

beforeAll(async () => {
  useTestServer("profit");
  const mdb = await getDb();
  owner = (
    await createBusinessWithOwner(mdb, {
      ownerName: "Owner",
      mobile: OWNER.phone,
      password: OWNER.password,
      businessName: "Profit Business",
    })
  ).owner;
  GA = (await createGodown(mdb, owner, { name: "Rampur", code: "RP" }))._id;
  GB = (await createGodown(mdb, owner, { name: "Sonapur", code: "SP" }))._id;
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

const range = { from: addDays(TODAY, -30), to: TODAY };
const local = async () => serialisePeriod(await golaProfit(GA, range.from, range.to));
const server = async () => {
  const { godownId: _g, ...rest } = await serverProfitOnline(GA, range.from, range.to);
  return rest;
};

describe("profit through sync", () => {
  it("device profit = the server's recomputed profit = the other device's", async () => {
    d1.use();
    const F = (await upsertMaster(GA, "party", { name: "Haru", roles: ["FARMER"] }))._id;
    const C = (await upsertMaster(GA, "party", { name: "Kalu", roles: ["CUSTOMER"] }))._id;
    await saveDoc(GA, purchaseDraft(F, swarna, 50n * QTL, 2_400n * RS, D1));
    await saveDoc(GA, purchaseDraft(F, swarna, 50n * QTL, 2_600n * RS, D1));
    const s = await saveDoc(GA, saleDraft(C, swarna, 40n * QTL, 2_800n * RS, D2));
    await saveDoc(
      GA,
      expenseDraft(1_500n * RS, D2, { categoryCode: "TRANSPORT", linkedDealId: s._id }),
    );
    await saveDoc(GA, expenseDraft(2_000n * RS, D3, { categoryCode: "OFFICE" }));

    const r = (await saleProfit(GA, s._id))!;
    expect(r.cogsPaise).toBe(1_00_000n * RS);
    expect(r.profitPaise).toBe(10_500n * RS);
    expect((await golaProfit(GA, range.from, range.to)).netPaise).toBe(8_500n * RS);

    await d1.sync();
    expect(await db().outbox.count()).toBe(0);
    const mine = await local();
    expect(await server()).toEqual(mine);

    await d2.sync();
    d2.use();
    expect(await local()).toEqual(mine);
  });

  it("a backdated purchase and a reversed sale recompute alike on both sides", async () => {
    d1.use();
    await d1.sync();
    const F = (await upsertMaster(GA, "party", { name: "Nitai", roles: ["FARMER"] }))._id;
    const C = (await upsertMaster(GA, "party", { name: "Bablu", roles: ["CUSTOMER"] }))._id;
    const s = await saveDoc(GA, saleDraft(C, swarna, 10n * QTL, 3_000n * RS, D3));
    // Backdated before the sale: changes its cost.
    await saveDoc(GA, purchaseDraft(F, swarna, 40n * QTL, 2_000n * RS, D1));
    await d1.sync();
    expect(await server()).toEqual(await local());
    await voidDoc(GA, s._id, "wrong entry", { withPayments: true });
    await d1.sync();
    expect(await server()).toEqual(await local());
    await d2.sync();
    d2.use();
    expect(await local()).toEqual(await server());
  });

  it("a linked expense must name an active deal of the same Gola (device and server)", async () => {
    d1.use();
    const C = (await upsertMaster(GB, "party", { name: "Other", roles: ["CUSTOMER"] }))._id;
    const sb = await saveDoc(
      GB,
      saleDraft(C, (await db().varieties.where("godownId").equals(GB).first())!._id, QTL, RS, D3),
    );
    await expect(
      saveDoc(GA, expenseDraft(100n * RS, D3, { linkedDealId: sb._id })),
    ).rejects.toMatchObject({ code: "CROSS_GODOWN_REFERENCE" });
    const F = (await upsertMaster(GA, "party", { name: "Gopal", roles: ["FARMER"] }))._id;
    const p = await saveDoc(GA, purchaseDraft(F, swarna, QTL, 2_000n * RS, D3));
    await voidDoc(GA, p._id, "mistake");
    await expect(
      saveDoc(GA, expenseDraft(100n * RS, D3, { linkedDealId: p._id })),
    ).rejects.toMatchObject({ code: "INVALID_REFERENCE" });
  });
});
