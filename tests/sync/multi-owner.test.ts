/**
 * Multi-owner deployment (D57) through the real route handlers: owners made by the operator,
 * Gola codes and voucher numbers per business, owner admin that never reaches another business,
 * restore inside one business, the per-business digest, the upgrade of an existing single-owner
 * database (nothing lost), one owner on two devices (incl. a rejected op the device must line up
 * after) and settings that follow the user to every device.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { changePassword } from "@/client/auth/password";
import { authedCall, getSession, logout } from "@/client/auth/session";
import { db } from "@/client/db/dexie";
import { META, getMeta } from "@/client/db/meta";
import { reportClientError, uploadClientErrors } from "@/client/diagnostics";
import { recordPrefChange } from "@/client/prefs";
import { godownBalances } from "@/client/queries/ledger";
import { closeDay, expectedCash, saveDoc } from "@/client/repo";
import { discardOp } from "@/client/sync/resolve";
import { todayIST } from "@/domain/dates";
import { accountTotals } from "@/domain/integrity";
import type { User } from "@/domain/schemas";
import { prefsToApply, type PendingPrefs } from "@/domain/userPrefs";
import { restoreBackup, type Backup } from "@/server/admin";
import { createBusinessWithOwner } from "@/server/business";
import { fromDbLine } from "@/server/convert";
import {
  closeMongo,
  cols,
  ensureIndexes,
  getDb,
  getMongoClient,
  upgradeMultiOwner,
} from "@/server/db";
import { createGodown } from "@/server/godownService";
import { createOwner, type CreatedOwner } from "@/server/provision";
import { sendDigest } from "@/server/push";
import { expenseDraft } from "../helpers/local";
import { TestDevice, nonZero, serverBalances, useTestServer } from "../helpers/server";

const RS = 100n;
const A = { phone: "9830077701", password: "owner-a-own-pass" };
const B = { phone: "9830077702", password: "owner-b-own-pass" };
const a1 = new TestDevice("mo-a1");
const a2 = new TestDevice("mo-a2");
const b1 = new TestDevice("mo-b1");
const shared = new TestDevice("mo-shared");
let ownerA: CreatedOwner;
let ownerB: CreatedOwner;
let GA = "";
let GB = "";

/** First login with the shared password, then the owner's own password (as in the app). */
async function firstLogin(dev: TestDevice, phone: string, temporary: string, own: string) {
  await dev.reset();
  await dev.login(phone, temporary);
  await changePassword(own);
  await dev.sync();
}

beforeAll(async () => {
  useTestServer("mo");
  const mdb = await getDb();
  ownerA = await createOwner(mdb, {
    phone: A.phone,
    name: "Owner A",
    businessName: "A Traders",
    godown: { name: "Rampur", code: "RP" },
  });
  // Another owner may use the same Gola code: codes are per business.
  ownerB = await createOwner(mdb, {
    phone: B.phone,
    name: "Owner B",
    businessName: "B Traders",
    godown: { name: "Rampur B", code: "RP" },
  });
  GA = ownerA.godown!._id;
  GB = ownerB.godown!._id;
  expect(ownerA.generated).toBe(true);
  expect(ownerA.password).toMatch(/^[a-km-np-z2-9]{10}$/);
  await firstLogin(a1, A.phone, ownerA.password, A.password);
  await firstLogin(b1, B.phone, ownerB.password, B.password);
});

afterAll(async () => {
  await closeMongo();
});

describe("owners are independent", () => {
  it("each owner sees only their own business, even with the same Gola code", async () => {
    a1.use();
    expect((await db().godowns.toArray()).map((g) => g._id)).toEqual([GA]);
    expect((await getMeta<{ name: string }>(META.business))?.name).toBe("A Traders");
    b1.use();
    expect((await db().godowns.toArray()).map((g) => g._id)).toEqual([GB]);
    expect((await getMeta<{ name: string }>(META.business))?.name).toBe("B Traders");
    // Inside one business a code is still unique.
    const mdb = await getDb();
    await expect(
      createGodown(mdb, ownerA.owner, { name: "Again", code: "RP" }),
    ).rejects.toMatchObject({ code: "GODOWN_CODE_TAKEN" });
  });

  it("one phone used by both owners: the same voucher number in two businesses is accepted", async () => {
    await shared.reset();
    await shared.login(A.phone, A.password);
    await shared.sync();
    const va = await saveDoc(GA, expenseDraft(100n * RS));
    await shared.sync();
    await logout();
    await shared.login(B.phone, B.password);
    await shared.sync();
    const vb = await saveDoc(GB, expenseDraft(200n * RS));
    await shared.sync();
    expect(vb.number).toBe(va.number); // same Gola code, same phone, first entry in each Gola
    expect(await db().outbox.count()).toBe(0);
    const mdb = await getDb();
    const stored = await cols(mdb).vouchers.find({ number: va.number }).toArray();
    expect(stored.map((v) => v.businessId).sort()).toEqual(
      [ownerA.business._id, ownerB.business._id].sort(),
    );
    await logout();
  });
});

describe("owner admin never reaches another business", () => {
  let staffA = "";
  it("adding staff only with access to the owner's own Golas", async () => {
    a1.use();
    await expect(
      authedCall("/api/admin/users", {
        body: {
          name: "Sneaky",
          phone: "9830077709",
          password: "staff-pass-1",
          godownAccess: [{ godownId: GB, role: "manager" }],
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", detail: "godownId" });
    const { user } = await authedCall<{ user: User }>("/api/admin/users", {
      body: {
        name: "Staff A",
        phone: "9830077703",
        password: "staff-pass-1",
        godownAccess: [{ godownId: GA, role: "entry" }],
      },
    });
    staffA = user._id;
  });

  it("another owner can't list, reset, re-assign or sign out anyone of business A", async () => {
    const aDevice = (await getSessionOf(a1))!.deviceId;
    b1.use();
    const list = await authedCall<{ users: User[]; devices: Array<{ _id: string }> }>(
      "/api/admin/users",
    );
    expect(list.users.map((u) => u.businessId)).toEqual([ownerB.business._id]);
    expect(list.devices.some((d) => d._id === aDevice)).toBe(false);
    for (const [path, body] of [
      ["/api/admin/users/password", { userId: staffA, password: "hacked-123" }],
      ["/api/admin/users/access", { userId: staffA, access: [] }],
      ["/api/admin/users/password", { userId: ownerA.owner._id, password: "hacked-123" }],
      ["/api/admin/devices/revoke", { deviceId: aDevice }],
    ] as const) {
      await expect(authedCall(path, { body }), path).rejects.toMatchObject({ code: "NOT_FOUND" });
    }
    // A's device still works; the staff member still logs in with their own password.
    a1.use();
    await a1.sync();
    const staffDev = await new TestDevice("mo-staff-a").reset();
    await staffDev.login("9830077703", "staff-pass-1");
    await staffDev.sync();
    expect((await db().godowns.toArray()).map((g) => g._id)).toEqual([GA]);
  });

  it("storage, error reports, app settings and compaction are per business", async () => {
    b1.use();
    const storage = await authedCall<{ godowns: Array<{ godownId: string }> }>(
      "/api/admin/storage",
    );
    expect(storage.godowns.map((g) => g.godownId)).toEqual([GB]);

    a1.use();
    await reportClientError({ route: "/purchase/new", message: "only-in-A" });
    expect(await uploadClientErrors()).toBe(1);
    b1.use();
    const bErrors = await authedCall<{ errors: Array<{ message: string }> }>("/api/admin/errors");
    expect(bErrors.errors.some((e) => e.message === "only-in-A")).toBe(false);
    a1.use();
    const aErrors = await authedCall<{ errors: Array<{ message: string }> }>("/api/admin/errors");
    expect(aErrors.errors.some((e) => e.message === "only-in-A")).toBe(true);

    await authedCall("/api/admin/settings", { body: { digestHour: 6, defaultLanguage: "en" } });
    b1.use();
    expect(await authedCall("/api/admin/settings")).toEqual({
      digestHour: 8,
      defaultLanguage: "bn",
    });

    // B compacts: A's sync log is untouched (A has superseded entries: its user record).
    const mdb = await getDb();
    const aScope = {
      $or: [
        { godownId: GA },
        { godownId: null, entity: "godown", entityId: GA },
        { godownId: null, entityId: { $in: [ownerA.owner._id, ownerA.business._id] } },
      ],
    };
    const aBefore = await cols(mdb).changelog.countDocuments(aScope as never);
    await authedCall("/api/admin/compact", { body: {} });
    expect(await cols(mdb).changelog.countDocuments(aScope as never)).toBe(aBefore);
  });
});

async function getSessionOf(dev: TestDevice) {
  dev.use();
  return getSession();
}

describe("backup / restore stays inside one business", () => {
  it("restore into a business that has Golas is refused; another business's ids abort it", async () => {
    a1.use();
    const backup = await authedCall<Backup>("/api/admin/backup");
    b1.use();
    await expect(authedCall("/api/admin/restore", { body: backup })).rejects.toMatchObject({
      code: "BAD_REQUEST",
      detail: "not-empty",
    });
    // A new owner with no Gola restoring A's backup on the same database: A's ids exist → nothing.
    const mdb = await getDb();
    const c = await createBusinessWithOwner(mdb, {
      ownerName: "Owner C",
      mobile: "9830077704",
      password: "owner-c-pass-1",
      businessName: "C Traders",
    });
    const vouchersBefore = await cols(mdb).vouchers.countDocuments({});
    await expect(restoreBackup(mdb, c.owner, backup)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      detail: "ids-exist",
    });
    expect(await cols(mdb).godowns.countDocuments({ businessId: c.business._id })).toBe(0);
    expect(await cols(mdb).vouchers.countDocuments({})).toBe(vouchersBefore);
  });

  it("restored into an owner's business: every record takes that business, same books", async () => {
    a1.use();
    const backup = JSON.parse(
      JSON.stringify(await authedCall<Backup>("/api/admin/backup")),
    ) as Backup;
    const target = (await getMongoClient()).db(`mo_restore_${Date.now().toString(36)}`);
    const x = await createBusinessWithOwner(target, {
      ownerName: "Owner X",
      mobile: "9830077705",
      password: "owner-x-pass-1",
      businessName: "X Traders",
    });
    await restoreBackup(target, null, backup, { businessId: x.business._id });
    const k = cols(target);
    expect(await k.businesses.countDocuments({})).toBe(1);
    expect((await k.businesses.findOne({}))?.name).toBe("X Traders");
    expect(await k.godowns.distinct("businessId")).toEqual([x.business._id]);
    expect(await k.vouchers.distinct("businessId")).toEqual([x.business._id]);
    const src = await getDb();
    const a = accountTotals(
      (await cols(src).ledgerLines.find({ godownId: GA }).toArray()).map(fromDbLine),
    );
    const b = accountTotals((await k.ledgerLines.find({ godownId: GA }).toArray()).map(fromDbLine));
    expect(b).toEqual(a);
    await target.dropDatabase();
  });
});

describe("daily digest per business", () => {
  it("each business at its own hour, once a day", async () => {
    const mdb = await getDb();
    const at = (hhmm: string) => new Date(`${todayIST()}T${hhmm}:00+05:30`);
    const sender = async () => {};
    // 07:30: A (hour 6) is due, B (hour 8) is not.
    await sendDigest(mdb, { now: at("07:30"), sender });
    const k = cols(mdb).appSettings;
    expect((await k.findOne({ _id: ownerA.business._id }))?.lastDigestDate).toBe(todayIST());
    expect((await k.findOne({ _id: ownerB.business._id }))?.lastDigestDate).toBeUndefined();
    expect((await k.findOne({ _id: ownerA.business._id }))?.digestHour).toBe(6);
    // 09:00: B now; A not again.
    const r = await sendDigest(mdb, { now: at("09:00"), sender });
    expect(r.skipped).toBeUndefined();
    expect((await k.findOne({ _id: ownerB.business._id }))?.lastDigestDate).toBe(todayIST());
    expect(await sendDigest(mdb, { now: at("10:00"), sender })).toMatchObject({
      skipped: "ALREADY_SENT",
    });
  });
});

describe("upgrading an existing single-owner database (nothing lost)", () => {
  it("old unique indexes are replaced by per-business ones; the old app settings go to the original business", async () => {
    const legacy = (await getMongoClient()).db(`mo_legacy_${Date.now().toString(36)}`);
    const k = cols(legacy);
    await k.godowns.createIndex({ code: 1 }, { unique: true });
    await k.vouchers.createIndex({ number: 1 }, { unique: true });
    await k.businesses.insertMany([
      { _id: "biz-original", name: "Original", createdAt: "2026-01-01T00:00:00.000Z" },
      { _id: "biz-new", name: "New", createdAt: "2026-11-29T00:00:00.000Z" },
    ] as never[]);
    await k.godowns.insertOne({ _id: "g1", businessId: "biz-original", code: "RP" } as never);
    await k.vouchers.insertOne({
      _id: "v1",
      businessId: "biz-original",
      number: "RP-A-PUR-000001",
    } as never);
    await k.appSettings.insertOne({
      _id: "app",
      digestHour: 5,
      defaultLanguage: "en",
      lastDigestDate: "2026-11-28",
      updatedAt: "2026-11-28T00:00:00.000Z",
    });
    for (let i = 0; i < 2; i++) {
      // twice: idempotent
      await ensureIndexes(legacy);
      await upgradeMultiOwner(legacy);
    }
    expect(await k.godowns.indexExists("code_1")).toBe(false);
    expect(await k.vouchers.indexExists("number_1")).toBe(false);
    expect(await k.godowns.indexExists("businessId_1_code_1")).toBe(true);
    expect(await k.vouchers.indexExists("businessId_1_number_1")).toBe(true);
    expect(await k.godowns.countDocuments({})).toBe(1);
    expect(await k.vouchers.countDocuments({})).toBe(1);
    expect(await k.appSettings.findOne({ _id: "app" })).not.toBeNull(); // kept as it was
    expect(await k.appSettings.findOne({ _id: "biz-original" })).toMatchObject({
      digestHour: 5,
      defaultLanguage: "en",
      lastDigestDate: "2026-11-28",
    });
    expect(await k.appSettings.findOne({ _id: "biz-new" })).toBeNull();
    // A second owner may now use the same Gola code.
    await k.godowns.insertOne({ _id: "g2", businessId: "biz-new", code: "RP" } as never);
    await legacy.dropDatabase();
  });
});

describe("one owner on two devices", () => {
  beforeAll(async () => {
    await a2.reset();
    await a2.login(A.phone, A.password);
    await a2.sync();
    a1.use();
    await a1.sync();
  });

  it("offline entries on both devices all arrive, on the server and on both devices", async () => {
    a1.offline = true;
    a2.offline = true;
    a1.use();
    const x = await saveDoc(GA, expenseDraft(310n * RS));
    a2.use();
    const y = await saveDoc(GA, expenseDraft(420n * RS));
    expect(x.number).not.toBe(y.number); // each device numbers with its own code
    a1.offline = false;
    a2.offline = false;
    await a1.sync();
    await a2.sync();
    await a1.sync();
    const mdb = await getDb();
    expect(await cols(mdb).vouchers.countDocuments({ _id: { $in: [x._id, y._id] } })).toBe(2);
    for (const dev of [a1, a2]) {
      dev.use();
      expect(await db().vouchers.where("_id").anyOf([x._id, y._id]).count()).toBe(2);
      expect(nonZero(await godownBalances(GA))).toEqual(nonZero(await serverBalances(GA)));
    }
  });

  it("both devices close the same day: the second is refused and, once discarded, matches the server", async () => {
    const date = todayIST();
    a1.offline = true;
    a2.offline = true;
    a1.use();
    await closeDay(GA, { date, actualPaise: await expectedCash(GA, date) });
    a2.use();
    const mine = await closeDay(GA, { date, actualPaise: await expectedCash(GA, date) });
    a1.offline = false;
    a2.offline = false;
    await a1.sync();
    await a2.sync();
    a2.use();
    const [op] = await db().outbox.toArray();
    expect(op).toMatchObject({ status: "error", lastError: "DAY_ALREADY_CLOSED" });
    expect(op!.server).toEqual({ doc: null }); // the server never had this close
    await discardOp(op!.seq!);
    expect(await db().vouchers.get(mine._id)).toBeUndefined();
    expect(await db().outbox.count()).toBe(0);
    const mdb = await getDb();
    const serverIds = (await cols(mdb).vouchers.find({ godownId: GA }).toArray()).map((v) => v._id);
    const localIds = (await db().vouchers.where("godownId").equals(GA).toArray()).map((v) => v._id);
    expect(localIds.sort()).toEqual(serverIds.sort());
    expect(nonZero(await godownBalances(GA))).toEqual(nonZero(await serverBalances(GA)));
  });
});

describe("settings follow the user to every device", () => {
  it("a change on one device reaches the other", async () => {
    a1.use();
    await recordPrefChange("language", "en");
    await recordPrefChange("theme", "dark");
    await a1.sync();
    expect(await getMeta(META.prefsPending)).toBeUndefined();
    a2.use();
    await a2.sync();
    const u = (await getSession())!.user;
    expect(u).toMatchObject({ language: "en", theme: "dark" });
    const stored = {
      values: { language: u.language, digits: u.digits, theme: u.theme! },
      at: u.prefsAt!,
    };
    expect(prefsToApply(stored, {})).toMatchObject({ language: "en", theme: "dark" });
  });

  it("an older change made offline never overwrites a newer one from another device", async () => {
    a2.use();
    a2.offline = true;
    await recordPrefChange("theme", "light"); // earlier, offline
    await new Promise((r) => setTimeout(r, 5));
    a1.use();
    await recordPrefChange("theme", "dark"); // later
    await a1.sync();
    a2.offline = false;
    a2.use();
    // Until it syncs, this device keeps its own pending choice.
    const pending = (await getMeta<PendingPrefs>(META.prefsPending))!;
    expect(pending.theme?.value).toBe("light");
    await a2.sync();
    expect(await getMeta(META.prefsPending)).toBeUndefined();
    expect((await getSession())!.user.theme).toBe("dark");
  });

  it("another user on the same device never inherits unsent settings", async () => {
    await shared.reset();
    await shared.login(A.phone, A.password);
    shared.offline = true;
    await recordPrefChange("language", "bn");
    shared.offline = false;
    expect(await getMeta(META.prefsPending)).toBeDefined();
    await shared.login(B.phone, B.password);
    expect(await getMeta(META.prefsPending)).toBeUndefined();
    expect((await getSession())!.user._id).toBe(ownerB.owner._id);
  });
});
